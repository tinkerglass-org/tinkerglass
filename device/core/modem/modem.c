/*
 * tinkerglass_modem (core.modem) — supervised service on DJI O4 Air Unit (za530, build 29696).
 *
 * Patches a volatile copy of stock cp.img in $TG_RUN_DIR (4-byte AES-CTR bitflip at get_policy,
 * gated on stock SHA-256) so the CP TDD dispatcher uses the configured link profile:
 *   stock      -> unmodified stock cp.img / stock dji_sdrs_agent (default)
 *   standard   -> policy 0 (fixed Mode 2, 2.5 ms)
 *   long_range -> policy 1 (Mode 2 handshake, Mode 4 / 5.0 ms when peer_count < 2)
 *   adaptive   -> policy 3 (Mode 4 only after bitrate collapse)
 *
 * Watches $TG_CONFIG_FILE live: changing `profile` over USB (tg config core.modem profile=...
 * or the Tinkerglass web app) re-stages cp_mem.img (or restores stock dji_sdrs_agent) and
 * rail-cycles the modem cleanly.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifdef __ANDROID__
#include <sys/system_properties.h>
#endif

#include "gen/tg_core.modem_contract.h"
#include "imah_patch.h"

static volatile sig_atomic_t g_stop = 0;

static void on_sig(int sig) {
    (void)sig;
    g_stop = 1;
}

static void logf(const char *fmt, ...) {
    va_list ap;
    fprintf(stderr, "core.modem: ");
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
    fflush(stderr);
}

static void sleep_ms_intr(int ms) {
    while (ms > 0 && !g_stop) {
        int step = ms > 100 ? 100 : ms;
        struct timespec ts = { step / 1000, (step % 1000) * 1000000L };
        nanosleep(&ts, NULL);
        ms -= step;
    }
}

static int write_all(const char *path, const void *buf, size_t len) {
    char tmp[512];
    if (snprintf(tmp, sizeof tmp, "%s.tmp", path) >= (int)sizeof tmp) return -1;
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return -1;
    const uint8_t *p = (const uint8_t *)buf;
    size_t left = len;
    while (left > 0) {
        ssize_t w = write(fd, p, left);
        if (w < 0) {
            if (errno == EINTR) continue;
            close(fd);
            unlink(tmp);
            return -1;
        }
        p += (size_t)w;
        left -= (size_t)w;
    }
    if (close(fd) < 0) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, path) < 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

static void write_status(const char *run_dir, const char *fmt, ...) {
    char path[512], msg[256];
    if (snprintf(path, sizeof path, "%s/status", run_dir) >= (int)sizeof path) return;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(msg, sizeof msg, fmt, ap);
    va_end(ap);
    if (n <= 0) return;
    if ((size_t)n >= sizeof msg) n = (int)sizeof msg - 1;
    write_all(path, msg, (size_t)n);
}

static uint8_t *read_file_all(const char *path, size_t *out_len) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return NULL;
    struct stat st;
    if (fstat(fd, &st) < 0 || st.st_size <= 0 || st.st_size > 16 * 1024 * 1024) {
        close(fd);
        return NULL;
    }
    size_t len = (size_t)st.st_size;
    uint8_t *buf = (uint8_t *)malloc(len + 1);
    if (!buf) {
        close(fd);
        return NULL;
    }
    size_t got = 0;
    while (got < len) {
        ssize_t r = read(fd, buf + got, len - got);
        if (r < 0) {
            if (errno == EINTR) continue;
            free(buf);
            close(fd);
            return NULL;
        }
        if (r == 0) break;
        got += (size_t)r;
    }
    close(fd);
    if (got != len) {
        free(buf);
        return NULL;
    }
    buf[len] = 0;
    *out_len = len;
    return buf;
}

static int read_configured_policy(const char *cfg_path) {
    int pol = -1; /* default: stock (do not touch modem until user selects a profile) */
    if (!cfg_path || !*cfg_path) return pol;
    FILE *f = fopen(cfg_path, "r");
    if (!f) return pol;
    char line[256];
    while (fgets(line, sizeof line, f)) {
        char *p = line;
        while (*p == ' ' || *p == '\t') p++;
        if (*p == '#' || *p == '\n' || *p == '\0') continue;
        if (strncmp(p, "profile=", 8) == 0) {
            char *v = p + 8;
            v[strcspn(v, " \t\r\n")] = 0;
            int parsed = o4_profile_to_policy(v);
            if (parsed >= -1) pol = parsed;
        }
    }
    fclose(f);
    return pol;
}

static void write_sysfs(const char *path, const char *val) {
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return;
    ssize_t w = write(fd, val, strlen(val));
    (void)w;
    close(fd);
}

static int is_charger_boot(void) {
    char buf[16] = {0};
    int fd = open(TG_AU_BOOTMODE_PATH, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    ssize_t r = read(fd, buf, sizeof buf - 1);
    close(fd);
    return (r > 0 && buf[0] == '1');
}

static void gpio_ensure(int pin) {
    char dir[128], dpath[128], num[16];
    snprintf(dir, sizeof dir, "/sys/class/gpio/gpio%d", pin);
    if (access(dir, F_OK) != 0) {
        snprintf(num, sizeof num, "%d", pin);
        write_sysfs(TG_AU_GPIO_EXPORT, num);
    }
    snprintf(dpath, sizeof dpath, "/sys/class/gpio/gpio%d/direction", pin);
    write_sysfs(dpath, "out");
}

static void gpio_set(int pin, int val) {
    char path[128];
    snprintf(path, sizeof path, "/sys/class/gpio/gpio%d/value", pin);
    write_sysfs(path, val ? "1" : "0");
}

static void gpio_rail_cycle(int allow_intr) {
    gpio_ensure(TG_AU_GPIO_SYS);
    gpio_ensure(TG_AU_GPIO_FEM);
    gpio_ensure(TG_AU_GPIO_RESET);

    gpio_set(TG_AU_GPIO_SYS, 0);
    gpio_set(TG_AU_GPIO_FEM, 0);
    gpio_set(TG_AU_GPIO_RESET, 0);
    if (allow_intr) {
        sleep_ms_intr(2000);
        if (g_stop) return;
    } else {
        struct timespec ts = { 2, 0 };
        nanosleep(&ts, NULL);
    }

    gpio_set(TG_AU_GPIO_SYS, 1);
    gpio_set(TG_AU_GPIO_FEM, 1);
    if (allow_intr) {
        sleep_ms_intr(1000);
        if (g_stop) return;
    } else {
        struct timespec ts = { 1, 0 };
        nanosleep(&ts, NULL);
    }

    gpio_set(TG_AU_GPIO_RESET, 1);
}

static void stock_agent_ctl(int start) {
#ifdef __ANDROID__
    __system_property_set(start ? "ctl.start" : "ctl.stop", "dji_sdrs_agent");
    if (!start) {
        char st[PROP_VALUE_MAX];
        for (int i = 0; i < 50 && !g_stop; i++) {
            st[0] = 0;
            __system_property_get("init.svc.dji_sdrs_agent", st);
            if (!strcmp(st, "stopped") || !st[0]) break;
            sleep_ms_intr(100);
        }
    }
#else
    (void)start;
#endif
}

static pid_t spawn_agent(const char *dji_json_path) {
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        setenv("DJI_JSON", dji_json_path, 1);
        execl(TG_AU_AGENT_BIN, "dji_sdrs_agent", (char *)NULL);
        _exit(127);
    }
    return pid;
}

static void stop_child(pid_t *pid_ptr) {
    pid_t pid = *pid_ptr;
    if (pid <= 0) return;
    *pid_ptr = -1;
    kill(pid, SIGTERM);
    for (int i = 0; i < 30; i++) {
        int st = 0;
        if (waitpid(pid, &st, WNOHANG) == pid) return;
        struct timespec ts = { 0, 100 * 1000000L };
        nanosleep(&ts, NULL);
    }
    kill(pid, SIGKILL);
    int st = 0;
    waitpid(pid, &st, 0);
}

static int stage_artifacts(const char *run_dir, int policy, char *dji_mem_path, size_t dji_cap) {
    char cp_src[512], p_patch5[512], p_flip616[512], p_cp[512], p_fb[512];
    if (snprintf(cp_src, sizeof cp_src, "%s/cp.img", TG_AU_FW_DIR) >= (int)sizeof cp_src ||
        snprintf(p_patch5, sizeof p_patch5, "%s/door_patch5.img", run_dir) >= (int)sizeof p_patch5 ||
        snprintf(p_flip616, sizeof p_flip616, "%s/door_flip616.img", run_dir) >= (int)sizeof p_flip616 ||
        snprintf(p_cp, sizeof p_cp, "%s/cp_mem.img", run_dir) >= (int)sizeof p_cp ||
        snprintf(p_fb, sizeof p_fb, "%s/fastboot_mem.json", run_dir) >= (int)sizeof p_fb ||
        snprintf(dji_mem_path, dji_cap, "%s/dji_mem.json", run_dir) >= (int)dji_cap) {
        logf("run_dir path too long");
        return -1;
    }

    size_t cp_len = 0;
    uint8_t *cp_buf = read_file_all(cp_src, &cp_len);
    if (!cp_buf) {
        logf("cannot read %s: %s", cp_src, strerror(errno));
        return -1;
    }
    char err[256] = {0};
    if (o4_patch_cp_container(cp_buf, cp_len, policy, err, sizeof err) != 0) {
        logf("refusing to patch cp.img: %s", err);
        write_status(run_dir, "error: %s\n", err);
        free(cp_buf);
        return -1;
    }

    uint8_t door[O4_DOOR_IMAGE_SIZE];
    int n1 = o4_build_door_patch5(door, sizeof door);
    if (n1 != (int)O4_DOOR_IMAGE_SIZE || write_all(p_patch5, door, (size_t)n1) != 0) {
        logf("failed to write %s", p_patch5);
        free(cp_buf);
        return -1;
    }
    int n2 = o4_build_door_flip616(door, sizeof door);
    if (n2 != (int)O4_DOOR_IMAGE_SIZE || write_all(p_flip616, door, (size_t)n2) != 0) {
        logf("failed to write %s", p_flip616);
        free(cp_buf);
        return -1;
    }
    if (write_all(p_cp, cp_buf, cp_len) != 0) {
        logf("failed to write %s", p_cp);
        free(cp_buf);
        return -1;
    }
    free(cp_buf);

    char fb_buf[4096];
    int fblen = o4_build_fastboot_batch(run_dir, fb_buf, sizeof fb_buf);
    if (fblen <= 0 || write_all(p_fb, fb_buf, (size_t)fblen) != 0) {
        logf("failed to write %s", p_fb);
        return -1;
    }

    size_t dji_len = 0;
    uint8_t *dji_raw = read_file_all(TG_AU_STOCK_DJI_JSON, &dji_len);
    if (!dji_raw) {
        logf("cannot read %s: %s", TG_AU_STOCK_DJI_JSON, strerror(errno));
        return -1;
    }
    size_t out_cap = dji_len + 1024;
    char *dji_out = (char *)malloc(out_cap);
    if (!dji_out) {
        free(dji_raw);
        return -1;
    }
    int out_len = o4_rewrite_dji_json((const char *)dji_raw, p_fb, dji_out, out_cap);
    free(dji_raw);
    if (out_len <= 0 || write_all(dji_mem_path, dji_out, (size_t)out_len) != 0) {
        logf("failed to rewrite %s", TG_AU_STOCK_DJI_JSON);
        free(dji_out);
        return -1;
    }
    free(dji_out);
    return 0;
}

static void restore_stock_modem(pid_t *child, const char *run_dir, int allow_intr) {
    stop_child(child);
    unlink(TG_AU_BRINGUP_MARKER);
    stock_agent_ctl(1);
    if (allow_intr) {
        sleep_ms_intr(2000);
        if (g_stop) return;
    } else {
        struct timespec ts = { 2, 0 };
        nanosleep(&ts, NULL);
    }
    gpio_rail_cycle(allow_intr);
    write_status(run_dir, "stock\n");
}

int main(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_sig;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    const char *run_dir = getenv("TG_RUN_DIR");
    if (!run_dir || !*run_dir) run_dir = "/data/tinkerglass/run/modem";
    mkdir(run_dir, 0755);

    const char *cfg_file = getenv("TG_CONFIG_FILE");
    int charger = is_charger_boot();
    int active_policy = -1; /* modem starts stock */
    int stock_stopped = 0;
    pid_t child = -1;
    char dji_mem_path[512] = {0};

    write_status(run_dir, charger ? "stock (charger mode)\n" : "stock\n");

    while (!g_stop) {
        int want = read_configured_policy(cfg_file);
        if (want != active_policy) {
            if (want == -1) {
                if (stock_stopped || child > 0) {
                    logf("profile changed to stock; restoring stock dji_sdrs_agent");
                    restore_stock_modem(&child, run_dir, 1);
                    stock_stopped = 0;
                } else {
                    write_status(run_dir, charger ? "stock (charger mode)\n" : "stock\n");
                }
                active_policy = -1;
            } else if (charger) {
                /* USB-only (Charger) boot: Sparrow2 USB host controller and stock dji_sdrs_agent
                 * are not started without a battery. Validate and stage artifacts now so any
                 * firmware mismatch surfaces immediately, without touching modem GPIOs. */
                logf("charger bootmode: staging profile=%s (policy %d) for battery boot",
                     o4_policy_to_name(want), want);
                if (stage_artifacts(run_dir, want, dji_mem_path, sizeof dji_mem_path) == 0) {
                    write_status(run_dir, "profile=%s policy=%d (applies on battery)\n",
                                 o4_policy_to_name(want), want);
                }
                active_policy = want;
            } else {
                logf("applying profile=%s (policy %d)", o4_policy_to_name(want), want);
                if (stage_artifacts(run_dir, want, dji_mem_path, sizeof dji_mem_path) != 0) {
                    active_policy = want;
                } else {
                    if (!stock_stopped) {
                        stock_agent_ctl(0);
                        sleep_ms_intr(1000);
                        stock_stopped = 1;
                    }
                    stop_child(&child);
                    unlink(TG_AU_BRINGUP_MARKER);
                    child = spawn_agent(dji_mem_path);
                    if (child < 0) {
                        logf("fork dji_sdrs_agent failed: %s", strerror(errno));
                        sleep_ms_intr(2000);
                        continue;
                    }
                    sleep_ms_intr(3000);
                    if (!g_stop) {
                        gpio_rail_cycle(1);
                        active_policy = want;
                        write_status(run_dir, "profile=%s policy=%d\n", o4_policy_to_name(want), want);
                        logf("modem rail-cycled with profile=%s (policy %d, agent pid %d)",
                             o4_policy_to_name(want), want, (int)child);
                    }
                }
            }
        }

        if (child > 0) {
            int st = 0;
            pid_t r = waitpid(child, &st, WNOHANG);
            if (r == child) {
                logf("dji_sdrs_agent exited (status=%d); restarting", st);
                child = -1;
                active_policy = -2;
                sleep_ms_intr(2000);
                continue;
            }
        }
        sleep_ms_intr(500);
    }

    if (stock_stopped || child > 0) {
        logf("stopping; restoring stock dji_sdrs_agent");
        restore_stock_modem(&child, run_dir, 0);
    }
    write_status(run_dir, "stopped\n");
    return 0;
}

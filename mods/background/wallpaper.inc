#include <sys/file.h>
#include <sys/mman.h>
#include <stdint.h>
#include <sys/stat.h>
#include <limits.h>
#include "wallpaper_media.h"

#define WALLPAPER_LOCK TG_PATH_RUN "/background/wallpaper.lock"
#define WALLPAPER_PRIMARY "/mnt/media_rw/sdcard0/DCIM/100MEDIA/wallpaper.mp4"
#define WALLPAPER_LEGACY "/mnt/media_rw/sdcard0/DCIM/100MEDIA/background.mp4"
#define WALLPAPER_PATH_CAP 256
static int (*life_count)(void *);
static void *(*life_at)(void *,int);
static unsigned char (*life_visible)(void *);
static void *life_group,*life_root_class,*life_gallery,*life_player;
static int life_load(void) {
    if(life_group) return 1;
    life_count=(int(*)(void*))dlsym(RTLD_DEFAULT,"CoreGroup_CountViews");
    life_at=(void*(*)(void*,int))dlsym(RTLD_DEFAULT,"CoreGroup_GetViewAtIndex");
    life_visible=(unsigned char(*)(void*))dlsym(RTLD_DEFAULT,"CoreGroup_OnGetVisible");
    life_root_class=dlsym(RTLD_DEFAULT,"__vmt_DuFPVApplication");
    life_gallery=dlsym(RTLD_DEFAULT,"__vmt_DuGalleryMenuNavigationPage");
    life_player=dlsym(RTLD_DEFAULT,"__vmt_DuGalleryMenuBasePlayerPage");
    void *g=dlsym(RTLD_DEFAULT,"__vmt_CoreGroup");
    if(!life_count||!life_at||!life_visible||!life_root_class||!life_gallery||!life_player||!g) return 0;
    life_group=g; return 1;
}
static void *life_vmt(void *o) { return o ? *(void**)o : NULL; }
/* Same class ancestor offset used by the stock analog module on this firmware. */
static int life_is(void *o,void *klass) {
    if(!klass) return 0;
    void *v=life_vmt(o);
    for(int i=0;v&&i<32;i++,v=*(void**)((char*)v+0x10)) if(v==klass) return 1;
    return 0;
}

enum {
    LIFE_GALLERY_REASON_NONE=0,
    LIFE_GALLERY_REASON_ROOT_MISSING=1,
    LIFE_GALLERY_REASON_SYMBOLS=2,
    LIFE_GALLERY_REASON_ROOT_CLASS=3,
    LIFE_GALLERY_REASON_ROOT_GROUP=4,
    LIFE_GALLERY_REASON_DEPTH_LIMIT=5,
    LIFE_GALLERY_REASON_BUDGET_LIMIT=6,
    LIFE_GALLERY_REASON_COUNT_NEGATIVE=7,
    LIFE_GALLERY_REASON_COUNT_TOO_LARGE=8
};
static int life_gallery_reason;
static int life_gallery_bad_count=-1, life_gallery_bad_depth=-1;
static void *life_gallery_bad_group;
static void life_gallery_unknown(int reason) {
    if(life_gallery_reason==LIFE_GALLERY_REASON_NONE) life_gallery_reason=reason;
}
/* Scan visible groups only; unknown if the bounded scan cannot finish. */
static int life_scan(void *o,int depth,int *budget) {
    if(!o||!life_is(o,life_group)) return 0;
    if(!life_visible(o)) return 0;
    if(life_is(o,life_gallery)||life_is(o,life_player)) return 1;
    if(depth>=8) { life_gallery_unknown(LIFE_GALLERY_REASON_DEPTH_LIMIT); return -1; }
    if(*budget<=0) { life_gallery_unknown(LIFE_GALLERY_REASON_BUDGET_LIMIT); return -1; }
    int n=life_count(o), unknown=0;
    if(n<0) { life_gallery_bad_count=n; life_gallery_bad_depth=depth; life_gallery_bad_group=o; life_gallery_unknown(LIFE_GALLERY_REASON_COUNT_NEGATIVE); return -1; }
    if(n>512) { life_gallery_bad_count=n; life_gallery_bad_depth=depth; life_gallery_bad_group=o; life_gallery_unknown(LIFE_GALLERY_REASON_COUNT_TOO_LARGE); return -1; }
    for(int i=0;i<n;i++) {
        if(--*budget<0) { life_gallery_unknown(LIFE_GALLERY_REASON_BUDGET_LIMIT); return -1; }
        int r=life_scan(life_at(o,i),depth+1,budget);
        if(r==1) return 1;
        if(r<0) unknown=1;
    }
    return unknown?-1:0;
}
static const char *life_gallery_reason_name(int reason) {
    switch(reason) {
        case LIFE_GALLERY_REASON_ROOT_MISSING: return "root-missing";
        case LIFE_GALLERY_REASON_SYMBOLS: return "symbols-missing";
        case LIFE_GALLERY_REASON_ROOT_CLASS: return "root-class-mismatch";
        case LIFE_GALLERY_REASON_ROOT_GROUP: return "root-not-group";
        case LIFE_GALLERY_REASON_DEPTH_LIMIT: return "depth-limit";
        case LIFE_GALLERY_REASON_BUDGET_LIMIT: return "view-budget";
        case LIFE_GALLERY_REASON_COUNT_NEGATIVE: return "negative-view-count";
        case LIFE_GALLERY_REASON_COUNT_TOO_LARGE: return "view-count-over-512";
        default: return "none";
    }
}
static int life_mode(void) {
    FILE *f=fopen(TG_PATH_ANALOG_DIR "/analog.conf","r"); char line[128];int mode=-1;
    if(!f) return -1;
    while(fgets(line,sizeof line,f)) { if(sscanf(line,"mode=%d",&mode)==1) break; }
    fclose(f);return mode;
}

/* Gallery visibility remains an early yield signal; the V19 local entry guard
 * additionally defers the selected local clip until cleanup is qualified. */
static int life_gallery_state(void) {
    life_gallery_reason=LIFE_GALLERY_REASON_NONE;
    life_gallery_bad_count=-1; life_gallery_bad_depth=-1; life_gallery_bad_group=NULL;
    void *root=__atomic_load_n(&g_x1_root,__ATOMIC_ACQUIRE);
    if(!root) { life_gallery_unknown(LIFE_GALLERY_REASON_ROOT_MISSING); return -1; }
    if(!life_load()) { life_gallery_unknown(LIFE_GALLERY_REASON_SYMBOLS); return -1; }
    if(!life_is(root,life_root_class)) { life_gallery_unknown(LIFE_GALLERY_REASON_ROOT_CLASS); return -1; }
    if(!life_is(root,life_group)) { life_gallery_unknown(LIFE_GALLERY_REASON_ROOT_GROUP); return -1; }
    int budget=512;
    return life_scan(root,0,&budget);
}
/* Do not contend with an active Analog transition or Gallery/player page.
 * O4 link state is deliberately not monitored: connected-but-idle O4 is allowed
 * when DJI's existing player and video plane are actually free. */
static int wallpaper_mode_available(void) {
    if(life_mode()==1 || access(TG_PATH_ANALOG_DIR "/analog-enter",F_OK)==0 ||
       access(TG_PATH_ANALOG_DIR "/analog.cmd",F_OK)==0 ||
       access(TG_PATH_RUN "/" TG_FILE_GUI_HIDE,F_OK)==0 ||
       access(TG_PATH_RUN "/" TG_FILE_GUI_HIDDEN,F_OK)==0) return 0;
    return life_gallery_state()==0;
}

/* Uncapped normal playback; bounded startup, restart and cleanup. */
#define ALPHA_LOG(level, fmt, ...) TG_LOG(H, level, "MP4 wallpaper " fmt, ##__VA_ARGS__)
#define AW 1920
#define AH 1080
#define AB ((size_t)AW*AH*4)
static unsigned int alpha_used, alpha_cancel, alpha_state, pilot_user_stop;
static int pilot_success, pilot_run, pilot_analog_yield, pilot_gallery_yield, pilot_cleanup_verified;
/* Published only after our own verified restore/release. */
static void *pilot_rearm_manager;
static unsigned char *alpha_backup;
static void *alpha_obj, *alpha_bitmap, *alpha_root;
/* State: 0 not queued, 1 queued, 2 modified, 3 no modification, 4 restore queued,
 * 5 restored+verified, 6 restore failed. All bitmap calls on UI thread. */
static int alpha_valid(p0_xbitmap_lock *l) {
    return l && l->pixel1 && l->pitch1x==4 && l->pitch1y>=AW*4 &&
           l->pitch1y<=1048576 && !l->pixel2;
}
static void native_alpha_hide_on_ui(void *arg) {
    (void)arg;
    void *o=NULL,*b=NULL,*r=NULL;
    p0_xrect a={0,0,AW,AH};
    if (__atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE) || r2a_live_bitmap(&o,&b,&r)<0) goto fail;
    p0_xbitmap_lock *l=g_p0_lock_bitmap(b,0,a,1,1);
    if (!alpha_valid(l)) { if(l) g_p0_unlock_bitmap(l); goto fail; }
    for(int y=0;y<AH;y++) {
        unsigned char *row=(unsigned char*)l->pixel1+(size_t)y*l->pitch1y;
        memcpy(alpha_backup+(size_t)y*AW*4,row,AW*4);
        memset(row,0,AW*4);
    }
    alpha_obj=o; alpha_bitmap=b; alpha_root=r;
    g_p0_unlock_bitmap(l); g_p0_invalidate(r,a);
    ALPHA_LOG(TG_INFO,"HIDE: transparent black BGRA applied; complete backup saved");
    __atomic_store_n(&alpha_state,2U,__ATOMIC_RELEASE); return;
fail:
    ALPHA_LOG(TG_WARN,"SKIP: no pixels changed");
    __atomic_store_n(&alpha_state,3U,__ATOMIC_RELEASE);
}
static void alpha_restore(void *arg) {
    (void)arg;
    void *o=NULL,*b=NULL,*r=NULL;
    p0_xrect a={0,0,AW,AH};
    if(r2a_live_bitmap(&o,&b,&r)<0 || o!=alpha_obj || b!=alpha_bitmap || r!=alpha_root) goto fail;
    p0_xbitmap_lock *l=g_p0_lock_bitmap(b,0,a,0,1);
    if(!alpha_valid(l)) { if(l)g_p0_unlock_bitmap(l); goto fail; }
    for(int y=0;y<AH;y++) memcpy((unsigned char*)l->pixel1+(size_t)y*l->pitch1y,alpha_backup+(size_t)y*AW*4,AW*4);
    g_p0_unlock_bitmap(l);
    l=g_p0_lock_bitmap(b,0,a,1,0);
    if(!alpha_valid(l)) { if(l)g_p0_unlock_bitmap(l); goto fail; }
    int equal=1;
    for(int y=0;y<AH;y++) if(memcmp((unsigned char*)l->pixel1+(size_t)y*l->pitch1y,alpha_backup+(size_t)y*AW*4,AW*4)) { equal=0; break; }
    g_p0_unlock_bitmap(l); g_p0_invalidate(r,a);
    if(!equal) goto fail;
    ALPHA_LOG(TG_INFO,"RESTORE PASS: all 8294400 original BGRA bytes verified");
    __atomic_store_n(&alpha_state,5U,__ATOMIC_RELEASE); return;
fail:
    ALPHA_LOG(TG_ERROR,"RESTORE FAIL: reboot goggles; do not retry");
    __atomic_store_n(&alpha_state,6U,__ATOMIC_RELEASE);
}
/* Calls only the GUI's already-existing player manager. No client creation. */
static void **pilot_slot;
static void *pilot_manager;
static int (*pilot_state)(void *);
static int (*pilot_pos)(void *);
static void (*pilot_source)(const char *);
static void (*pilot_play)(int);
static void (*pilot_release)(void);
static void (*pilot_seek)(int);
static int pilot_seeking, pilot_seek_pos, pilot_inplace_disabled;
static uint64_t pilot_seek_time;
static int pilot_loops, pilot_eof_yield, pilot_eof_pending, pilot_preempted;
static uint64_t pilot_eof_time;
static unsigned int pilot_ack, pilot_done, pilot_replace_pending;
static int pilot_stage, pilot_started, pilot_pos0;
static int pilot_cycles, pilot_window_ok, pilot_last_pos;
static uint64_t pilot_last_advance;
#define PILOT_CYCLES 1
#define PILOT_EOF_STATE 12
static uint64_t pilot_deadline, pilot_release_time, pilot_idle_since, pilot_release_log;
static int pilot_release_state, pilot_release_plane, pilot_release_owner;
static char pilot_path[WALLPAPER_PATH_CAP];
static char pilot_active_path[WALLPAPER_PATH_CAP];
static struct stat pilot_media_stat, pilot_active_stat;
static uint64_t pilot_duration_ms;
static int pilot_seek_at_ms, pilot_eof_min_ms, pilot_fast_at_ms;
static void pilot_set_media_timing(uint64_t duration_ms)
{
    pilot_duration_ms = duration_ms;
    /* The accepted in-place loop seeks 333 ms before EOF. Short clips instead
     * use the already-qualified release/reopen path to avoid skipping much of
     * their content. */
    pilot_inplace_disabled = duration_ms < 5000ULL;
    pilot_seek_at_ms = pilot_inplace_disabled ? INT_MAX : (int)(duration_ms - 333ULL);
    pilot_eof_min_ms = (int)(duration_ms > 1000ULL ? duration_ms - 1000ULL : duration_ms / 2ULL);
    pilot_fast_at_ms = (int)(duration_ms > 1500ULL ? duration_ms - 1500ULL : INT_MAX);
}

static void *pilot_symbol(const char *name) {
    void *p=dlsym(RTLD_DEFAULT,name); Dl_info d;
    if(!p || !dladdr(p,&d) || !d.dli_fname || !strstr(d.dli_fname,"/libapp_util.so")) return NULL;
    return p;
}
/* Firmware-pinned libapp_util listener maps MEDIA_RELEASE_COMPLETE to 14.
 * doRelease clears state to 0; callback may arrive after that store.
 * doSetSource invokes native player_reset before setting a new source. */
static int pilot_released_state(int state) { return state==0 || state==14; }
static int pilot_video_plane_owner(void) {
    FILE *f=fopen("/proc/display/status","r"); char line[256]; int owner=-1;
    if(!f) return -1;
    while(fgets(line,sizeof line,f)) {
        if(strstr(line,"plane 4 - video:")) {
            if(strstr(line,"unused")) owner=0;
            else {
                char *p=strstr(line,"used by pid ");
                if(p) owner=atoi(p+12);
            }
            break;
        }
    }
    fclose(f); return owner;
}
/* DJI's persistent media service can retain the VOP video-plane allocation
 * while its PlayerManager is idle/released. Reuse is allowed only for that
 * exact service executable AND a released native manager state. Any other
 * owner, unknown PID, or active manager state continues to block playback. */
static int pilot_video_owner_is_dji_media_player(int pid) {
    char proc[64], exe[128];
    if(pid<=0) return 0;
    snprintf(proc,sizeof proc,"/proc/%d/exe",pid);
    ssize_t n=readlink(proc,exe,sizeof exe-1);
    if(n<=0 || (size_t)n>=sizeof exe) return 0;
    exe[n]='\0';
    return strcmp(exe,"/system/bin/dji_media_player")==0;
}
static int pilot_idle_display_for_owner(void *manager,int (*state_fn)(void *),int owner) {
    if(owner==0) return 1;
    if(owner<1 || !manager || !state_fn) return 0;
    if(!pilot_video_owner_is_dji_media_player(owner)) return 0;
    return pilot_released_state(state_fn(manager));
}
static int pilot_idle_display_for(void *manager,int (*state_fn)(void *)) {
    return pilot_idle_display_for_owner(manager,state_fn,pilot_video_plane_owner());
}
static int pilot_idle_display(void) {
    return pilot_idle_display_for(pilot_manager,pilot_state);
}
/* V19: firmware-pinned EW local Gallery entry slot, not a text/code patch.
 * All gate state and object operations are on the UI thread. No UI waits.
 * Scope: local SD Gallery clip, aircraft disconnected, RAM-only bench. */
typedef void (*gallery_entry_fn)(void *,void *);
static gallery_entry_fn gallery_original;
static void **gallery_slot;
static void (*gallery_lock)(void *),(*gallery_unlock)(void *);
static void *gallery_item_class,*gallery_pending,*gallery_model,*gallery_uuid,*gallery_sender;
static int gallery_guard_installed,gallery_blocked;
static uint64_t gallery_requested_ns;
static void pilot_finish(void);
static void gallery_entry(void *,void *);
/* The GOT entry is in a RELRO page. Only a verified private non-executable
 * mapping is writable temporarily; restore its original protection. */
static int gallery_swap(void **slot,void *expected,void *replacement) {
    long size=sysconf(_SC_PAGESIZE);
    if(size<=0 || ((unsigned long)size & ((unsigned long)size-1)) || !slot ||
       ((uintptr_t)slot % sizeof(void *))) return 0;
    uintptr_t a=(uintptr_t)slot, page=a & ~((uintptr_t)size-1);
    FILE *f=fopen("/proc/self/maps","r"); char line[1024],perm[5];
    unsigned long lo,hi;int prot=-1;
    if(!f) return 0;
    while(fgets(line,sizeof line,f)) {
        if(sscanf(line,"%lx-%lx %4s",&lo,&hi,perm)==3 && page>=lo && page+(uintptr_t)size<=hi &&
           perm[0]=='r' && perm[2]=='-' && perm[3]=='p' && strstr(line,"/libew_gls.so")) {
            prot=PROT_READ | (perm[1]=='w'?PROT_WRITE:0);break;
        }
    }
    fclose(f);
    if(prot<0 || __atomic_load_n(slot,__ATOMIC_ACQUIRE)!=expected) return 0;
    if(!(prot&PROT_WRITE) && mprotect((void*)page,(size_t)size,prot|PROT_WRITE)!=0) return 0;
    int ok=__atomic_compare_exchange_n(slot,&expected,replacement,0,__ATOMIC_ACQ_REL,__ATOMIC_ACQUIRE);
    if(!(prot&PROT_WRITE) && mprotect((void*)page,(size_t)size,prot)!=0) {
        if(ok) __atomic_store_n(slot,expected,__ATOMIC_RELEASE);
        (void)mprotect((void*)page,(size_t)size,prot);
        ALPHA_LOG(TG_ERROR,"GALLERY GUARD protection restore failed; reboot");return 0;
    }
    return ok;
}
static int gallery_guard_install(void) {
    if(gallery_guard_installed) return 0;
    void *p=dlsym(RTLD_DEFAULT,"DuGalleryMenuFileItem_enterPlayerPage");
    Dl_info d;
    gallery_lock=(void(*)(void*))dlsym(RTLD_DEFAULT,"EwLockObject");
    gallery_unlock=(void(*)(void*))dlsym(RTLD_DEFAULT,"EwUnlockObject");
    gallery_item_class=dlsym(RTLD_DEFAULT,"__vmt_DuGalleryMenuFileItem");
    if(!p || !dladdr(p,&d) || !d.dli_fname || !strstr(d.dli_fname,"/libew_gls.so") ||
       !gallery_lock || !gallery_unlock || !gallery_item_class) return 0;
    uintptr_t bias=(uintptr_t)p-0x87d1f4UL;
    if((uintptr_t)gallery_item_class!=bias+0x6c764f0UL) return 0;
    gallery_slot=(void**)(bias+0x6cb90f8UL);
    gallery_original=(gallery_entry_fn)p;
    if(!gallery_swap(gallery_slot,p,(void*)gallery_entry)) return 0;
    gallery_guard_installed=1;gallery_blocked=1;
    ALPHA_LOG(TG_INFO,"GALLERY GUARD installed; local entry deferred while wallpaper owns decoder");
    return 1;
}
static int gallery_guard_remove(void) {
    if(!gallery_guard_installed) return 1;
    if(!gallery_swap(gallery_slot,(void*)gallery_entry,(void*)gallery_original)) {
        ALPHA_LOG(TG_ERROR,"GALLERY GUARD restore failed; reboot");return 0;
    }
    gallery_guard_installed=0;gallery_blocked=0;
    ALPHA_LOG(TG_INFO,"GALLERY GUARD original slot restored");return 1;
}
/* Verify the retained object is still part of a visible tree before replay. */
static int gallery_contains(void *o,void *target,int depth,int *budget) {
    if(!o || depth>12 || --*budget<0) return 0;
    if(o==target) return life_is(o,life_group) && life_visible(o);
    if(!life_is(o,life_group) || !life_visible(o)) return 0;
    int n=life_count(o); if(n<0 || n>512) return 0;
    for(int i=0;i<n;i++) if(gallery_contains(life_at(o,i),target,depth+1,budget)) return 1;
    return 0;
}
static void gallery_clear(int replay) {
    void *o=gallery_pending,*sender=gallery_sender;
    if(!o) return;
    gallery_pending=NULL;gallery_sender=NULL;
    void *root=__atomic_load_n(&g_x1_root,__ATOMIC_ACQUIRE);
    int budget=1024;
    uint64_t now=e0_clock_ns(CLOCK_MONOTONIC);
    int valid=replay && !__atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE) &&
        !__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE) && now-gallery_requested_ns<=5000000000ULL &&
        life_mode()!=1 && access(TG_PATH_ANALOG_DIR "/analog-enter",F_OK)!=0 &&
        access(TG_PATH_ANALOG_DIR "/analog.cmd",F_OK)!=0 &&
        access(TG_PATH_RUN "/" TG_FILE_GUI_HIDE,F_OK)!=0 &&
        access(TG_PATH_RUN "/" TG_FILE_GUI_HIDDEN,F_OK)!=0 &&
        life_gallery_state()==1 && root && gallery_contains(root,o,0,&budget) &&
        life_is(o,gallery_item_class) && *(void**)((char*)o+0x3f8)==gallery_model &&
        gallery_model && *(void**)((char*)gallery_model+0x30)==gallery_uuid;
    if(valid) {
        ALPHA_LOG(TG_INFO,"GALLERY GUARD replay after qualified release; wait_ms=%llu",(unsigned long long)((now-gallery_requested_ns)/1000000ULL));
        gallery_original(o,sender);
    } else ALPHA_LOG(TG_WARN,"GALLERY GUARD request cancelled; changed selection, expired or cleanup failed; select clip again only if healthy");
    if(gallery_model) gallery_unlock(gallery_model);
    gallery_unlock(o);
    gallery_model=NULL;gallery_uuid=NULL;
}
static void gallery_entry(void *o,void *sender) {
    if(!gallery_blocked) { if(gallery_original)gallery_original(o,sender);return; }
    if(pilot_stage<1 || pilot_stage>4 || !pilot_started || !o ||
       (sender && sender!=o) || !life_is(o,gallery_item_class) || life_gallery_state()!=1) {
        ALPHA_LOG(TG_WARN,"GALLERY GUARD unqualified request held; no native entry");return;
    }
    if(gallery_pending) {
        if(o!=gallery_pending) gallery_clear(0);
        else { ALPHA_LOG(TG_INFO,"GALLERY GUARD duplicate request coalesced");return; }
    }
    void *model=*(void**)((char*)o+0x3f8);
    if(!model || !*(void**)((char*)model+0x30)) return;
    gallery_lock(o);gallery_lock(model);gallery_pending=o;gallery_sender=sender;
    gallery_model=model;gallery_uuid=*(void**)((char*)model+0x30);
    gallery_requested_ns=e0_clock_ns(CLOCK_MONOTONIC);
    ALPHA_LOG(TG_INFO,"GALLERY GUARD deferred: run=%d stage=%d",pilot_run,pilot_stage);
    if(pilot_stage!=4) {
        pilot_gallery_yield=1;
        pilot_window_ok=(pilot_stage==3 && pilot_slot && *pilot_slot==pilot_manager &&
                         __atomic_load_n(&alpha_state,__ATOMIC_ACQUIRE)==2U);
        pilot_finish();
    }
}

static void pilot_finish(void) {
    if(__atomic_load_n(&alpha_state,__ATOMIC_ACQUIRE)==2U) alpha_restore(NULL);
    if(pilot_started) {
        if(pilot_slot && *pilot_slot==pilot_manager) { pilot_release(); ALPHA_LOG(TG_INFO,"RELEASE queued through existing manager"); }
        else ALPHA_LOG(TG_ERROR,"Manager identity changed: reboot; no release attempted");
    }
    pilot_stage=4;
    pilot_release_time=e0_clock_ns(CLOCK_MONOTONIC);
    pilot_deadline=pilot_release_time+20000000000ULL;
    pilot_idle_since=0; pilot_release_log=0;
    pilot_release_state=-2; pilot_release_plane=-2; pilot_release_owner=-2;
}
static void pilot_tick(void *arg) {
    (void)arg;
    uint64_t now=e0_clock_ns(CLOCK_MONOTONIC);
    if(pilot_stage==4) {
        /* A mode transition can arrive while the EOF release is in flight. */
        if(pilot_eof_yield && pilot_started) {
            if(access(TG_PATH_ANALOG_DIR "/analog-enter",F_OK)==0) pilot_analog_yield=1;
            if(life_gallery_state()==1 && !pilot_gallery_yield) {
                pilot_gallery_yield=1;
                ALPHA_LOG(TG_INFO,"GALLERY yield during EOF release");
            }
        }
        int same=pilot_slot && *pilot_slot==pilot_manager;
        int state=same && pilot_state ? pilot_state(pilot_manager) : -1;
        int owner=pilot_video_plane_owner();
        int idle=pilot_idle_display_for_owner(pilot_manager,pilot_state,owner);
        if(pilot_started && (state!=pilot_release_state || idle!=pilot_release_plane || owner!=pilot_release_owner || now-pilot_release_log>=2000000000ULL)) {
            ALPHA_LOG(TG_INFO,"RELEASE observation: elapsed_ms=%llu manager_same=%d state=%d plane_unused=%d video_plane_owner=%d",(unsigned long long)((now-pilot_release_time)/1000000ULL),same,state,idle,owner);
            pilot_release_log=now; pilot_release_state=state; pilot_release_plane=idle; pilot_release_owner=owner;
        }
        if(same && pilot_released_state(state) && idle) { if(!pilot_idle_since) pilot_idle_since=now; }
        else pilot_idle_since=0;
        if(!pilot_started || (pilot_idle_since && now-pilot_idle_since>=1000000000ULL)) {
            unsigned ast=__atomic_load_n(&alpha_state,__ATOMIC_ACQUIRE);
            pilot_cleanup_verified=(!pilot_started || ast==0U || ast==3U || ast==5U);
            if(pilot_started && pilot_cleanup_verified && !gallery_guard_remove()) {
                pilot_cleanup_verified=0; gallery_clear(0);
                __atomic_store_n(&pilot_done,1U,__ATOMIC_RELEASE);goto ack;
            }
            if(!pilot_cleanup_verified) gallery_clear(0);
            /* State 5 is restore-verified. Unknown Gallery scans still yield,
             * but after verified cleanup they must re-arm the SAME media and let
             * boot_wait_ready require a definite home state. Do not wait for a
             * different file merely because the scan returned unknown. */
            if(pilot_started && pilot_cleanup_verified &&
               ((pilot_window_ok && ast==5U) ||
                ((pilot_gallery_yield || pilot_analog_yield) && (ast==0U || ast==3U || ast==5U))) &&
               !__atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE)) {
                ++pilot_cycles;
                pilot_success=1; pilot_rearm_manager=pilot_manager;
                ALPHA_LOG(TG_INFO,"CYCLE %d/%d PASS: restored, manager released state=%d, plane unused",pilot_cycles,PILOT_CYCLES,state);
                if(pilot_cycles<PILOT_CYCLES && !__atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE)) {
                    pilot_started=0; pilot_window_ok=0;
                    pilot_stage=5; pilot_deadline=now+2000000000ULL;
                    goto ack;
                }
            }
            ALPHA_LOG(TG_INFO,"END: manager idle and video plane unused (if started); alpha_state=%u",__atomic_load_n(&alpha_state,__ATOMIC_ACQUIRE));
            if(pilot_cleanup_verified) gallery_clear(1);
            __atomic_store_n(&pilot_done,1U,__ATOMIC_RELEASE);
        } else if(now>=pilot_deadline) { ALPHA_LOG(TG_ERROR,"Release not verified: manager_same=%d state=%d plane_unused=%d video_plane_owner=%d; reboot before further use",same,state,idle,owner); gallery_clear(0); __atomic_store_n(&pilot_done,1U,__ATOMIC_RELEASE); }
        goto ack;
    }
    if(__atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE)) { pilot_finish(); goto ack; }
    /* Only the remembered-channel Select Aircraft -> Analog route is tested.
     * Analog entry/service worker holds off until the gate is released. */
    if(pilot_started && access(TG_PATH_ANALOG_DIR "/analog-enter",F_OK)==0) {
        pilot_analog_yield=1;
        pilot_window_ok=(pilot_stage==3 && pilot_slot && *pilot_slot==pilot_manager &&
                         __atomic_load_n(&alpha_state,__ATOMIC_ACQUIRE)==2U);
        ALPHA_LOG(TG_INFO,"HANDOFF request: run=%d stage=%d loops=%d",pilot_run,pilot_stage,pilot_loops);
        pilot_finish(); goto ack;
    }
    if(pilot_started && pilot_stage>=1 && pilot_stage<=3) {
        int gallery=life_gallery_state();
        if(gallery!=0) {
            pilot_gallery_yield=1; /* includes unknown: yield first, resume only when home is proven */
            pilot_window_ok=(gallery==1 && pilot_stage==3 && pilot_slot && *pilot_slot==pilot_manager &&
                             __atomic_load_n(&alpha_state,__ATOMIC_ACQUIRE)==2U);
            ALPHA_LOG(TG_INFO,"GALLERY yield: visible=%d reason=%s count=%d depth=%d group=%p stage=%d loops=%d",gallery,life_gallery_reason_name(life_gallery_reason),life_gallery_bad_count,life_gallery_bad_depth,life_gallery_bad_group,pilot_stage,pilot_loops);
            pilot_finish(); goto ack;
        }
    }
    if(__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE)) {
        if(pilot_stage==3 && pilot_slot && *pilot_slot==pilot_manager &&
           pilot_state(pilot_manager)==5 && !pilot_idle_display() &&
           now-pilot_last_advance<1500000000ULL) {
            pilot_window_ok=1;
            ALPHA_LOG(TG_INFO,"RUN %d manual stop accepted after %d loops",pilot_run,pilot_loops);
        } else ALPHA_LOG(TG_WARN,"Manual stop before stable loop confirmation; no rearm");
        pilot_finish(); goto ack;
    }
    if(pilot_stage==5) {
        if(!pilot_slot || *pilot_slot!=pilot_manager || !pilot_released_state(pilot_state(pilot_manager)) || !pilot_idle_display()) {
            ALPHA_LOG(TG_WARN,"Inter-cycle idle check failed; no restart");
            __atomic_store_n(&pilot_done,1U,__ATOMIC_RELEASE); goto ack;
        }
        if(now>=pilot_deadline) { pilot_stage=0; __atomic_store_n(&alpha_state,0U,__ATOMIC_RELEASE); }
        goto ack;
    }
    if(pilot_stage==0) {
        if(!wallpaper_mode_available()) {
            pilot_preempted=1;
            ALPHA_LOG(TG_INFO,"AUTO WAIT: home or conflicting mode is active before source request");
            pilot_finish(); goto ack;
        }
        void *o=NULL,*b=NULL,*r=NULL;
        pilot_slot=(void**)pilot_symbol("_ZN13PlayerManager9mInstanceE");
        pilot_state=(int(*)(void*))pilot_symbol("_ZNK13PlayerManager8getStateEv");
        pilot_pos=(int(*)(void*))pilot_symbol("_ZNK13PlayerManager18getCurrentPositionEv");
        pilot_source=(void(*)(const char*))pilot_symbol("gls_player_play_file");
        pilot_play=(void(*)(int))pilot_symbol("gls_player_set_play_pause");
        pilot_release=(void(*)(void))pilot_symbol("gls_player_stop");
        pilot_seek=(void(*)(int))pilot_symbol("gls_player_seek");
        if(!pilot_seek) pilot_inplace_disabled=1;
        if(!pilot_slot || !(pilot_manager=*pilot_slot) || !pilot_state || !pilot_pos || !pilot_source || !pilot_play || !pilot_release || !pilot_idle_display() || r2a_live_bitmap(&o,&b,&r)<0 || (!pilot_released_state(pilot_state(pilot_manager)) || (pilot_rearm_manager && pilot_manager!=pilot_rearm_manager))) {
            ALPHA_LOG(TG_WARN,"SKIP: existing idle manager, symbols, bitmap or video plane not verified"); pilot_finish(); goto ack;
        }
        ALPHA_LOG(TG_INFO,"Existing manager idle/released state=%d; source request queued (native reset path)",pilot_state(pilot_manager));
        if(!gallery_guard_install()) { ALPHA_LOG(TG_ERROR,"GALLERY GUARD install failed; no playback; check firmware and reboot");pilot_finish();goto ack; }
        snprintf(pilot_active_path,sizeof pilot_active_path,"%s",pilot_path);
        pilot_active_stat=pilot_media_stat;
        __atomic_store_n(&pilot_replace_pending,0U,__ATOMIC_RELEASE);
        pilot_started=1; pilot_source(pilot_path); pilot_stage=1; pilot_deadline=now+6000000000ULL;
        goto ack;
    }
    if(!pilot_slot || *pilot_slot!=pilot_manager || (pilot_stage!=3 && now>=pilot_deadline)) {
        ALPHA_LOG(TG_WARN,"Phase %d timeout/identity change; cleanup",pilot_stage);
        pilot_finish(); goto ack;
    }
    int state=pilot_state(pilot_manager), pos=pilot_pos(pilot_manager);
    if(pilot_stage==1 && state==4) {
        ALPHA_LOG(TG_INFO,"Prepared; play queued, state=%d pos=%d",state,pos);
        pilot_pos0=pos; pilot_play(1); pilot_stage=2; pilot_deadline=now+6000000000ULL;
    } else if(pilot_stage==2 && state==5 && pos>0 && pos!=pilot_pos0 && !pilot_idle_display()) {
        ALPHA_LOG(TG_INFO,"Position advancing: state=%d pos=%d; applying transparency",state,pos);
        native_alpha_hide_on_ui(NULL);
        if(__atomic_load_n(&alpha_state,__ATOMIC_ACQUIRE)!=2U) { pilot_finish(); goto ack; }
        pilot_stage=3; pilot_deadline=0;
        pilot_pos0=pos; pilot_last_pos=pos; pilot_last_advance=now;
        if(pilot_eof_pending) {
            if(pilot_loops<2147483647) ++pilot_loops;
            pilot_eof_pending=0;
            ALPHA_LOG(TG_INFO,"EOF restart confirmed: loop=%d pos=%d elapsed_ms=%llu",pilot_loops,pos,(unsigned long long)((now-pilot_eof_time)/1000000ULL));
        }
    } else if(pilot_stage==3) {
        void *o=NULL,*b=NULL,*r=NULL;
        if(r2a_live_bitmap(&o,&b,&r)<0 || o!=alpha_obj || b!=alpha_bitmap || r!=alpha_root) {
            ALPHA_LOG(TG_WARN,"Bitmap changed during playback; cleanup"); pilot_finish(); goto ack;
        }
        if(state==PILOT_EOF_STATE) {
            if(pilot_last_pos>0) {
                if(pilot_seeking || pilot_last_pos<pilot_eof_min_ms) {
                    pilot_inplace_disabled=1;
                    ALPHA_LOG(TG_INFO,"EOF arrived before the normal loop point; using qualified release/reopen");
                }
                pilot_seeking=0; pilot_eof_yield=1; pilot_eof_time=now; pilot_window_ok=1;
                ALPHA_LOG(TG_INFO,"EOF complete: state=%d pos=%d last_playing_pos=%d; qualified release and reopen",state,pos,pilot_last_pos);
            } else ALPHA_LOG(TG_WARN,"EOF before any confirmed playback progress; waiting for media replacement");
            pilot_finish(); goto ack;
        }
        if(state!=5 || pilot_idle_display()) {
            ALPHA_LOG(TG_WARN,"Unexpected playback state=%d pos=%d last=%d; cleanup",state,pos,pilot_last_pos); pilot_finish(); goto ack;
        }
        if(__atomic_load_n(&pilot_replace_pending,__ATOMIC_ACQUIRE) &&
           !pilot_inplace_disabled && pos>=pilot_seek_at_ms) {
            pilot_eof_yield=1; pilot_eof_time=now; pilot_window_ok=1;
            ALPHA_LOG(TG_INFO,"Media replacement detected; releasing at loop boundary");
            pilot_finish(); goto ack;
        }
        if(pilot_seeking) {
            if(pilot_seeking==1 && pos>=0 && pos<2000) { pilot_seek_pos=pos; pilot_seeking=2; }
            else if(pilot_seeking==2 && pos>pilot_seek_pos && pos<3500) {
                if(pilot_loops<2147483647) ++pilot_loops;
                pilot_seeking=0; pilot_last_pos=pos; pilot_last_advance=now;
                ALPHA_LOG(TG_INFO,"INPLACE LOOP confirmed: loop=%d pos=%d seek_ms=%llu",pilot_loops,pos,(unsigned long long)((now-pilot_seek_time)/1000000ULL));
            }
            if(pilot_seeking && now-pilot_seek_time>=2500000000ULL) {
                ALPHA_LOG(TG_WARN,"Late seek not confirmed; safe cleanup"); pilot_finish();
            }
            goto ack;
        }
        if(pos<pilot_last_pos) { ALPHA_LOG(TG_WARN,"Unexpected position reversal; ending test"); pilot_finish(); goto ack; }
        if(pos>pilot_last_pos) { pilot_last_pos=pos; pilot_last_advance=now; }
        if(now-pilot_last_advance>=1500000000ULL) { ALPHA_LOG(TG_WARN,"Position stalled; ending test"); pilot_finish(); goto ack; }
        if(!pilot_inplace_disabled && pilot_seek && pos>=pilot_seek_at_ms) {
            pilot_seeking=1; pilot_seek_time=now;
            ALPHA_LOG(TG_INFO,"INPLACE seek queued: pos=%d remaining_ms=%llu",pos,
                      (unsigned long long)(pilot_duration_ms>(uint64_t)pos?pilot_duration_ms-(uint64_t)pos:0ULL));
            uint64_t seek_call_start=e0_clock_ns(CLOCK_MONOTONIC);
            pilot_seek(0);
            uint64_t seek_call_ms=(e0_clock_ns(CLOCK_MONOTONIC)-seek_call_start)/1000000ULL;
            ALPHA_LOG(TG_INFO,"INPLACE seek call returned: call_ms=%llu",(unsigned long long)seek_call_ms);
        }
    }
ack:
    __atomic_store_n(&pilot_ack,1U,__ATOMIC_RELEASE);
}
/* Conservative runtime memory budget. Read off the UI thread. */
static long pilot_mem_available(void) {
    FILE *f=fopen("/proc/meminfo","r");
    char line[256]; long kb=-1;
    if(!f) return -1;
    while(fgets(line,sizeof line,f)) {
        if(sscanf(line,"MemAvailable: %ld kB",&kb)==1) break;
    }
    fclose(f); return kb;
}
static int handoff_wait_home(void) {
    /* The Analog worker has released its mode marker. The next start attempt
     * performs the native manager/video-plane ownership check on the UI thread. */
    return !__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE);
}

static int gallery_wait_home(void) {
    return !__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE);
}

/* Initial startup: no fixed delay, no decoder/gate held while waiting.
 * Check readiness on the UI thread; RAM and media availability off it. */
static unsigned int boot_probe_ack;
static int boot_probe_result;
static void *boot_probe_manager;
static void boot_probe_tick(void *arg) {
    (void)arg;
    static int diag_seen,diag_mode,diag_gallery,diag_gallery_reason,diag_gui_hide,diag_enter,diag_cmd;
    static int diag_plane,diag_state,diag_released,diag_bitmap;
    static void *diag_manager;
    static void **player_slot_symbol;
    static int (*player_state_fn)(void *);
    boot_probe_result=0; boot_probe_manager=NULL;

    /* Read-only gate breakdown. Keep the original acceptance conditions below;
     * this diagnostic only explains which existing preflight is holding startup. */
    int mode=life_mode();
    int gallery=life_gallery_state();
    int gallery_reason=life_gallery_reason;
    int gui_hide=(access(TG_PATH_RUN "/" TG_FILE_GUI_HIDE,F_OK)==0);
    int gui_hidden=(access(TG_PATH_RUN "/" TG_FILE_GUI_HIDDEN,F_OK)==0);
    int enter=(access(TG_PATH_ANALOG_DIR "/analog-enter",F_OK)==0);
    int cmd=(access(TG_PATH_ANALOG_DIR "/analog.cmd",F_OK)==0);
    int gui_markers=gui_hide || gui_hidden;
    int mode_ok=!(mode==1 || enter || cmd || gui_markers) && gallery==0;
    int plane_owner=pilot_video_plane_owner();
    if(!player_slot_symbol) player_slot_symbol=(void**)pilot_symbol("_ZN13PlayerManager9mInstanceE");
    if(!player_state_fn) player_state_fn=(int(*)(void*))pilot_symbol("_ZNK13PlayerManager8getStateEv");
    void *manager=(player_slot_symbol?*player_slot_symbol:NULL);
    int player_state=(manager && player_state_fn)?player_state_fn(manager):-999;
    int released=(manager && player_state_fn)?pilot_released_state(player_state):0;
    int plane_idle=pilot_idle_display_for(manager,player_state_fn);
    void *o=NULL,*b=NULL,*r=NULL;
    int bitmap_ok=-1;
    if(mode_ok && plane_idle && manager && player_state_fn && released)
        bitmap_ok=(r2a_live_bitmap(&o,&b,&r)>=0);

    if(!diag_seen || mode!=diag_mode || gallery!=diag_gallery || gallery_reason!=diag_gallery_reason || gui_markers!=diag_gui_hide ||
       enter!=diag_enter || cmd!=diag_cmd || plane_owner!=diag_plane || manager!=diag_manager ||
       player_state!=diag_state || released!=diag_released || bitmap_ok!=diag_bitmap) {
        ALPHA_LOG(TG_INFO,"BOOT gate: analog_mode=%d gallery=%d gallery_reason=%s gui_hide=%d analog_enter=%d analog_cmd=%d video_plane_owner=%d plane_idle=%d manager=%p player_state=%d released=%d bitmap=%d root=%p",
                  mode,gallery,life_gallery_reason_name(gallery_reason),gui_markers,enter,cmd,plane_owner,plane_idle,manager,player_state,released,bitmap_ok,
                  __atomic_load_n(&g_x1_root,__ATOMIC_ACQUIRE));
        diag_seen=1;diag_mode=mode;diag_gallery=gallery;diag_gallery_reason=gallery_reason;diag_gui_hide=gui_markers;
        diag_enter=enter;diag_cmd=cmd;diag_plane=plane_owner;diag_manager=manager;
        diag_state=player_state;diag_released=released;diag_bitmap=bitmap_ok;
    }

    if(mode_ok && plane_idle && manager && player_state_fn && released && bitmap_ok==1) {
        boot_probe_result=1; boot_probe_manager=manager;
    }
    __atomic_store_n(&boot_probe_ack,1U,__ATOMIC_RELEASE);
}
static int boot_wait_ready(int resume) {
    uint64_t last_log=0;
    uint64_t begin=e0_clock_ns(CLOCK_MONOTONIC);
    uint64_t first_mem=0,first_media=0,first_root=0,first_ui=0;
    for(;;) {
        if(__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE)) return 0;
        uint64_t check_ns=e0_clock_ns(CLOCK_MONOTONIC);
        long kb=pilot_mem_available();
        char candidate[WALLPAPER_PATH_CAP];
        struct stat candidate_stat;
        uint64_t candidate_duration=0;
        int media=bg_wallpaper_media_probe(WALLPAPER_PRIMARY,WALLPAPER_LEGACY,candidate,sizeof candidate,&candidate_stat,&candidate_duration);
        if(media) {
            if(strcmp(pilot_path,candidate) || pilot_duration_ms!=candidate_duration ||
               pilot_media_stat.st_ino!=candidate_stat.st_ino || pilot_media_stat.st_size!=candidate_stat.st_size)
                ALPHA_LOG(TG_INFO,"MEDIA ready path=%s size=%lld duration_ms=%llu",candidate,
                          (long long)candidate_stat.st_size,(unsigned long long)candidate_duration);
            snprintf(pilot_path,sizeof pilot_path,"%s",candidate);
            pilot_media_stat=candidate_stat;
            pilot_set_media_timing(candidate_duration);
        }
        int root=__atomic_load_n(&g_x1_root,__ATOMIC_ACQUIRE)!=NULL;
        if(kb>=73728 && !first_mem) first_mem=check_ns;
        if(media && !first_media) first_media=check_ns;
        if(root && !first_root) first_root=check_ns;
        if(kb>=73728 && media && root) {
            __atomic_store_n(&boot_probe_ack,0U,__ATOMIC_RELEASE);
            if(r2a_post_retry(boot_probe_tick,40)<0) {
                ALPHA_LOG(TG_ERROR,"BOOT UI queue failed; no playback");return 0;
            }
            for(int n=0;!__atomic_load_n(&boot_probe_ack,__ATOMIC_ACQUIRE);n++) {
                if(n>=100) { ALPHA_LOG(TG_ERROR,"BOOT UI probe stalled; no playback");return 0; }
                r2a_sleep_ms(20);
            }
            if(boot_probe_result && boot_probe_manager) {
                if(pilot_rearm_manager && boot_probe_manager!=pilot_rearm_manager) {
                    ALPHA_LOG(TG_ERROR,"Manager identity changed after release; reboot");return 0;
                }
                first_ui=e0_clock_ns(CLOCK_MONOTONIC);
                uint64_t ready_ns=first_ui;
                ALPHA_LOG(TG_INFO,"%s ready: elapsed_ms=%llu available_kb=%ld mem_ms=%llu media_ms=%llu root_ms=%llu ui_ms=%llu",
                    resume?"REARM":"BOOT",
                    (unsigned long long)((ready_ns-begin)/1000000ULL),kb,
                    (unsigned long long)(first_mem?(first_mem-begin)/1000000ULL:999999ULL),
                    (unsigned long long)(first_media?(first_media-begin)/1000000ULL:999999ULL),
                    (unsigned long long)(first_root?(first_root-begin)/1000000ULL:999999ULL),
                    (unsigned long long)((first_ui-begin)/1000000ULL));
                return 1;
            }
        }
        uint64_t now=e0_clock_ns(CLOCK_MONOTONIC);
        if(!last_log || now-last_log>=10000000000ULL) {
            ALPHA_LOG(TG_INFO,"BOOT waiting: available_kb=%ld media=%d root=%d",kb,media,root);
            last_log=now;
        }
        r2a_sleep_ms((kb>=73728 && media && root)?100:200);
    }
}

static void *alpha_worker(void *arg) {
    (void)arg;
    int run=1;
    for(;;) {
        if(!boot_wait_ready(pilot_rearm_manager!=NULL)) return NULL;
        if(__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE)) return NULL;
        int gate=open(WALLPAPER_LOCK,O_RDWR|O_CREAT|O_CLOEXEC|O_NOFOLLOW,0600);
        if(gate<0) { ALPHA_LOG(TG_ERROR,"HANDOFF gate open failed; no playback");return NULL; }
        int held=0;
        for(int i=0;i<20;i++) {
            if(flock(gate,LOCK_EX|LOCK_NB)==0) { held=1;break; }
            r2a_sleep_ms(50);
        }
        if(!held) { close(gate); ALPHA_LOG(TG_INFO,"WALLPAPER ownership lock busy; waiting for readiness");continue; }
        if(__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE)) { close(gate);return NULL; }
        long kb=pilot_mem_available(), min_kb=kb;
        if(kb<73728) { close(gate); ALPHA_LOG(TG_INFO,"MEMORY WAIT: available_kb=%ld need=73728",kb);continue; }
        pilot_run=run; pilot_success=0; pilot_stage=0; pilot_started=0; pilot_window_ok=0;
        pilot_cycles=0; pilot_seeking=0; pilot_eof_yield=0; pilot_preempted=0; pilot_analog_yield=0; pilot_gallery_yield=0; pilot_cleanup_verified=0;
        __atomic_store_n(&alpha_state,0U,__ATOMIC_RELEASE);
        __atomic_store_n(&alpha_cancel,0U,__ATOMIC_RELEASE);
        __atomic_store_n(&pilot_done,0U,__ATOMIC_RELEASE);
        ALPHA_LOG(TG_INFO,"HANDOFF run=%d gate acquired; MEMORY entry available_kb=%ld",run,kb);
        uint64_t next_mem=0, next_media_check=0;
        alpha_backup=malloc(AB);
        if(!alpha_backup) { close(gate); ALPHA_LOG(TG_ERROR,"allocation failed");return NULL; }
        while(!__atomic_load_n(&pilot_done,__ATOMIC_ACQUIRE)) {
            uint64_t now=e0_clock_ns(CLOCK_MONOTONIC);
            if(pilot_started && now>=next_media_check) {
                next_media_check=now+500000000ULL;
                char candidate[WALLPAPER_PATH_CAP];
                struct stat candidate_stat;
                uint64_t candidate_duration=0;
                if(!bg_wallpaper_media_probe(WALLPAPER_PRIMARY,WALLPAPER_LEGACY,candidate,sizeof candidate,&candidate_stat,&candidate_duration) ||
                   !bg_wallpaper_media_same(&pilot_active_stat,pilot_active_path,&candidate_stat,candidate))
                    __atomic_store_n(&pilot_replace_pending,1U,__ATOMIC_RELEASE);
            }
            if(now>=next_mem) {
                next_mem=now+1000000000ULL; kb=pilot_mem_available();
                if(kb>=0 && kb<min_kb) min_kb=kb;
                if(kb<57344 && !__atomic_exchange_n(&alpha_cancel,1U,__ATOMIC_ACQ_REL))
                    ALPHA_LOG(TG_WARN,"MEMORY STOP: available_kb=%ld",kb);
            }
            __atomic_store_n(&pilot_ack,0U,__ATOMIC_RELEASE);
            if(r2a_post_retry(pilot_tick,40)<0) { ALPHA_LOG(TG_ERROR,"UI queue failed; gate held; reboot");return NULL; }
            for(int i=0;!__atomic_load_n(&pilot_ack,__ATOMIC_ACQUIRE);i++) {
                if(i==100) { __atomic_store_n(&alpha_cancel,1U,__ATOMIC_RELEASE);ALPHA_LOG(TG_ERROR,"UI stalled; reboot if frozen"); }
                r2a_sleep_ms(50);
            }
            /* Read UI-owned fields only after its release/acquire acknowledgement. */
            r2a_sleep_ms(pilot_stage==3 && (pilot_seeking || pilot_last_pos>=pilot_fast_at_ms) ? 25 : 100);
        }
        ALPHA_LOG(TG_INFO,"MEMORY minimum_available_kb=%ld",min_kb);
        unsigned st=__atomic_load_n(&alpha_state,__ATOMIC_ACQUIRE);
        if(st!=6U) {free(alpha_backup);alpha_backup=NULL;}
        if(!pilot_success) {
            if(pilot_preempted && !pilot_started && !__atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE) && !__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE)) {close(gate);continue;}
            if(pilot_started && pilot_cleanup_verified &&
               !__atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE) &&
               !__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE)) {
                char failed_path[WALLPAPER_PATH_CAP];
                struct stat failed_stat=pilot_active_stat;
                snprintf(failed_path,sizeof failed_path,"%s",pilot_active_path);
                pilot_rearm_manager=pilot_manager;
                close(gate);
                ALPHA_LOG(TG_WARN,"Playback did not reach a qualified run; waiting for a different valid media file");
                for(;;) {
                    if(__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE) ||
                       __atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE)) return NULL;
                    char candidate[WALLPAPER_PATH_CAP];
                    struct stat candidate_stat;
                    uint64_t candidate_duration=0;
                    if(bg_wallpaper_media_probe(WALLPAPER_PRIMARY,WALLPAPER_LEGACY,candidate,sizeof candidate,&candidate_stat,&candidate_duration) &&
                       !bg_wallpaper_media_same(&failed_stat,failed_path,&candidate_stat,candidate)) break;
                    r2a_sleep_ms(500);
                }
                if(run<2147483647) ++run;
                continue;
            }
            if(!pilot_started || pilot_cleanup_verified) close(gate);
            else ALPHA_LOG(TG_ERROR,"HANDOFF cleanup not qualified; gate held until reboot");
            return NULL;
        }
        close(gate);
        ALPHA_LOG(TG_INFO,"RUN %d PASS: cleanup verified; backup freed; HANDOFF gate released",run);
        if(__atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE) ||
           __atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE)) return NULL;
        if(pilot_eof_yield) pilot_eof_pending=1;
        if(pilot_analog_yield) {
            if(!handoff_wait_home()) return NULL;
            ALPHA_LOG(TG_INFO,"HANDOFF digital return stable; attempting automatic resume");
        } else if(pilot_gallery_yield) {
            if(!gallery_wait_home()) return NULL;
            ALPHA_LOG(TG_INFO,"GALLERY returned; attempting automatic resume");
        } else if(pilot_eof_yield) {
            ALPHA_LOG(TG_INFO,"EOF release complete; attempting playback restart");
        } else return NULL;
        if(run<2147483647) ++run;
    }
    return NULL;
}
static void *alpha_worker_entry(void *arg) {
    void *result=alpha_worker(arg);
    ALPHA_LOG(TG_INFO,"WORKER EXIT stop=%u cancel=%u cleanup=%d",__atomic_load_n(&pilot_user_stop,__ATOMIC_ACQUIRE),__atomic_load_n(&alpha_cancel,__ATOMIC_ACQUIRE),pilot_cleanup_verified);
    return result;
}
static void native_start(void *ctx) {
    (void)ctx;
    unsigned int expected=0;
    if(!__atomic_compare_exchange_n(&alpha_used,&expected,1U,0,__ATOMIC_ACQ_REL,__ATOMIC_ACQUIRE)) { ALPHA_LOG(TG_WARN,"already running or stopped for this boot");return; }
    ++pilot_run;
    pilot_success=0; pilot_stage=0; pilot_started=0; pilot_window_ok=0;
    pilot_cycles=0; pilot_loops=0; pilot_seeking=0; pilot_inplace_disabled=0; pilot_eof_yield=0; pilot_eof_pending=0; pilot_preempted=0;
    __atomic_store_n(&pilot_replace_pending,0U,__ATOMIC_RELEASE);
    __atomic_store_n(&alpha_state,0U,__ATOMIC_RELEASE);
    __atomic_store_n(&alpha_cancel,0U,__ATOMIC_RELEASE);
    __atomic_store_n(&pilot_user_stop,0U,__ATOMIC_RELEASE);
    __atomic_store_n(&pilot_done,0U,__ATOMIC_RELEASE);
    __atomic_store_n(&pilot_ack,0U,__ATOMIC_RELEASE);
    ALPHA_LOG(TG_INFO,"RUN %d START",pilot_run);
    pthread_t th;
    if(pthread_create(&th,NULL,alpha_worker_entry,NULL)!=0) { ALPHA_LOG(TG_ERROR,"worker creation failed");return; }
    pthread_detach(th);
    ALPHA_LOG(TG_INFO,"BOOT armed; uses TinkerGlass UI lifecycle and existing DJI player when idle");
}
static void native_stop(void *ctx) { (void)ctx; if(__atomic_load_n(&alpha_used,__ATOMIC_ACQUIRE)) { __atomic_store_n(&pilot_user_stop,1U,__ATOMIC_RELEASE); ALPHA_LOG(TG_INFO,"MANUAL STOP requested"); } }
static const tg_menu_item NATIVE_STOP_MENU_ITEM={.id="background.wallpaper.stop",.label="Stop video wallpaper",.subtitle="Restore static background",.on_select=native_stop,.priority=894};
static int native_init(void) { native_start(NULL); return 0; }

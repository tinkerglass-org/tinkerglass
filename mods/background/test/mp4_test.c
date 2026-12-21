#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "../mp4.h"

static void put32(unsigned char *p, uint32_t v)
{
    p[0]=(unsigned char)(v>>24); p[1]=(unsigned char)(v>>16);
    p[2]=(unsigned char)(v>>8); p[3]=(unsigned char)v;
}
static void put64(unsigned char *p, uint64_t v)
{
    put32(p,(uint32_t)(v>>32)); put32(p+4,(uint32_t)v);
}
static size_t make_file(unsigned char *b, int version, uint32_t timescale, uint64_t duration, int ftyp_ok)
{
    size_t at=0, mvhd_size=version ? 40U : 28U;
    put32(b+at,16); memcpy(b+at+4,"ftyp",4); memcpy(b+at+8,"isom",4); put32(b+at+12,0); at+=16;
    put32(b+at,12); memcpy(b+at+4,"mdat",4); put32(b+at+8,0x12345678); at+=12;
    put32(b+at,(uint32_t)(8+mvhd_size)); memcpy(b+at+4,"moov",4); at+=8;
    put32(b+at,(uint32_t)mvhd_size); memcpy(b+at+4,"mvhd",4); b[at+8]=(unsigned char)version;
    if (!version) { put32(b+at+20,timescale); put32(b+at+24,(uint32_t)duration); }
    else { put32(b+at+28,timescale); put64(b+at+32,duration); }
    at+=mvhd_size;
    if (!ftyp_ok) memcpy(b+4,"free",4);
    return at;
}
static int run_case(const char *name, int version, uint32_t scale, uint64_t ticks,
                    int ftyp_ok, int expect_ok, uint64_t expected)
{
    unsigned char data[256]={0};
    char path[]="/tmp/tg-mp4-XXXXXX";
    size_t n=make_file(data,version,scale,ticks,ftyp_ok);
    int fd=mkstemp(path), ok=0; uint64_t got=0;
    if(fd<0) { fprintf(stderr,"FAIL %s: mkstemp\n",name); return 1; }
    unlink(path);
    if(write(fd,data,n)!=(ssize_t)n) { close(fd); fprintf(stderr,"FAIL %s: write\n",name); return 1; }
    ok=bg_mp4_duration_ms(fd,n,&got)==0;
    close(fd);
    if(ok!=expect_ok || (ok && got!=expected)) {
        fprintf(stderr,"FAIL %s: ok=%d duration=%llu expected_ok=%d expected=%llu\n",name,ok,
                (unsigned long long)got,expect_ok,(unsigned long long)expected);
        return 1;
    }
    return 0;
}
int main(void)
{
    int fails=0;
    fails+=run_case("v0 60fps source",0,60000,692000,1,1,11533);
    fails+=run_case("v1 one minute",1,1000,60000,1,1,60000);
    fails+=run_case("missing ftyp",0,1000,10000,0,0,0);
    fails+=run_case("zero timescale",0,0,10000,1,0,0);
    fails+=run_case("zero duration",0,1000,0,1,0,0);
    fails+=run_case("duration exceeds int ms",1,1,((uint64_t)INT_MAX+1U)*1000U,1,0,0);
    if(fails) return 1;
    puts("MP4 duration parser: 6 cases PASS");
    return 0;
}

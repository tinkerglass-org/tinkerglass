#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "../wallpaper_media.h"

static void put32(unsigned char *p, uint32_t v)
{
    p[0]=(unsigned char)(v>>24); p[1]=(unsigned char)(v>>16);
    p[2]=(unsigned char)(v>>8); p[3]=(unsigned char)v;
}

static size_t make_file(unsigned char *b, uint32_t timescale, uint32_t duration)
{
    size_t at=0;
    put32(b+at,16); memcpy(b+at+4,"ftyp",4); memcpy(b+at+8,"isom",4); put32(b+at+12,0); at+=16;
    put32(b+at,12); memcpy(b+at+4,"mdat",4); put32(b+at+8,0x12345678); at+=12;
    put32(b+at,36); memcpy(b+at+4,"moov",4); at+=8;
    put32(b+at,28); memcpy(b+at+4,"mvhd",4); b[at+8]=0;
    put32(b+at+20,timescale); put32(b+at+24,duration); at+=28;
    return at;
}

static int write_media(const char *path, int valid, uint32_t duration)
{
    unsigned char data[128]={0};
    size_t n=make_file(data,1000,duration);
    if(!valid) memcpy(data+4,"free",4);
    int fd=open(path,O_WRONLY|O_CREAT|O_TRUNC,0600);
    if(fd<0) return -1;
    int ok=write(fd,data,n)==(ssize_t)n;
    close(fd);
    return ok?0:-1;
}


static int write_large_media(const char *path)
{
    unsigned char ftyp[16]={0}, mdat[8]={0}, moov[36]={0};
    const uint32_t payload_box=32U*1024U*1024U;
    put32(ftyp,16); memcpy(ftyp+4,"ftyp",4); memcpy(ftyp+8,"isom",4);
    put32(mdat,payload_box); memcpy(mdat+4,"mdat",4);
    put32(moov,36); memcpy(moov+4,"moov",4);
    put32(moov+8,28); memcpy(moov+12,"mvhd",4); moov[16]=0;
    put32(moov+28,1000); put32(moov+32,30000);
    int fd=open(path,O_WRONLY|O_CREAT|O_TRUNC,0600);
    if(fd<0) return -1;
    int ok=write(fd,ftyp,sizeof ftyp)==(ssize_t)sizeof ftyp &&
           write(fd,mdat,sizeof mdat)==(ssize_t)sizeof mdat &&
           ftruncate(fd,(off_t)16+payload_box)==0 &&
           lseek(fd,(off_t)16+payload_box,SEEK_SET)>=0 &&
           write(fd,moov,sizeof moov)==(ssize_t)sizeof moov;
    close(fd);
    return ok?0:-1;
}

int main(void)
{
    char dir[]="/tmp/tg-wallpaper-media-XXXXXX";
    char primary[256], legacy[256], selected[256];
    struct stat st;
    uint64_t duration=0;
    int fails=0;
    char *root=mkdtemp(dir);
    if(!root) return 1;
    snprintf(primary,sizeof primary,"%s/wallpaper.mp4",root);
    snprintf(legacy,sizeof legacy,"%s/background.mp4",root);

#define CHECK(c,n) do { if(!(c)) { fprintf(stderr,"FAIL: %s\n",n); fails++; } } while(0)
    CHECK(write_large_media(primary)==0,"write large media fixture");
    CHECK(bg_wallpaper_media_probe(primary,legacy,selected,sizeof selected,&st,&duration)==1 &&
          !strcmp(selected,primary) && duration==30000 && (long long)st.st_size>17444116LL,
          "file larger than the development fixture has no hardcoded size cap");
    unlink(primary);

    CHECK(write_media(primary,1,12000)==0,"write primary");
    CHECK(write_media(legacy,1,7000)==0,"write legacy");
    CHECK(bg_wallpaper_media_probe(primary,legacy,selected,sizeof selected,&st,&duration)==1 &&
          !strcmp(selected,primary) && duration==12000 && st.st_size>0,
          "valid wallpaper.mp4 takes priority and duration is dynamic");
    struct stat original_stat=st;
    char replacement[256];
    snprintf(replacement,sizeof replacement,"%s/wallpaper.new",root);
    CHECK(write_media(replacement,1,15000)==0 && rename(replacement,primary)==0,
          "atomic replacement of wallpaper.mp4");
    CHECK(bg_wallpaper_media_probe(primary,legacy,selected,sizeof selected,&st,&duration)==1 &&
          duration==15000 && !bg_wallpaper_media_same(&original_stat,primary,&st,selected),
          "atomic replacement is detected by file identity and dynamic duration");

    CHECK(write_media(primary,0,12000)==0,"replace primary with malformed media");
    CHECK(bg_wallpaper_media_probe(primary,legacy,selected,sizeof selected,&st,&duration)==1 &&
          !strcmp(selected,legacy) && duration==7000,
          "invalid primary falls back to valid legacy media");

    unlink(primary);
    CHECK(bg_wallpaper_media_probe(primary,legacy,selected,sizeof selected,&st,&duration)==1 &&
          !strcmp(selected,legacy) && duration==7000,
          "missing primary uses legacy media");

    CHECK(write_media(legacy,0,7000)==0,"replace legacy with malformed media");
    CHECK(bg_wallpaper_media_probe(primary,legacy,selected,sizeof selected,&st,&duration)==0,
          "missing and invalid media safely returns no source");

    unlink(primary); unlink(legacy); rmdir(root);
    if(fails) return 1;
    puts("Wallpaper media selection: 6 cases PASS");
    return 0;
}

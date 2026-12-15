/* Float64 energy kernel. Preserve JS arithmetic order; Math.hypot stays in JS
 * to retain the engine's exact quaternion normalization. No FMA/fast math. */
#include <stdint.h>
#define N 128
#define STRIDE 21
__attribute__((import_module("math"),import_name("hypot4"))) double hypot4(double,double,double,double);
static double bodies[N][STRIDE], springs[N][3], out[4];
__attribute__((export_name("body_ptr"))) uintptr_t body_ptr(void){return (uintptr_t)bodies;}
__attribute__((export_name("spring_ptr"))) uintptr_t spring_ptr(void){return (uintptr_t)springs;}
__attribute__((export_name("out_ptr"))) uintptr_t out_ptr(void){return (uintptr_t)out;}
static double nz(double x){return x==0?0:x;}
static int finite(double x){return __builtin_isfinite(x);}
__attribute__((export_name("energy"))) int energy(uint32_t nb,uint32_t ns,double g){
 if(nb>N||ns>N||!finite(g))return 0;
 if(g<0)g=-g;
 double kinetic=0,potential=0,spring=0;
 for(uint32_t i=0;i<nb;i++){
  double *b=bodies[i];for(int j=0;j<STRIDE;j++){if(!finite(b[j]))return 0;b[j]=nz(b[j]);}
  double mass=b[0],vx=b[1],vy=b[2],vz=b[3],wx=b[4],wy=b[5],wz=b[6];
  double ax=b[10],ay=b[11],az=b[12],aw=b[13],bx=b[14],by=b[15],bz=b[16],bw=b[17];
  double ix=b[18],iy=b[19],iz=b[20];
  if(mass<0||ix<0||iy<0||iz<0)return 0;
  double vSq=vx*vx+vy*vy+vz*vz, kt=nz(0.5*mass*vSq);
  double qx=nz(-(aw*bx+ax*bw+ay*bz-az*by));
  double qy=nz(-(aw*by-ax*bz+ay*bw+az*bx));
  double qz=nz(-(aw*bz+ax*by-ay*bx+az*bw));
  double qw=nz(aw*bw-ax*bx-ay*by-az*bz);
  if(!finite(qx)||!finite(qy)||!finite(qz)||!finite(qw)||!finite(kt))return 0;
  double norm=hypot4(qx,qy,qz,qw);if(!(norm>0)||!finite(norm))return 0;
  qx=nz(qx/norm);qy=nz(qy/norm);qz=nz(qz/norm);qw=nz(qw/norm);
  double tx=2*(qy*wz-qz*wy),ty=2*(qz*wx-qx*wz),tz=2*(qx*wy-qy*wx);
  double x=nz(wx+qw*tx+(qy*tz-qz*ty));
  double y=nz(wy+qw*ty+(qz*tx-qx*tz));
  double z=nz(wz+qw*tz+(qx*ty-qy*tx));
  double kr=nz(0.5*(ix*x*x+iy*y*y+iz*z*z));
  double pg=nz(mass*g*b[8]);
  if(!finite(kr)||!finite(pg))return 0;
  kinetic=nz(kinetic+kt+kr);potential=nz(potential+pg);
  if(!finite(kinetic)||!finite(potential))return 0;
 }
 for(uint32_t i=0;i<ns;i++){
  double k=nz(springs[i][0]),rest=nz(springs[i][1]),position=nz(springs[i][2]);
  if(!finite(k)||k<0||!finite(rest)||!finite(position))return 0;
  double dx=nz(position-rest);if(!finite(dx))return 0;
  double e=nz(0.5*k*dx*dx);if(!finite(e))return 0;
  spring=nz(spring+e);if(!finite(spring))return 0;
 }
 double total=nz(kinetic+potential+spring);if(!finite(total))return 0;
 out[0]=kinetic;out[1]=potential;out[2]=spring;out[3]=total;return 1;
}

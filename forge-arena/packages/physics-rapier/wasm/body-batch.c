/* Collect pinned raw body state into a dense Float64 buffer. Rapier still
 * uses its normal Float32 typed-array copy import for each vector. One scoped
 * scratch object is shared across the whole batch; no Rapier memory offsets. */
#include <stdint.h>
#ifdef FORGE_EXTERNREF
typedef __externref_t scratch_ref_t;
#else
typedef uint32_t scratch_ref_t;
#endif
#define IMPORT(name) __attribute__((import_module("rapier"), import_name(#name)))
IMPORT(rawrigidbodyset_rbTranslation) void translation(uint32_t,double,scratch_ref_t);
IMPORT(rawrigidbodyset_rbRotation) void rotation(uint32_t,double,scratch_ref_t);
IMPORT(rawrigidbodyset_rbLinvel) void linvel(uint32_t,double,scratch_ref_t);
IMPORT(rawrigidbodyset_rbAngvel) void angvel(uint32_t,double,scratch_ref_t);
IMPORT(rawrigidbodyset_rbWorldCom) void worldcom(uint32_t,double,scratch_ref_t);
IMPORT(rawrigidbodyset_rbLocalCom) void localcom(uint32_t,double,scratch_ref_t);
IMPORT(rawrigidbodyset_rbMass) float mass(uint32_t,double);
IMPORT(rawrigidbodyset_rbPrincipalInertia) void inertia(uint32_t,double,scratch_ref_t);
IMPORT(rawrigidbodyset_rbPrincipalInertiaLocalFrame) void frame(uint32_t,double,scratch_ref_t);
IMPORT(rawrigidbodyset_rbIsSleeping) uint32_t sleeping(uint32_t,double);
#define CAP 128u
static double handles[CAP];
static double output[CAP][28];
static float scratch[16];
__attribute__((export_name("input_ptr"))) uintptr_t input_ptr(void){return (uintptr_t)handles;}
__attribute__((export_name("output_ptr"))) uintptr_t output_ptr(void){return (uintptr_t)output;}
__attribute__((export_name("scratch_ptr"))) uintptr_t scratch_ptr(void){return (uintptr_t)scratch;}
__attribute__((export_name("capacity"))) uint32_t capacity(void){return CAP;}
#define READ(fn,offset,n) fn(set,h,slot);for(uint32_t j=0;j<n;j++)o[offset+j]=scratch[j]
__attribute__((export_name("read_bodies"))) int read_bodies(uint32_t set,uint32_t count,scratch_ref_t slot,int read_static){
 if(!set||count>CAP)return 0;
 for(uint32_t i=0;i<count;i++){
  double h=handles[i],*o=output[i];
  READ(translation,0,3);READ(rotation,3,4);READ(linvel,7,3);READ(angvel,10,3);READ(worldcom,13,3);
  o[16]=sleeping(set,h)!=0;
  if(read_static){READ(localcom,17,3);o[20]=mass(set,h);READ(inertia,21,3);READ(frame,24,4);}
 }return 1;
}

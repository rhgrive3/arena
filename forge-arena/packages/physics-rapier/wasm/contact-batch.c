/* Pinned Rapier 0.21.0 exported ABI. No reads of private Rapier memory.
 * The host supplies a wasm-bindgen borrowed Float32Array view of our scratch.
 * Candidate callbacks invoke an exported WASM function directly. Deduplication,
 * pair query, manifold statistics and normal collection all happen in WASM.
 */
#include <stdint.h>
#ifdef FORGE_EXTERNREF
typedef __externref_t scratch_ref_t;
#else
typedef uint32_t scratch_ref_t;
#endif
#define IMPORT(name) __attribute__((import_module("rapier"), import_name(#name)))
IMPORT(rawnarrowphase_contact_pair) uint32_t pair(uint32_t,double,double);
IMPORT(rawcontactpair_collider1) double collider1(uint32_t);
IMPORT(rawcontactpair_numContactManifolds) uint32_t manifolds(uint32_t);
IMPORT(rawcontactpair_contactManifold) uint32_t manifold(uint32_t,uint32_t);
IMPORT(__wbg_rawcontactpair_free) void free_pair(uint32_t,uint32_t);
IMPORT(__wbg_rawcontactmanifold_free) void free_manifold(uint32_t,uint32_t);
IMPORT(rawcontactmanifold_num_solver_contacts) uint32_t num_solver(uint32_t);
IMPORT(rawcontactmanifold_num_contacts) uint32_t num_contacts(uint32_t);
IMPORT(rawcontactmanifold_friction) float friction(uint32_t);
IMPORT(rawcontactmanifold_restitution) float restitution(uint32_t);
IMPORT(rawcontactmanifold_solver_contact_dist) float solver_dist(uint32_t,uint32_t);
IMPORT(rawcontactmanifold_contact_dist) float contact_dist(uint32_t,uint32_t);
IMPORT(rawcontactmanifold_contact_impulse) float impulse(uint32_t,uint32_t);
IMPORT(rawcontactmanifold_normal) void normal(uint32_t,scratch_ref_t);
#define LIMIT 512u
#define CHUNK 512u
#define SLOTS 1024u
static double colliders[LIMIT][2];
static uint16_t hash_slots[SLOTS];
static uint8_t seen[LIMIT][LIMIT/8];
static uint32_t candidates[LIMIT*(LIMIT+1)/2];
static uint32_t size,current,count,external_only;
static double output[CHUNK][10];
static float scratch[16];
static uint32_t hash(double d){union{double f;uint64_t u;}v={.f=d==0?0:d};uint64_t x=v.u;x^=x>>33;x*=UINT64_C(0xff51afd7ed558ccd);x^=x>>33;return (uint32_t)x&(SLOTS-1);}
__attribute__((export_name("input_ptr"))) uintptr_t input_ptr(void){return (uintptr_t)colliders;}
__attribute__((export_name("output_ptr"))) uintptr_t output_ptr(void){return (uintptr_t)output;}
__attribute__((export_name("scratch_ptr"))) uintptr_t scratch_ptr(void){return (uintptr_t)scratch;}
__attribute__((export_name("capacity"))) uint32_t capacity(void){return LIMIT;}
__attribute__((export_name("prepare"))) int prepare(uint32_t n,uint32_t external){
 if(n>LIMIT)return 0;size=n;count=0;current=0;external_only=external;
 for(uint32_t i=0;i<SLOTS;i++)hash_slots[i]=0;
 for(uint32_t i=0;i<n;i++){
  for(uint32_t j=0;j<(n+7)/8;j++)seen[i][j]=0;
  uint32_t h=hash(colliders[i][0]);while(hash_slots[h]){if(colliders[hash_slots[h]-1][0]==colliders[i][0])return 0;h=(h+1)&(SLOTS-1);}hash_slots[h]=(uint16_t)(i+1);
 }return 1;
}
__attribute__((export_name("begin"))) void begin(uint32_t i){current=i;}
__attribute__((export_name("collect"))) void collect(double handle){
 if(current>=size)return;uint32_t h=hash(handle);while(hash_slots[h]&&colliders[hash_slots[h]-1][0]!=handle)h=(h+1)&(SLOTS-1);
 if(!hash_slots[h])return;uint32_t j=hash_slots[h]-1;
 if(external_only){uint32_t a=(uint32_t)colliders[current][1]&6u,b=(uint32_t)colliders[j][1]&6u;if(!((a==2u&&b==4u)||(a==4u&&b==2u)))return;}
 uint32_t a=current<j?current:j,b=current<j?j:current;
 uint8_t bit=(uint8_t)(1u<<(b&7));if(seen[a][b>>3]&bit)return;seen[a][b>>3]|=bit;
 if(count<sizeof(candidates)/sizeof(candidates[0]))candidates[count++]=(current<<16)|j;
}
__attribute__((export_name("candidate_count"))) uint32_t candidate_count(void){return count;}
__attribute__((export_name("summarize"))) uint32_t summarize(uint32_t narrow,uint32_t off,uint32_t n,scratch_ref_t scratch_idx,double tolerance){
 if(!narrow||off>count||n>CHUNK||n>count-off)return UINT32_MAX;
 uint32_t written=0;
 for(uint32_t i=off;i<off+n;i++){
  uint32_t a=candidates[i]>>16,b=candidates[i]&65535u;
  double h1=colliders[a][0],h2=colliders[b][0];
  double solver=0,fr=0,re=0,pen=0,total=0,nx=0,ny=0,nz=0;int has_normal=0;
  uint32_t p=pair(narrow,h1,h2);
  if(p){
   double sign=collider1(p)!=h1?-1:1;
   uint32_t nm=manifolds(p);
   for(uint32_t j=0;j<nm;j++){
    uint32_t m=manifold(p,j);if(!m)continue;
    uint32_t ns=num_solver(m),nc=num_contacts(m);int valid=0;
    if(ns>0){solver+=ns;fr=friction(m);re=restitution(m);valid=1;
     for(uint32_t k=0;k<ns;k++){double d=solver_dist(m,k);if(d<0&&-d>pen)pen=-d;}
     for(uint32_t k=0;k<nc;k++)total+=impulse(m,k);
    }else if(nc>0&&(((uint32_t)colliders[a][1]&1u)||((uint32_t)colliders[b][1]&1u))){
     double vc=0,mi=0;
     for(uint32_t k=0;k<nc;k++){double d=contact_dist(m,k),im=impulse(m,k);if(d<=tolerance||im>0){vc++;if(d<0&&-d>pen)pen=-d;}mi+=im;}
     if(vc>0){solver+=vc;total+=mi;fr=friction(m);re=restitution(m);valid=1;}
    }
    if(valid&&!has_normal){normal(m,scratch_idx);nx=scratch[0]*sign;ny=scratch[1]*sign;nz=scratch[2]*sign;has_normal=1;}
    free_manifold(m,0);
   }free_pair(p,0);
  }
  if(solver<=0)continue;double *o=output[written++];o[0]=a;o[1]=b;o[2]=solver;o[3]=fr;o[4]=re;o[5]=pen;o[6]=total;o[7]=nx;o[8]=ny;o[9]=nz;
 }
 return written;
}

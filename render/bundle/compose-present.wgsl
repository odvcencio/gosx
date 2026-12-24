@group(0) @binding(0) var _sceneColorTex:texture_2d<f32>;
@group(0) @binding(1) var _sceneColorSamp:sampler;
struct UserUniforms {
bloomParams:vec4f,
presentParams:vec4f,
displayParams:vec4f,
};
@group(0) @binding(4) var<uniform> u:UserUniforms;
@group(0) @binding(5) var bloom:texture_2d<f32>;
@group(0) @binding(6) var bloomSampler:sampler;
struct PostOutput {
@builtin(position) pos:vec4f,
@location(0) v_uv  :vec2f,
};
const _postPositions=array<vec2f,3>(
vec2f(-1.0,-1.0),
vec2f( 3.0,-1.0),
vec2f(-1.0, 3.0),
);
const _postUVs=array<vec2f,3>(
vec2f(0.0,1.0),
vec2f(2.0,1.0),
vec2f(0.0,-1.0),
);
@vertex fn vertexMain(@builtin(vertex_index) vi:u32)->PostOutput {
var _a:PostOutput;
_a.pos =vec4f(_postPositions[vi],0.0,1.0);
_a.v_uv=_postUVs[vi];
return _a;
}
struct PostInput {
@location(0) v_uv:vec2f,
};
@fragment fn fragmentMain(in:PostInput)->@location(0) vec4f {
let _w=textureSample(_sceneColorTex,_sceneColorSamp,in.v_uv);
let _al=select(vec3f(0.0,0.0,0.0),textureSample(bloom,bloomSampler,in.v_uv).rgb,(u.bloomParams.y!=0.0));
let _x=((_w.rgb+(_al*u.bloomParams.y))*u.presentParams.y);
let _a=select(_x,max(_x,vec3f(0.0,0.0,0.0)),(u.displayParams.y>0.0));
let _g=i32(u.presentParams.x);
let _e=select(1.0,min(u.presentParams.w,16.0),(u.presentParams.w>1.0));
let _y=(_e>1.0);
var _b:vec3f=_a;
if ((_g==0i)){
_b=_a;
}else{
if ((_g==2i)){
_b=(_a/(_a+1.0));
}else{
if ((_g==3i)){
let _m=max(vec3f(0.0,0.0,0.0),(_a - 0.004));
let _am=((_m*((6.2*_m)+0.5))/((_m*((6.2*_m)+1.7))+0.06));
_b=_am;
}else{
if ((_g==5i)){
let _n=max(u.presentParams.z,0.01);
let _an=vec3f(select(0.0,_a.r,(_a.r==_a.r)),select(0.0,_a.g,(_a.g==_a.g)),select(0.0,_a.b,(_a.b==_a.b)));
let _i=clamp(_an,vec3f(0.0,0.0,0.0),vec3f(1024.0,1024.0,1024.0));
let _z=(0.312/_n);
let _p=(0.22+_z);
let _aa=fma(_n,_z,0.22);
let _ab=(vec3f(1.0,1.0,1.0) - smoothstep(vec3f(0.0,0.0,0.0),vec3f(0.22,0.22,0.22),_i));
let _ac=vec3f(_p,_p,_p);
let _ad=step(_ac,_i);
let _ao=((vec3f(1.0,1.0,1.0) - _ab) - _ad);
let _ap=(0.22*pow((_i*4.545454545454546),vec3f(1.33,1.33,1.33)));
let _aq=(vec3f(1.0,1.0,1.0) - ((1.0 - _aa)*exp((((-_n)/(1.0 - _aa))*(_i - _ac)))));
let _ar=fma(_aq,_ad,fma(_ap,_ab,((vec3f(0.22,0.22,0.22)+(_n*(_i - vec3f(0.22,0.22,0.22))))*_ao)));
_b=_ar;
}else{
if ((_g==6i)){
let _q=max(_a,vec3f(0.0,0.0,0.0));
let _as=vec3f(dot(vec3f(0.8425,0.0784,0.0792),_q),dot(vec3f(0.0423,0.8785,0.0792),_q),dot(vec3f(0.0424,0.0784,0.8791),_q));
let _h=clamp(((log2(max(_as,vec3f(0.0001,0.0001,0.0001)))+12.47393)*0.06060606060606061),vec3f(0.0,0.0,0.0),vec3f(1.0,1.0,1.0));
let _r=((((((((((((15.5*_h) - 40.14)*_h)+31.96)*_h) - 6.868)*_h)+0.4298)*_h)*_h)+(0.1191*_h)) - 0.0023);
let _at=vec3f(dot(vec3f(1.1969,-0.098,-0.099),_r),dot(vec3f(-0.0529,1.1519,-0.099),_r),dot(vec3f(-0.053,-0.098,1.1511),_r));
let _au=pow(max(_at,vec3f(0.0,0.0,0.0)),vec3f(2.2,2.2,2.2));
_b=_au;
}else{
if ((_g==7i)){
let _o=min(_a.r,min(_a.g,_a.b));
let _j=(_a - select(0.04,fma((-(6.25*_o)),_o,_o),(_o<0.08)));
let _ae=max(_j.r,max(_j.g,_j.b));
let _s=max(_ae,0.76);
let _k=(1.0 - (0.0576/(_s - 0.52)));
let _av=vec3f(_k,_k,_k);
let _aw=mix((_j*(_k/_s)),_av,(1.0 - (1.0/fma(0.15,(_s - _k),1.0))));
let _ax=select(_aw,_j,(_ae<0.76));
_b=_ax;
}else{
let _ay=((_a*((2.51*_a)+0.03))/((_a*((2.43*_a)+0.59))+0.14));
_b=_ay;
}
}
}
}
}
}
if ((_y && (_g!=0i))){
let _af=max((_a - 1.0),vec3f(0.0,0.0,0.0));
_b=(_b+((_af/(_af+1.0))*(_e - 1.0)));
}
let _ag=vec3f(_e,_e,_e);
_b=clamp(_b,vec3f(0.0,0.0,0.0),select(vec3f(1.0,1.0,1.0),_ag,_y));
if ((u.displayParams.w>0.5)){
let _d=_b;
let _ah=vec3f(select(0.0,(dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273),(((dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273)==(dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273)) && (abs((dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273))<1000000000000000000000000000000.0))),select(0.0,(dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665),(((dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665)==(dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665)) && (abs((dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665))<1000000000000000000000000000000.0))),select(0.0,(dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866),(((dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866)==(dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866)) && (abs((dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866))<1000000000000000000000000000000.0))));
let _f=clamp((dot(_ah,vec3f(0.22897456,0.69173852,0.07928691))*1.00000001),0.0,_e);
let _ai=vec3f(_f,_f,_f);
let _c=(_ah - _ai);
let _az=select(select(1.0,((-_f)/_c.r),(_c.r<0.0)),((_e - _f)/_c.r),(_c.r>0.0));
let _ba=select(select(1.0,((-_f)/_c.g),(_c.g<0.0)),((_e - _f)/_c.g),(_c.g>0.0));
let _bb=select(select(1.0,((-_f)/_c.b),(_c.b<0.0)),((_e - _f)/_c.b),(_c.b>0.0));
let _bc=clamp(min(_az,min(_ba,_bb)),0.0,1.0);
let _bd=clamp((_ai+(_c*_bc)),vec3f(0.0,0.0,0.0),_ag);
_b=_bd;
}
var _aj:vec3f=_b;
if (((u.displayParams.x>0.0) && (_g!=3i))){
let _be=_b;
let _l=max(_be,vec3f(0.0,0.0,0.0));
let _t=((1.055*pow(_l,vec3f(0.4166666666666667,0.4166666666666667,0.4166666666666667))) - 0.055);
let _u=(_l*12.92);
let _bf=vec3f(select(_t.r,_u.r,(_l.r<=0.0031308)),select(_t.g,_u.g,(_l.g<=0.0031308)),select(_t.b,_u.b,(_l.b<=0.0031308)));
_aj=_bf;
}
var _ak:f32=0.0;
if ((u.displayParams.x>0.0)){
let px=floor((in.v_uv*vec2f(textureDimensions(_sceneColorTex,0))));
_ak=((fract((52.9829189*fract(dot(px,vec2f(0.06711056,0.00583715))))) - 0.5)*0.00392156862745098);
}
let _bg=select(_w.a,1.0,(u.displayParams.z>0.0));
let _v=_ak;
let _bh=vec3f(_v,_v,_v);
return vec4f((_aj+_bh),_bg);
}
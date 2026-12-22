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
let _z=textureSample(_sceneColorTex,_sceneColorSamp,in.v_uv);
let _ap=select(vec3f(0.0,0.0,0.0),textureSample(bloom,bloomSampler,in.v_uv).rgb,(u.bloomParams.y!=0.0));
let _aa=((_z.rgb+(_ap*u.bloomParams.y))*u.presentParams.y);
let _ab=select(_aa,max(_aa,vec3f(0.0,0.0,0.0)),(u.displayParams.y>0.0));
let _i=max(_ab,vec3f(0.0,0.0,0.0));
let _q=pow(((_i+0.055)*0.9478672985781991),vec3f(2.4,2.4,2.4));
let _r=(_i*0.07739938080495357);
let _aq=vec3f(select(_q.r,_r.r,(_i.r<=0.04045)),select(_q.g,_r.g,(_i.g<=0.04045)),select(_q.b,_r.b,(_i.b<=0.04045)));
let _a=select(_ab,_aq,(u.displayParams.x<0.0));
let _g=i32(u.presentParams.x);
let _e=select(1.0,min(u.presentParams.w,16.0),(u.presentParams.w>1.0));
let _ac=(_e>1.0);
var _b:vec3f=_a;
if ((_g==0i)){
_b=_a;
}else{
if ((_g==2i)){
_b=(_a/(_a+1.0));
}else{
if ((_g==3i)){
let _n=max(vec3f(0.0,0.0,0.0),(_a - 0.004));
let _ar=((_n*((6.2*_n)+0.5))/((_n*((6.2*_n)+1.7))+0.06));
_b=_ar;
}else{
if ((_g==5i)){
let _o=max(u.presentParams.z,0.01);
let _as=vec3f(select(0.0,_a.r,(_a.r==_a.r)),select(0.0,_a.g,(_a.g==_a.g)),select(0.0,_a.b,(_a.b==_a.b)));
let _j=clamp(_as,vec3f(0.0,0.0,0.0),vec3f(1024.0,1024.0,1024.0));
let _ad=(0.312/_o);
let _s=(0.22+_ad);
let _ae=fma(_o,_ad,0.22);
let _af=(vec3f(1.0,1.0,1.0) - smoothstep(vec3f(0.0,0.0,0.0),vec3f(0.22,0.22,0.22),_j));
let _ag=vec3f(_s,_s,_s);
let _ah=step(_ag,_j);
let _at=((vec3f(1.0,1.0,1.0) - _af) - _ah);
let _au=(0.22*pow((_j*4.545454545454546),vec3f(1.33,1.33,1.33)));
let _av=(vec3f(1.0,1.0,1.0) - ((1.0 - _ae)*exp((((-_o)/(1.0 - _ae))*(_j - _ag)))));
let _aw=fma(_av,_ah,fma(_au,_af,((vec3f(0.22,0.22,0.22)+(_o*(_j - vec3f(0.22,0.22,0.22))))*_at)));
_b=_aw;
}else{
if ((_g==6i)){
let _t=max(_a,vec3f(0.0,0.0,0.0));
let _ax=vec3f(dot(vec3f(0.8425,0.0784,0.0792),_t),dot(vec3f(0.0423,0.8785,0.0792),_t),dot(vec3f(0.0424,0.0784,0.8791),_t));
let _h=clamp(((log2(max(_ax,vec3f(0.0001,0.0001,0.0001)))+12.47393)*0.06060606060606061),vec3f(0.0,0.0,0.0),vec3f(1.0,1.0,1.0));
let _u=((((((((((((15.5*_h) - 40.14)*_h)+31.96)*_h) - 6.868)*_h)+0.4298)*_h)*_h)+(0.1191*_h)) - 0.0023);
let _ay=vec3f(dot(vec3f(1.1969,-0.098,-0.099),_u),dot(vec3f(-0.0529,1.1519,-0.099),_u),dot(vec3f(-0.053,-0.098,1.1511),_u));
let _az=pow(max(_ay,vec3f(0.0,0.0,0.0)),vec3f(2.2,2.2,2.2));
_b=_az;
}else{
if ((_g==7i)){
let _p=min(_a.r,min(_a.g,_a.b));
let _k=(_a - select(0.04,fma((-(6.25*_p)),_p,_p),(_p<0.08)));
let _ai=max(_k.r,max(_k.g,_k.b));
let _v=max(_ai,0.76);
let _l=(1.0 - (0.0576/(_v - 0.52)));
let _ba=vec3f(_l,_l,_l);
let _bb=mix((_k*(_l/_v)),_ba,(1.0 - (1.0/fma(0.15,(_v - _l),1.0))));
let _bc=select(_bb,_k,(_ai<0.76));
_b=_bc;
}else{
let _bd=((_a*((2.51*_a)+0.03))/((_a*((2.43*_a)+0.59))+0.14));
_b=_bd;
}
}
}
}
}
}
if ((_ac && (_g!=0i))){
let _aj=max((_a - 1.0),vec3f(0.0,0.0,0.0));
_b=(_b+((_aj/(_aj+1.0))*(_e - 1.0)));
}
let _ak=vec3f(_e,_e,_e);
_b=clamp(_b,vec3f(0.0,0.0,0.0),select(vec3f(1.0,1.0,1.0),_ak,_ac));
if ((u.displayParams.w>0.5)){
let _d=_b;
let _al=vec3f(select(0.0,(dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273),(((dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273)==(dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273)) && (abs((dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273))<1000000000000000000000000000000.0))),select(0.0,(dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665),(((dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665)==(dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665)) && (abs((dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665))<1000000000000000000000000000000.0))),select(0.0,(dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866),(((dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866)==(dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866)) && (abs((dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866))<1000000000000000000000000000000.0))));
let _f=clamp((dot(_al,vec3f(0.22897456,0.69173852,0.07928691))*1.00000001),0.0,_e);
let _am=vec3f(_f,_f,_f);
let _c=(_al - _am);
let _be=select(select(1.0,((-_f)/_c.r),(_c.r<0.0)),((_e - _f)/_c.r),(_c.r>0.0));
let _bf=select(select(1.0,((-_f)/_c.g),(_c.g<0.0)),((_e - _f)/_c.g),(_c.g>0.0));
let _bg=select(select(1.0,((-_f)/_c.b),(_c.b<0.0)),((_e - _f)/_c.b),(_c.b>0.0));
let _bh=clamp(min(_be,min(_bf,_bg)),0.0,1.0);
let _bi=clamp((_am+(_c*_bh)),vec3f(0.0,0.0,0.0),_ak);
_b=_bi;
}
var _an:vec3f=_b;
if (((u.displayParams.x!=0.0) && (_g!=3i))){
let _bj=_b;
let _m=max(_bj,vec3f(0.0,0.0,0.0));
let _w=((1.055*pow(_m,vec3f(0.4166666666666667,0.4166666666666667,0.4166666666666667))) - 0.055);
let _x=(_m*12.92);
let _bk=vec3f(select(_w.r,_x.r,(_m.r<=0.0031308)),select(_w.g,_x.g,(_m.g<=0.0031308)),select(_w.b,_x.b,(_m.b<=0.0031308)));
_an=_bk;
}
var _ao:f32=0.0;
if ((u.displayParams.x!=0.0)){
let px=floor((in.v_uv*vec2f(textureDimensions(_sceneColorTex,0))));
_ao=((fract((52.9829189*fract(dot(px,vec2f(0.06711056,0.00583715))))) - 0.5)*0.00392156862745098);
}
let _bl=select(_z.a,1.0,(u.displayParams.z>0.0));
let _y=_ao;
let _bm=vec3f(_y,_y,_y);
return vec4f((_an+_bm),_bl);
}
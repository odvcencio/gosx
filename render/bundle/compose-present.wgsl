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
let _y=textureSample(_sceneColorTex,_sceneColorSamp,in.v_uv);
let _am=select(vec3f(0.0,0.0,0.0),textureSample(bloom,bloomSampler,in.v_uv).rgb,(u.bloomParams.y!=0.0));
let _z=((_y.rgb+(_am*u.bloomParams.y))*u.presentParams.y);
let _aa=select(_z,max(_z,vec3f(0.0,0.0,0.0)),(u.displayParams.y>0.0));
let _f=i32(u.presentParams.x);
let _e=select(1.0,min(u.presentParams.w,16.0),(u.presentParams.w>1.0));
let _p=(_e>1.0);
let _a=select(_aa,(_aa/_e),(_p && (_f!=0i)));
var _b:vec3f=_a;
if ((_f==0i)){
_b=_a;
}else{
if ((_f==2i)){
_b=(_a/(_a+1.0));
}else{
if ((_f==3i)){
let _m=max(vec3f(0.0,0.0,0.0),(_a - 0.004));
let _an=((_m*((6.2*_m)+0.5))/((_m*((6.2*_m)+1.7))+0.06));
_b=_an;
}else{
if ((_f==5i)){
let _n=max(u.presentParams.z,0.01);
let _ao=vec3f(select(0.0,_a.r,(_a.r==_a.r)),select(0.0,_a.g,(_a.g==_a.g)),select(0.0,_a.b,(_a.b==_a.b)));
let _i=clamp(_ao,vec3f(0.0,0.0,0.0),vec3f(1024.0,1024.0,1024.0));
let _ab=(0.312/_n);
let _q=(0.22+_ab);
let _ac=fma(_n,_ab,0.22);
let _ad=(vec3f(1.0,1.0,1.0) - smoothstep(vec3f(0.0,0.0,0.0),vec3f(0.22,0.22,0.22),_i));
let _ae=vec3f(_q,_q,_q);
let _af=step(_ae,_i);
let _ap=((vec3f(1.0,1.0,1.0) - _ad) - _af);
let _aq=(0.22*pow((_i*4.545454545454546),vec3f(1.33,1.33,1.33)));
let _ar=(vec3f(1.0,1.0,1.0) - ((1.0 - _ac)*exp((((-_n)/(1.0 - _ac))*(_i - _ae)))));
let _as=fma(_ar,_af,fma(_aq,_ad,((vec3f(0.22,0.22,0.22)+(_n*(_i - vec3f(0.22,0.22,0.22))))*_ap)));
_b=_as;
}else{
if ((_f==6i)){
let _r=max(_a,vec3f(0.0,0.0,0.0));
let _at=vec3f(dot(vec3f(0.8425,0.0784,0.0792),_r),dot(vec3f(0.0423,0.8785,0.0792),_r),dot(vec3f(0.0424,0.0784,0.8791),_r));
let _h=clamp(((log2(max(_at,vec3f(0.0001,0.0001,0.0001)))+12.47393)*0.06060606060606061),vec3f(0.0,0.0,0.0),vec3f(1.0,1.0,1.0));
let _s=((((((((((((15.5*_h) - 40.14)*_h)+31.96)*_h) - 6.868)*_h)+0.4298)*_h)*_h)+(0.1191*_h)) - 0.0023);
let _au=vec3f(dot(vec3f(1.1969,-0.098,-0.099),_s),dot(vec3f(-0.0529,1.1519,-0.099),_s),dot(vec3f(-0.053,-0.098,1.1511),_s));
let _av=pow(max(_au,vec3f(0.0,0.0,0.0)),vec3f(2.2,2.2,2.2));
_b=_av;
}else{
if ((_f==7i)){
let _o=min(_a.r,min(_a.g,_a.b));
let _j=(_a - select(0.04,fma((-(6.25*_o)),_o,_o),(_o<0.08)));
let _ag=max(_j.r,max(_j.g,_j.b));
let _t=max(_ag,0.76);
let _k=(1.0 - (0.0576/(_t - 0.52)));
let _aw=vec3f(_k,_k,_k);
let _ax=mix((_j*(_k/_t)),_aw,(1.0 - (1.0/fma(0.15,(_t - _k),1.0))));
let _ay=select(_ax,_j,(_ag<0.76));
_b=_ay;
}else{
let _az=((_a*((2.51*_a)+0.03))/((_a*((2.43*_a)+0.59))+0.14));
_b=_az;
}
}
}
}
}
}
if ((_p && (_f!=0i))){
_b=(_b*_e);
}
let _ah=vec3f(_e,_e,_e);
_b=clamp(_b,vec3f(0.0,0.0,0.0),select(vec3f(1.0,1.0,1.0),_ah,_p));
if ((u.displayParams.w>0.5)){
let _d=_b;
let _ai=vec3f(select(0.0,(dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273),(((dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273)==(dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273)) && (abs((dot(_d,vec3f(0.82259287,0.17753395,0.0))*0.999873196081273))<1000000000000000000000000000000.0))),select(0.0,(dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665),(((dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665)==(dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665)) && (abs((dot(_d,vec3f(0.03319951,0.9667835,0.0))*1.000016990288665))<1000000000000000000000000000000.0))),select(0.0,(dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866),(((dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866)==(dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866)) && (abs((dot(_d,vec3f(0.01708535,0.07239572,0.91030148))*1.0002174972947866))<1000000000000000000000000000000.0))));
let _g=clamp((dot(_ai,vec3f(0.22897456,0.69173852,0.07928691))*1.00000001),0.0,_e);
let _aj=vec3f(_g,_g,_g);
let _c=(_ai - _aj);
let _ba=select(select(1.0,((-_g)/_c.r),(_c.r<0.0)),((_e - _g)/_c.r),(_c.r>0.0));
let _bb=select(select(1.0,((-_g)/_c.g),(_c.g<0.0)),((_e - _g)/_c.g),(_c.g>0.0));
let _bc=select(select(1.0,((-_g)/_c.b),(_c.b<0.0)),((_e - _g)/_c.b),(_c.b>0.0));
let _bd=clamp(min(_ba,min(_bb,_bc)),0.0,1.0);
let _be=clamp((_aj+(_c*_bd)),vec3f(0.0,0.0,0.0),_ah);
_b=_be;
}
var _ak:vec3f=_b;
if (((u.displayParams.x>0.0) && (_f!=3i))){
let _bf=_b;
let _l=max(_bf,vec3f(0.0,0.0,0.0));
let _u=(1.0*0.4166666666666667);
let _bg=vec3f(_u,_u,_u);
let _v=((1.055*pow(_l,_bg)) - 0.055);
let _w=(_l*12.92);
let _bh=vec3f(select(_v.r,_w.r,(_l.r<=0.0031308)),select(_v.g,_w.g,(_l.g<=0.0031308)),select(_v.b,_w.b,(_l.b<=0.0031308)));
_ak=_bh;
}
var _al:f32=0.0;
if ((u.displayParams.x>0.0)){
let px=floor((in.v_uv*vec2f(textureDimensions(_sceneColorTex,0))));
_al=((fract((52.9829189*fract(dot(px,vec2f(0.06711056,0.00583715))))) - 0.5)*0.00392156862745098);
}
let _bi=select(_y.a,1.0,(u.displayParams.z>0.0));
let _x=_al;
let _bj=vec3f(_x,_x,_x);
return vec4f((_ak+_bj),_bi);
}
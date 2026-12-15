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
let _ae=textureSample(_sceneColorTex,_sceneColorSamp,in.v_uv);
let _m=0.0;
let _c=vec3f(_m,_m,_m);
let _ao=select(_c,textureSample(bloom,bloomSampler,in.v_uv).rgb,(u.bloomParams.y!=0.0));
let _af=((_ae.rgb+(_ao*u.bloomParams.y))*u.presentParams.y);
let _a=select(_af,max(_af,_c),(u.displayParams.y>0.0));
let _d=i32(u.presentParams.x);
let _ap=vec3f(0.0,0.0,0.0);
let _aq=vec3f(1.0,1.0,1.0);
var _b:vec3f=_a;
let _ar=0i;
if ((_d==_ar)){
_b=_a;
}else{
let _as=2i;
if ((_d==_as)){
_b=(_a/(_a+1.0));
}else{
let _at=3i;
if ((_d==_at)){
let _j=max(_c,(_a - 0.004));
let _au=((_j*((6.2*_j)+0.5))/((_j*((6.2*_j)+1.7))+0.06));
_b=_au;
}else{
let _av=5i;
if ((_d==_av)){
let _k=max(u.presentParams.z,0.01);
let _aw=vec3f(select(0.0,_a.r,(_a.r==_a.r)),select(0.0,_a.g,(_a.g==_a.g)),select(0.0,_a.b,(_a.b==_a.b)));
let _n=1024.0;
let _ax=vec3f(_n,_n,_n);
let _f=clamp(_aw,_c,_ax);
let _ag=(0.312/_k);
let _o=(0.22+_ag);
let _ah=(0.22+(_k*_ag));
let _p=1.0;
let _q=vec3f(_p,_p,_p);
let _r=0.22;
let _s=vec3f(_r,_r,_r);
let _ai=(_q - smoothstep(_c,_s,_f));
let _aj=vec3f(_o,_o,_o);
let _ak=step(_aj,_f);
let _ay=((_q - _ai) - _ak);
let _t=1.33;
let _az=vec3f(_t,_t,_t);
let _ba=(0.22*pow((_f/0.22),_az));
let _bb=(_q - ((1.0 - _ah)*exp((((-_k)/(1.0 - _ah))*(_f - _aj)))));
let _bc=(((_ba*_ai)+((_s+(_k*(_f - _s)))*_ay))+(_bb*_ak));
_b=_bc;
}else{
let _bd=6i;
if ((_d==_bd)){
let _u=max(_a,_c);
let _be=vec3f(dot(vec3f(0.8425,0.0784,0.0792),_u),dot(vec3f(0.0423,0.8785,0.0792),_u),dot(vec3f(0.0424,0.0784,0.8791),_u));
let _v=0.0001;
let _bf=vec3f(_v,_v,_v);
let _w=1.0;
let _bg=vec3f(_w,_w,_w);
let _e=clamp(((log2(max(_be,_bf))+12.47393)/16.5),_c,_bg);
let _x=((((((((((((15.5*_e) - 40.14)*_e)+31.96)*_e) - 6.868)*_e)+0.4298)*_e)*_e)+(0.1191*_e)) - 0.0023);
let _bh=vec3f(dot(vec3f(1.1969,-0.098,-0.099),_x),dot(vec3f(-0.0529,1.1519,-0.099),_x),dot(vec3f(-0.053,-0.098,1.1511),_x));
let _y=2.2;
let _bi=vec3f(_y,_y,_y);
let _bj=pow(max(_bh,_c),_bi);
_b=_bj;
}else{
let _bk=7i;
if ((_d==_bk)){
let _l=min(_a.r,min(_a.g,_a.b));
let _g=(_a - select(0.04,(_l - ((6.25*_l)*_l)),(_l<0.08)));
let _al=max(_g.r,max(_g.g,_g.b));
let _z=max(_al,0.76);
let _h=(1.0 - (0.0576/(_z - 0.52)));
let _bl=vec3f(_h,_h,_h);
let _bm=mix((_g*(_h/_z)),_bl,(1.0 - (1.0/((0.15*(_z - _h))+1.0))));
let _bn=select(_bm,_g,(_al<0.76));
_b=_bn;
}else{
let _bo=((_a*((2.51*_a)+0.03))/((_a*((2.43*_a)+0.59))+0.14));
_b=_bo;
}
}
}
}
}
}
_b=clamp(_b,_ap,_aq);
var _am:vec3f=_b;
let _bp=3i;
if (((u.displayParams.x>0.0) && (_d!=_bp))){
let _bq=_b;
let _i=max(_bq,_c);
let _aa=0.4166666666666667;
let _br=vec3f(_aa,_aa,_aa);
let _ab=((1.055*pow(_i,_br)) - 0.055);
let _ac=(_i*12.92);
let _bs=vec3f(select(_ab.r,_ac.r,(_i.r<=0.0031308)),select(_ab.g,_ac.g,(_i.g<=0.0031308)),select(_ab.b,_ac.b,(_i.b<=0.0031308)));
_am=_bs;
}
var _an:f32=0.0;
if ((u.displayParams.x>0.0)){
let px=floor((in.v_uv*vec2f(textureDimensions(_sceneColorTex,0))));
_an=((fract((52.9829189*fract(dot(px,vec2f(0.06711056,0.00583715))))) - 0.5)/255.0);
}
let _bt=select(_ae.a,1.0,(u.displayParams.z>0.0));
let _ad=_an;
let _bu=vec3f(_ad,_ad,_ad);
return vec4f((_am+_bu),_bt);
}
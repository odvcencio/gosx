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
let _t=textureSample(_sceneColorTex,_sceneColorSamp,in.v_uv);
let _ad=select(vec3f(0.0,0.0,0.0),textureSample(bloom,bloomSampler,in.v_uv).rgb,(u.bloomParams.y!=0.0));
let _u=((_t.rgb+(_ad*u.bloomParams.y))*u.presentParams.y);
let _a=select(_u,max(_u,vec3f(0.0,0.0,0.0)),(u.displayParams.y>0.0));
let _c=i32(u.presentParams.x);
var _b:vec3f=_a;
if ((_c==0i)){
_b=_a;
}else{
if ((_c==2i)){
_b=(_a/(_a+1.0));
}else{
if ((_c==3i)){
let _i=max(vec3f(0.0,0.0,0.0),(_a - 0.004));
let _ae=((_i*((6.2*_i)+0.5))/((_i*((6.2*_i)+1.7))+0.06));
_b=_ae;
}else{
if ((_c==5i)){
let _j=max(u.presentParams.z,0.01);
let _af=vec3f(select(0.0,_a.r,(_a.r==_a.r)),select(0.0,_a.g,(_a.g==_a.g)),select(0.0,_a.b,(_a.b==_a.b)));
let _e=clamp(_af,vec3f(0.0,0.0,0.0),vec3f(1024.0,1024.0,1024.0));
let _v=(0.312/_j);
let _l=(0.22+_v);
let _w=fma(_j,_v,0.22);
let _x=(vec3f(1.0,1.0,1.0) - smoothstep(vec3f(0.0,0.0,0.0),vec3f(0.22,0.22,0.22),_e));
let _y=vec3f(_l,_l,_l);
let _z=step(_y,_e);
let _ag=((vec3f(1.0,1.0,1.0) - _x) - _z);
let _ah=(0.22*pow((_e*4.545454545454546),vec3f(1.33,1.33,1.33)));
let _ai=(vec3f(1.0,1.0,1.0) - ((1.0 - _w)*exp((((-_j)/(1.0 - _w))*(_e - _y)))));
let _aj=fma(_ai,_z,fma(_ah,_x,((vec3f(0.22,0.22,0.22)+(_j*(_e - vec3f(0.22,0.22,0.22))))*_ag)));
_b=_aj;
}else{
if ((_c==6i)){
let _m=max(_a,vec3f(0.0,0.0,0.0));
let _ak=vec3f(dot(vec3f(0.8425,0.0784,0.0792),_m),dot(vec3f(0.0423,0.8785,0.0792),_m),dot(vec3f(0.0424,0.0784,0.8791),_m));
let _d=clamp(((log2(max(_ak,vec3f(0.0001,0.0001,0.0001)))+12.47393)*0.06060606060606061),vec3f(0.0,0.0,0.0),vec3f(1.0,1.0,1.0));
let _n=((((((((((((15.5*_d) - 40.14)*_d)+31.96)*_d) - 6.868)*_d)+0.4298)*_d)*_d)+(0.1191*_d)) - 0.0023);
let _al=vec3f(dot(vec3f(1.1969,-0.098,-0.099),_n),dot(vec3f(-0.0529,1.1519,-0.099),_n),dot(vec3f(-0.053,-0.098,1.1511),_n));
let _am=pow(max(_al,vec3f(0.0,0.0,0.0)),vec3f(2.2,2.2,2.2));
_b=_am;
}else{
if ((_c==7i)){
let _k=min(_a.r,min(_a.g,_a.b));
let _f=(_a - select(0.04,fma((-(6.25*_k)),_k,_k),(_k<0.08)));
let _aa=max(_f.r,max(_f.g,_f.b));
let _o=max(_aa,0.76);
let _g=(1.0 - (0.0576/(_o - 0.52)));
let _an=vec3f(_g,_g,_g);
let _ao=mix((_f*(_g/_o)),_an,(1.0 - (1.0/fma(0.15,(_o - _g),1.0))));
let _ap=select(_ao,_f,(_aa<0.76));
_b=_ap;
}else{
let _aq=((_a*((2.51*_a)+0.03))/((_a*((2.43*_a)+0.59))+0.14));
_b=_aq;
}
}
}
}
}
}
_b=clamp(_b,vec3f(0.0,0.0,0.0),vec3f(1.0,1.0,1.0));
var _ab:vec3f=_b;
if (((u.displayParams.x>0.0) && (_c!=3i))){
let _ar=_b;
let _h=max(_ar,vec3f(0.0,0.0,0.0));
let _p=(1.0*0.4166666666666667);
let _as=vec3f(_p,_p,_p);
let _q=((1.055*pow(_h,_as)) - 0.055);
let _r=(_h*12.92);
let _at=vec3f(select(_q.r,_r.r,(_h.r<=0.0031308)),select(_q.g,_r.g,(_h.g<=0.0031308)),select(_q.b,_r.b,(_h.b<=0.0031308)));
_ab=_at;
}
var _ac:f32=0.0;
if ((u.displayParams.x>0.0)){
let px=floor((in.v_uv*vec2f(textureDimensions(_sceneColorTex,0))));
_ac=((fract((52.9829189*fract(dot(px,vec2f(0.06711056,0.00583715))))) - 0.5)*0.00392156862745098);
}
let _au=select(_t.a,1.0,(u.displayParams.z>0.0));
let _s=_ac;
let _av=vec3f(_s,_s,_s);
return vec4f((_ab+_av),_au);
}
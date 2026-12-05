(()=>{const b=window;if(b.__gosx_scene3d_depthfx_api)return;function $(r,n,a){for(let u=0;u<4;u++){const d=a[u*4],l=a[u*4+1],L=a[u*4+2],w=a[u*4+3];for(let R=0;R<4;R++)r[u*4+R]=n[R]*d+n[4+R]*l+n[8+R]*L+n[12+R]*w}return r}function K(r,n){const a=n[0],u=n[1],d=n[2],l=n[3],L=n[4],w=n[5],R=n[6],V=n[7],v=n[8],_=n[9],f=n[10],E=n[11],y=n[12],I=n[13],B=n[14],M=n[15],G=a*w-u*L,C=a*R-d*L,H=a*V-l*L,i=u*R-d*w,c=u*V-l*w,P=d*V-l*R,s=v*I-_*y,o=v*B-f*y,m=v*M-E*y,X=_*B-f*I,W=_*M-E*I,Z=f*M-E*B;let O=G*Z-C*W+H*X+i*m-c*o+P*s;return!O||!isFinite(O)?!1:(O=1/O,r[0]=(w*Z-R*W+V*X)*O,r[1]=(d*W-u*Z-l*X)*O,r[2]=(I*P-B*c+M*i)*O,r[3]=(f*c-_*P-E*i)*O,r[4]=(R*m-L*Z-V*o)*O,r[5]=(a*Z-d*m+l*o)*O,r[6]=(B*H-y*P-M*C)*O,r[7]=(v*P-f*H+E*C)*O,r[8]=(L*W-w*m+V*s)*O,r[9]=(u*m-a*W-l*s)*O,r[10]=(y*c-I*H+M*G)*O,r[11]=(_*H-v*c-E*G)*O,r[12]=(w*o-L*X-R*s)*O,r[13]=(a*X-u*o+d*s)*O,r[14]=(I*C-y*i-B*G)*O,r[15]=(v*i-_*C+f*G)*O,!0)}function te(r,n,a){const u=(d,l)=>n[l*4+d];for(let d=0;d<6;d++){const l=d>>1,L=d&1?-1:1;let w,R,V,v;l===2&&a&&L===1?(w=u(2,0),R=u(2,1),V=u(2,2),v=u(2,3)):(w=u(3,0)+L*u(l,0),R=u(3,1)+L*u(l,1),V=u(3,2)+L*u(l,2),v=u(3,3)+L*u(l,3));const _=Math.hypot(w,R,V)||1;r[d*4]=w/_,r[d*4+1]=R/_,r[d*4+2]=V/_,r[d*4+3]=v/_}return r}function J(r,n,a,u,d){for(let l=0;l<6;l++)if(r[l*4]*n+r[l*4+1]*a+r[l*4+2]*u+r[l*4+3]<-d)return!1;return!0}function D(r){return r<=.04045?r/12.92:Math.pow((r+.055)/1.055,2.4)}function q(r,n,a,u){let d=u,l=u,L=u;if(typeof r=="string"){const w=r.trim().replace(/^#/,"");if(/^[0-9a-f]{3}$/i.test(w))d=parseInt(w[0]+w[0],16)/255,l=parseInt(w[1]+w[1],16)/255,L=parseInt(w[2]+w[2],16)/255;else if(/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(w))d=parseInt(w.slice(0,2),16)/255,l=parseInt(w.slice(2,4),16)/255,L=parseInt(w.slice(4,6),16)/255;else return Q(n,a,u,u,u);return Q(n,a,D(d),D(l),D(L))}Q(n,a,d,l,L)}function Q(r,n,a,u,d){r[n]=a,r[n+1]=u,r[n+2]=d}const e=new Float32Array(3);function t(r,n,a,u){n[0]=n[1]=n[2]=0;const d=r&&r.environment||{},l=Number(d.ambientIntensity);if(isFinite(l)&&l>0){q(d.ambientColor,e,0,1);for(let v=0;v<3;v++)n[v]+=e[v]*l}const L=Number(d.skyIntensity),w=Number(d.groundIntensity);if(isFinite(L)&&L>0){q(d.skyColor,e,0,1);for(let v=0;v<3;v++)n[v]+=e[v]*L*.5}if(isFinite(w)&&w>0){q(d.groundColor,e,0,1);for(let v=0;v<3;v++)n[v]+=e[v]*w*.25}let R=!1;const V=r&&r.lights;if(Array.isArray(V))for(let v=0;v<V.length;v++){const _=V[v];if(!_)continue;const f=String(_.kind||"").toLowerCase(),E=isFinite(Number(_.intensity))?Number(_.intensity):1;if(f==="ambient"){q(_.color,e,0,1);for(let y=0;y<3;y++)n[y]+=e[y]*E}else if(f==="hemisphere"){q(_.color,e,0,1);for(let y=0;y<3;y++)n[y]+=e[y]*E*.5}else if(f==="directional"&&!R){let y=Number(_.directionX),I=Number(_.directionY),B=Number(_.directionZ);(!isFinite(y)||!isFinite(I)||!isFinite(B))&&(y=0,I=-1,B=0);const M=Math.hypot(y,I,B)||1;a[0]=y/M,a[1]=I/M,a[2]=B/M,q(_.color,u,0,1);for(let G=0;G<3;G++)u[G]*=E;R=!0}}return R||(a[0]=0,a[1]=-1,a[2]=0,u[0]=u[1]=u[2]=0),R}function N(r){const n=r&&r.meta;if(!n)return"full";const a=n.qualityProfile||{};return String(n.qualityEnabled&&(a.tier||n.qualityTier)||"full")}function A(r){return fetch(r,{mode:"cors",credentials:"same-origin"}).then(n=>{if(!n.ok)throw new Error("decal texture "+n.status+": "+r);return n.blob()}).then(n=>createImageBitmap(n,{premultiplyAlpha:"none",colorSpaceConversion:"none"}))}function x(r,n,a,u){const d=n[a.kind];if(!d)return null;let l=r[u];return(!l||l.kind!==a.kind)&&(l&&l.pass.dispose(),l=r[u]={kind:a.kind,pass:d(r.device||r.gl)}),l.pass}function h(r,n,a,u,d,l,L,w,R,V,v,_){const f=x(r,T.webgpu,n,a);if(!f||!f.apply(n,u,d,l,L,w,R,V,v))return d;const E=window.__gosx_scene3d_render_truth_api;return _&&E&&E.mark(_,a,"ok",1),l}function S(r,n,a,u,d,l,L,w,R){const V=x(r,T.webgl,n,a);return!V||!V.apply(n,u,d,l,L,w,R)?u:d?d.colorTex:null}function z(r){for(const n of Object.keys(r)){if(n==="device"||n==="gl")continue;const a=r[n];a&&a.pass&&a.pass.dispose(),delete r[n]}}const T={version:1,mul:$,invert:K,frustumPlanes:te,sphereVisible:J,parseColor:q,lightSummary:t,qualityTier:N,loadBitmap:A,handles:r=>r==="decals"||r==="motionBlur",webgpuRun:h,webglRun:S,dispose:z,stats:{decals:{frames:0,visible:0},motionBlur:{frames:0,moverFrames:0}},webgpu:{},webgl:{}};b.__gosx_scene3d_depthfx_api=T})(),(()=>{const b=window.__gosx_scene3d_depthfx_api;if(!b)return;const $=20,K=40,te=8192,J=16,D=e=>e<=.04045?e/12.92:Math.pow((e+.055)/1.055,2.4);function q(e){const t=new Float32Array(J),N=(h,S)=>typeof h=="number"&&isFinite(h)?h:S,A=Math.PI/180;t[0]=Math.cos(N(e.angleFadeStart,65)*A),t[1]=Math.cos(N(e.angleFadeEnd,88)*A),t[2]=Math.max(.001,Math.min(.5,N(e.edgeFade,.1))),t[3]=N(e.normalStrength,1),t[4]=Math.max(.02,Math.min(1,N(e.roughness,.8))),t[5]=Math.max(0,N(e.emissiveIntensity,0)),t[6]=e.normalMap?1:0,t[7]=e.roughnessMap?1:0,b.parseColor(e.emissiveColor,t,8,1),t[11]=e.emissiveMap?1:0,b.parseColor(e.color,t,12,1);const x=String(e.blend||"").toLowerCase()==="multiply";return t[15]=x?1:0,{name:String(e.name||""),albedo:e.albedo||"",normal:e.normalMap||"",roughness:e.roughnessMap||"",emissive:e.emissiveMap||"",columns:Math.max(1,Math.floor(N(e.columns,1))),rows:Math.max(1,Math.floor(N(e.rows,1))),multiply:x,uniforms:t}}function Q(){let e=null,t=[],N=new Float32Array(0),A=[],x=120,h=new Float32Array(0),S=new Uint32Array(0),z=new Float32Array(0),T=new Float32Array(0),r=new Int32Array(0),n=new Float32Array(0),a=0,u=0;const d=new Float64Array(16);let l=-1;const L=new Float32Array(16);let w=new Float32Array(0),R=new Int32Array(0),V=new Int32Array(0),v=new Int32Array(0),_=0,f=0;const E=new Float32Array(24),y=(i,c)=>z[i]-z[c]||i-c;function I(i){const c=window.__gosx_scene3d_decal_pools;return c&&c[i]||null}function B(i){e=i,t=(Array.isArray(i.materials)?i.materials:[]).map(q),N=Array.isArray(i.records)?Float32Array.from(i.records):new Float32Array(0),A=Array.isArray(i.pools)?i.pools.filter(c=>typeof c=="string").slice(0,8):[],x=typeof i.maxDistance=="number"&&i.maxDistance>0?i.maxDistance:120,d.fill(-1),u++}function M(){let i=!1;for(let c=0;c<A.length;c++){const P=I(A[c]),s=P?P.count|0:0,o=P&&+P.revision||0;(d[c*2]!==s||d[c*2+1]!==o)&&(d[c*2]=s,d[c*2+1]=o,i=!0)}return i}function G(i){if(h.length>=i*$)return;const c=Math.min(te,Math.max(i,64,h.length/$*2));h=new Float32Array(c*$),S=new Uint32Array(c),z=new Float32Array(c),T=new Float32Array(c*K),r=new Int32Array(c),n=new Float32Array(c*4),w=new Float32Array(c*K),R=new Int32Array(c),V=new Int32Array(c),v=new Int32Array(c)}function C(){let i=N.length/$|0;const c=[];for(let o=0;o<A.length;o++){const m=I(A[o]);c.push(m),m&&m.data&&(i+=Math.min(m.count|0,m.data.length/$|0))}i=Math.min(i,te),G(i);let P=0;h.set(N.subarray(0,Math.min(N.length,i*$)),0),P=Math.min(N.length/$|0,i);for(let o=0;o<c.length&&P<i;o++){const m=c[o];if(!m||!m.data)continue;const X=Math.min(m.count|0,m.data.length/$|0,i-P);X>0&&(h.set(m.data.subarray(0,X*$),P*$),P+=X)}a=P;for(let o=0;o<a;o++)S[o]=o,z[o]=h[o*$+16];S.subarray(0,a).sort(y);let s=0;for(let o=0;o<a;o++){const m=S[o]*$,X=h[m+18]|0,W=t[X];if(!W)continue;const Z=s*K;H(h,m,W,T,Z),r[s]=X;const O=h[m+8],p=h[m+9],g=h[m+10];n[s*4]=h[m],n[s*4+1]=h[m+1],n[s*4+2]=h[m+2],n[s*4+3]=.5*Math.sqrt(O*O+p*p+g*g),s++}a=s,u++}function H(i,c,P,s,o){const m=(Le,Ue)=>{const Ae=i[c+Le];return Number.isFinite(Ae)?Ae:Ue},X=m(0,0),W=m(1,0),Z=m(2,0),O=Math.max(0,Math.min(1,m(3,1))),p=m(4,0),g=m(5,0),j=m(6,0),F=m(7,1),k=Math.max(1e-4,m(8,1)),Y=Math.max(1e-4,m(9,1)),U=Math.max(1e-4,m(10,1)),re=p+p,ee=g+g,ne=j+j,ue=p*re,ae=p*ee,ve=p*ne,se=g*ee,ie=g*ne,pe=j*ne,me=F*re,xe=F*ee,ye=F*ne,le=1-(se+pe),oe=ae+ye,ce=ve-xe,fe=ae-ye,de=1-(ue+pe),be=ie+me,he=ve+xe,Te=ie-me,we=1-(ue+se);s[o]=le*k,s[o+1]=oe*k,s[o+2]=ce*k,s[o+3]=0,s[o+4]=fe*Y,s[o+5]=de*Y,s[o+6]=be*Y,s[o+7]=0,s[o+8]=he*U,s[o+9]=Te*U,s[o+10]=we*U,s[o+11]=0,s[o+12]=X,s[o+13]=W,s[o+14]=Z,s[o+15]=1;const Pe=le*X+oe*W+ce*Z,Fe=fe*X+de*W+be*Z,Se=he*X+Te*W+we*Z;s[o+16]=le/k,s[o+17]=fe/Y,s[o+18]=he/U,s[o+19]=0,s[o+20]=oe/k,s[o+21]=de/Y,s[o+22]=Te/U,s[o+23]=0,s[o+24]=ce/k,s[o+25]=be/Y,s[o+26]=we/U,s[o+27]=0,s[o+28]=-Pe/k,s[o+29]=-Fe/Y,s[o+30]=-Se/U,s[o+31]=1;const ge=Math.max(0,Math.floor(i[c+11])),_e=P.columns,Ee=P.rows,Re=ge%_e,Me=Math.floor(ge/_e)%Ee;s[o+32]=Re/_e,s[o+33]=Me/Ee,s[o+34]=1/_e,s[o+35]=1/Ee,s[o+36]=D(i[c+12]),s[o+37]=D(i[c+13]),s[o+38]=D(i[c+14]),s[o+39]=i[c+15]*O}return{get materials(){return t},get visible(){return f},get instances(){return w},get runs(){return _},get runMaterial(){return R},get runFirst(){return V},get runLength(){return v},get version(){return u},update(i){let c=!1;return e&&i.materials===e.materials&&i.records===e.records&&i.pools===e.pools&&i.maxDistance===e.maxDistance?e=i:(B(i),c=!0),(M()||c)&&(C(),c=!0),c},prepare(i,c,P){let s=l===u;for(let m=0;s&&m<16;m++)L[m]!==i[m]&&(s=!1);if(s)return f;L.set(i),l=u,b.frustumPlanes(E,i,c),f=0,_=0;let o=-1;for(let m=0;m<a;m++){const X=n[m*4],W=n[m*4+1],Z=n[m*4+2],O=n[m*4+3],p=X-P[0],g=W-P[1],j=Z-P[2],F=x+O;if(p*p+g*g+j*j>F*F||!b.sphereVisible(E,X,W,Z,O))continue;w.set(T.subarray(m*K,m*K+K),f*K);const k=r[m];k!==o&&(R[_]=k,V[_]=f,v[_]=0,_++,o=k),v[_-1]++,f++}return f}}}b.createDecalSet=Q,b.DECAL_INSTANCE_FLOATS=K,b.DECAL_MATERIAL_FLOATS=J})(),(()=>{const b=window.__gosx_scene3d_depthfx_api;if(!b)return;const $="1u,3u,7u,1u,7u,5u,0u,6u,2u,0u,4u,6u,2u,7u,3u,2u,6u,7u,0u,1u,5u,0u,5u,4u,4u,5u,7u,4u,7u,6u,0u,2u,3u,0u,3u,1u",K=`
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: V; o.p = vec4f(p * 2.0 - 1.0, 0.0, 1.0); o.uv = vec2f(p.x, 1.0 - p.y); return o;
}
@fragment fn fs(v: V) -> @location(0) vec4f { return textureSample(src, samp, v.uv); }`,te=`
struct Frame { viewProj: mat4x4f, invViewProj: mat4x4f, eye: vec4f, sunDir: vec4f, sunColor: vec4f, ambient: vec4f, size: vec4f };
struct Inst { model: mat4x4f, inv: mat4x4f, rect: vec4f, tint: vec4f };
struct Mat { fade: vec4f, pbr: vec4f, emissive: vec4f, color: vec4f };
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var<storage, read> insts: array<Inst>;
@group(1) @binding(0) var<uniform> mat: Mat;
@group(1) @binding(1) var albedoTex: texture_2d<f32>;
@group(1) @binding(2) var normalTex: texture_2d<f32>;
@group(1) @binding(3) var roughTex: texture_2d<f32>;
@group(1) @binding(4) var emissiveTex: texture_2d<f32>;
@group(1) @binding(5) var samp: sampler;
var<private> CUBE = array<u32, 36>(${$});
struct VOut { @builtin(position) pos: vec4f, @location(0) @interpolate(flat) id: u32 };
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  let c = CUBE[vi];
  let corner = vec3f(select(-0.5, 0.5, (c & 1u) != 0u), select(-0.5, 0.5, (c & 2u) != 0u), select(-0.5, 0.5, (c & 4u) != 0u));
  var o: VOut;
  o.pos = frame.viewProj * (insts[ii].model * vec4f(corner, 1.0));
  o.id = ii;
  return o;
}
fn depthAt(t: vec2i) -> f32 {
  let dims = vec2i(textureDimensions(depthTex));
  return textureLoad(depthTex, clamp(t, vec2i(0), dims - vec2i(1)), 0);
}
fn worldAt(t: vec2i) -> vec3f {
  let dims = vec2f(textureDimensions(depthTex));
  let uv = (vec2f(t) + 0.5) / dims;
  let w = frame.invViewProj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depthAt(t), 1.0);
  return w.xyz / w.w;
}
struct FOut { @location(0) color: vec4f };
@fragment fn fs(in: VOut) -> FOut {
  let dims = vec2f(textureDimensions(depthTex));
  let tc = vec2i(in.pos.xy / frame.size.xy * dims);
  let d = depthAt(tc);
  if (d >= 0.999999) { discard; }
  let inst = insts[in.id];
  let p = worldAt(tc);
  let lp = (inst.inv * vec4f(p, 1.0)).xyz;
  if (any(abs(lp) > vec3f(0.5))) { discard; }
  let pl = worldAt(tc + vec2i(-1, 0)); let pr = worldAt(tc + vec2i(1, 0));
  let pu = worldAt(tc + vec2i(0, -1)); let pd = worldAt(tc + vec2i(0, 1));
  let useR = length(pr - p) < length(p - pl);
  let useD = length(pd - p) < length(p - pu);
  let dx = select(p - pl, pr - p, useR);
  let dy = select(p - pu, pd - p, useD);
  var n = normalize(cross(dx, dy));
  let toEye = frame.eye.xyz - p;
  if (dot(n, toEye) < 0.0) { n = -n; }
  let axisX = normalize(inst.model[0].xyz); let axisY = normalize(inst.model[1].xyz); let axisZ = normalize(inst.model[2].xyz);
  let angle = smoothstep(mat.fade.y, mat.fade.x, dot(n, axisZ));
  let e = mat.fade.z;
  let edge = (1.0 - smoothstep(0.5 - e, 0.5, abs(lp.x))) * (1.0 - smoothstep(0.5 - e, 0.5, abs(lp.y))) * (1.0 - smoothstep(0.5 - e, 0.5, abs(lp.z)));
  let inset = 0.5 / vec2f(textureDimensions(albedoTex, 0));
  let uv = clamp(vec2f(lp.x + 0.5, 0.5 - lp.y) * inst.rect.zw + inst.rect.xy, inst.rect.xy + inset, inst.rect.xy + inst.rect.zw - inset);
  let lx = (inst.inv * vec4f(select(p - pl, pr - p, useR) + p, 1.0)).xy - lp.xy;
  let ly = (inst.inv * vec4f(select(p - pu, pd - p, useD) + p, 1.0)).xy - lp.xy;
  let ddx = vec2f(lx.x, -lx.y) * inst.rect.zw;
  let ddy = vec2f(ly.x, -ly.y) * inst.rect.zw;
  let albedo = textureSampleGrad(albedoTex, samp, uv, ddx, ddy);
  let alpha = albedo.a * inst.tint.a * edge * angle;
  if (alpha <= 0.002) { discard; }
  let base = albedo.rgb * inst.tint.rgb * mat.color.rgb;
  var o: FOut;
  if (mat.color.w > 0.5) {
    o.color = vec4f(mix(vec3f(1.0), base, alpha), 0.0);
    return o;
  }
  var nm = n;
  if (mat.pbr.z > 0.5) {
    let t = textureSampleGrad(normalTex, samp, uv, ddx, ddy).xyz * 2.0 - 1.0;
    nm = normalize(n + (axisX * t.x + axisY * t.y) * mat.fade.w);
  }
  var rough = mat.pbr.x;
  if (mat.pbr.w > 0.5) { rough = rough * textureSampleGrad(roughTex, samp, uv, ddx, ddy).g; }
  rough = clamp(rough, 0.04, 1.0);
  let toSun = -frame.sunDir.xyz;
  let ndl = max(dot(nm, toSun), 0.0);
  var light = frame.ambient.rgb + frame.sunColor.rgb * ndl;
  let h = normalize(toSun + normalize(toEye));
  let shininess = 2.0 / (rough * rough) - 2.0;
  let spec = frame.sunColor.rgb * pow(max(dot(nm, h), 0.0), shininess) * (1.0 - rough) * 0.25 * select(0.0, 1.0, ndl > 0.0);
  var emit = vec3f(0.0);
  if (mat.emissive.w > 0.5) { emit = textureSampleGrad(emissiveTex, samp, uv, ddx, ddy).rgb * mat.emissive.rgb * mat.pbr.y; }
  else { emit = mat.emissive.rgb * mat.pbr.y; }
  o.color = vec4f((base * light + spec + emit) * alpha, alpha);
  return o;
}`;function J(D){const q=b.createDecalSet(),Q=D.createSampler({magFilter:"linear",minFilter:"linear",mipmapFilter:"linear",addressModeU:"clamp-to-edge",addressModeV:"clamp-to-edge",maxAnisotropy:4}),e=D.createSampler({magFilter:"linear",minFilter:"linear"}),t=new Float32Array(56),N=new Float32Array(16),A=new Float32Array(3),x=new Float32Array(3),h=new Float32Array(3),S=new Float32Array(3),z=D.createBuffer({label:"gosx-decal-frame",size:224,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});let T=null,r=0;const n=new Map;let a=null,u=null,d=null,l=null,L=null,w=null,R=null;const V=new WeakMap;let v=!1,_=!1,f=[],E=null;const y={};function I(p,g,j){if(y[p])return y[p];const F=D.createTexture({size:[1,1],format:j,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});return D.queue.writeTexture({texture:F},new Uint8Array(g),{bytesPerRow:4},[1,1]),y[p]={texture:F,view:F.createView()}}const B=new Map;let M=new Map;function G(){return C||(C=D.createShaderModule({label:"gosx-decal-blit",code:K}))}let C=null;function H(){return a||(a=D.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,sampler:{type:"filtering"}}]}))}function i(p,g){let j=g.get(p);if(!j){const F=G();j=D.createRenderPipeline({label:"gosx-decal-blit:"+p,layout:D.createPipelineLayout({bindGroupLayouts:[H()]}),vertex:{module:F,entryPoint:"vs"},fragment:{module:F,entryPoint:"fs",targets:[{format:p}]},primitive:{topology:"triangle-list"}}),g.set(p,j)}return j}function c(p,g,j){const F=D.createCommandEncoder({label:"gosx-decal-mips"}),k=i(g,M);for(let Y=1;Y<j;Y++){const U=D.createBindGroup({layout:H(),entries:[{binding:0,resource:p.createView({baseMipLevel:Y-1,mipLevelCount:1})},{binding:1,resource:e}]}),re=F.beginRenderPass({colorAttachments:[{view:p.createView({baseMipLevel:Y,mipLevelCount:1}),loadOp:"clear",clearValue:{r:0,g:0,b:0,a:0},storeOp:"store"}]});re.setPipeline(k),re.setBindGroup(0,U),re.draw(3),re.end()}D.queue.submit([F.finish()])}function P(p,g){const j=g==="albedo"||g==="emissive",F=g==="normal"?I("normal",[128,128,255,255],"rgba8unorm"):g==="rough"?I("rough",[255,255,255,255],"rgba8unorm"):g==="emissive"?I("emissive",[0,0,0,255],"rgba8unorm-srgb"):I("albedo",[255,255,255,255],"rgba8unorm-srgb");if(!p)return{view:F.view,rev:0};const k=g+"|"+p;let Y=B.get(k);return Y||(Y={view:F.view,rev:0,texture:null},B.set(k,Y),b.loadBitmap(p).then(U=>{if(_){U.close&&U.close();return}const re=j?"rgba8unorm-srgb":"rgba8unorm",ee=Math.floor(Math.log2(Math.max(U.width,U.height)))+1,ne=D.createTexture({size:[U.width,U.height],format:re,mipLevelCount:ee,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT});D.queue.copyExternalImageToTexture({source:U},{texture:ne},[U.width,U.height]),ee>1&&c(ne,re,ee),U.close&&U.close(),Y.texture=ne,Y.view=ne.createView(),Y.rev++}).catch(U=>{console.warn("[gosx] decal texture failed:",p,U&&U.message||U)}),Y)}function s(){if(u)return;u=D.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.VERTEX|GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth"}},{binding:2,visibility:GPUShaderStage.VERTEX|GPUShaderStage.FRAGMENT,buffer:{type:"read-only-storage"}}]});const p=g=>({binding:g,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}});d=D.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}},p(1),p(2),p(3),p(4),{binding:5,visibility:GPUShaderStage.FRAGMENT,sampler:{type:"filtering"}}]}),l=D.createPipelineLayout({bindGroupLayouts:[u,d]})}function o(p,g){const j=p+(g?"|mul":"|lit");let F=n.get(j);if(F)return F;s();let k=n.get("module");k||(k=D.createShaderModule({label:"gosx-decals",code:te}),n.set("module",k));const Y=g?{color:{srcFactor:"dst",dstFactor:"zero",operation:"add"},alpha:{srcFactor:"zero",dstFactor:"one",operation:"add"}}:{color:{srcFactor:"one",dstFactor:"one-minus-src-alpha",operation:"add"},alpha:{srcFactor:"one",dstFactor:"one-minus-src-alpha",operation:"add"}};return F=D.createRenderPipeline({label:"gosx-decals:"+j,layout:l,vertex:{module:k,entryPoint:"vs"},fragment:{module:k,entryPoint:"fs",targets:[{format:p,blend:Y}]},primitive:{topology:"triangle-list",cullMode:"front",frontFace:"ccw"}}),n.set(j,F),F}function m(){f.forEach(g=>g.uniformBuffer&&g.uniformBuffer.destroy()),f=q.materials.map(g=>{const j=D.createBuffer({label:"gosx-decal-material",size:64,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});return D.queue.writeBuffer(j,0,g.uniforms),{uniformBuffer:j,group:null,revSum:-1,tex:[P(g.albedo,"albedo"),P(g.normal,"normal"),P(g.roughness,"rough"),P(g.emissive,"emissive")]}})}function X(p){const g=p.tex[0].rev+p.tex[1].rev*1e3+p.tex[2].rev*1e6+p.tex[3].rev*1e9;return p.group&&p.revSum===g||(s(),p.group=D.createBindGroup({layout:d,entries:[{binding:0,resource:{buffer:p.uniformBuffer}},{binding:1,resource:p.tex[0].view},{binding:2,resource:p.tex[1].view},{binding:3,resource:p.tex[2].view},{binding:4,resource:p.tex[3].view},{binding:5,resource:Q}]}),p.revSum=g),p.group}function W(p){const g=Math.max(160,p*4);T&&r>=g||(T&&T.destroy(),r=Math.max(g,r*2,10240),T=D.createBuffer({label:"gosx-decal-instances",size:r,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST}),L=null)}function Z(p,g,j,F,k,Y,U,re,ee){if(v||_||!ee||!ee.viewProj)return!1;try{(q.update(p)||E!==q.materials)&&(E=q.materials,m());const ue=ee.camera||{};A[0]=+ue.x||0,A[1]=+ue.y||0,A[2]=+ue.z||0;const ae=q.prepare(ee.viewProj,!0,A);if(ae===0||!b.invert(N,ee.viewProj))return!1;W(ae*b.DECAL_INSTANCE_FLOATS),D.queue.writeBuffer(T,0,q.instances,0,ae*b.DECAL_INSTANCE_FLOATS);const ve=b.lightSummary(ee,x,h,S);t.set(ee.viewProj,0),t.set(N,16),t[32]=A[0],t[33]=A[1],t[34]=A[2],t[36]=h[0],t[37]=h[1],t[38]=h[2],t[39]=ve?1:0,t[40]=S[0],t[41]=S[1],t[42]=S[2],t[44]=x[0],t[45]=x[1],t[46]=x[2],t[48]=U,t[49]=re,D.queue.writeBuffer(z,0,t),s(),(!L||w!==Y||R!==T)&&(L=D.createBindGroup({layout:u,entries:[{binding:0,resource:{buffer:z}},{binding:1,resource:Y},{binding:2,resource:{buffer:T}}]}),w=Y,R=T);let se=V.get(j);se||(se=D.createBindGroup({layout:H(),entries:[{binding:0,resource:j},{binding:1,resource:e}]}),V.set(j,se));const ie=g.beginRenderPass({label:"gosx-decals",colorAttachments:[{view:F,loadOp:"clear",clearValue:{r:0,g:0,b:0,a:0},storeOp:"store"}]});ie.setPipeline(i(k,O)),ie.setBindGroup(0,se),ie.draw(3),ie.setBindGroup(0,L);const pe=q.materials,me=q.runMaterial,xe=q.runFirst,ye=q.runLength;let le="";for(let oe=0;oe<q.runs;oe++){const ce=me[oe],fe=pe[ce].multiply,de=fe?"m":"l";le!==de&&(ie.setPipeline(o(k,fe)),le=de),ie.setBindGroup(1,X(f[ce])),ie.draw(36,ye[oe],0,xe[oe])}return ie.end(),b.stats.decals.frames++,b.stats.decals.visible=ae,!0}catch(ne){return v=!0,console.error("[gosx] decal pass disabled:",ne&&ne.message||ne),!1}}const O=new Map;return{apply:Z,stats:()=>({visible:q.visible,runs:q.runs}),dispose(){_=!0,T&&T.destroy(),z.destroy(),f.forEach(p=>p.uniformBuffer&&p.uniformBuffer.destroy()),B.forEach(p=>p.texture&&p.texture.destroy()),Object.keys(y).forEach(p=>y[p].texture.destroy())}}}b.webgpu.decals=J})(),(()=>{const b=window.__gosx_scene3d_depthfx_api;if(!b)return;const K=`#version 300 es
precision highp float;
precision highp int;
layout(location=0) in vec4 a_m0; layout(location=1) in vec4 a_m1; layout(location=2) in vec4 a_m2; layout(location=3) in vec4 a_m3;
layout(location=4) in vec4 a_i0; layout(location=5) in vec4 a_i1; layout(location=6) in vec4 a_i2; layout(location=7) in vec4 a_i3;
layout(location=8) in vec4 a_rect; layout(location=9) in vec4 a_tint;
uniform mat4 u_viewProj;
flat out vec4 v_i0; flat out vec4 v_i1; flat out vec4 v_i2; flat out vec4 v_i3;
flat out vec4 v_rect; flat out vec4 v_tint;
flat out vec3 v_ax; flat out vec3 v_ay; flat out vec3 v_az;
const int CUBE[36] = int[36](${[1,3,7,1,7,5,0,6,2,0,4,6,2,7,3,2,6,7,0,1,5,0,5,4,4,5,7,4,7,6,0,2,3,0,3,1].join(",")});
void main() {
  int c = CUBE[gl_VertexID];
  vec3 corner = vec3((c & 1) != 0 ? 0.5 : -0.5, (c & 2) != 0 ? 0.5 : -0.5, (c & 4) != 0 ? 0.5 : -0.5);
  mat4 model = mat4(a_m0, a_m1, a_m2, a_m3);
  gl_Position = u_viewProj * (model * vec4(corner, 1.0));
  v_i0 = a_i0; v_i1 = a_i1; v_i2 = a_i2; v_i3 = a_i3; v_rect = a_rect; v_tint = a_tint;
  v_ax = normalize(a_m0.xyz); v_ay = normalize(a_m1.xyz); v_az = normalize(a_m2.xyz);
}`,te=`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
flat in vec4 v_i0; flat in vec4 v_i1; flat in vec4 v_i2; flat in vec4 v_i3;
flat in vec4 v_rect; flat in vec4 v_tint;
flat in vec3 v_ax; flat in vec3 v_ay; flat in vec3 v_az;
uniform mat4 u_invViewProj;
uniform vec3 u_eye; uniform vec3 u_sunDir; uniform vec3 u_sunColor; uniform vec3 u_ambient; uniform vec2 u_size;
uniform sampler2D u_depth; uniform sampler2D u_albedo; uniform sampler2D u_normal; uniform sampler2D u_rough; uniform sampler2D u_emissive;
uniform vec4 u_fade; uniform vec4 u_pbr; uniform vec4 u_emissiveColor; uniform vec4 u_color;
out vec4 fragColor;
float depthAt(ivec2 t) {
  ivec2 dims = textureSize(u_depth, 0);
  return texelFetch(u_depth, clamp(t, ivec2(0), dims - ivec2(1)), 0).r;
}
vec3 worldAt(ivec2 t) {
  vec2 uv = (vec2(t) + 0.5) / vec2(textureSize(u_depth, 0));
  vec4 w = u_invViewProj * vec4(uv * 2.0 - 1.0, depthAt(t) * 2.0 - 1.0, 1.0);
  return w.xyz / w.w;
}
void main() {
  vec2 dims = vec2(textureSize(u_depth, 0));
  ivec2 tc = ivec2(gl_FragCoord.xy / u_size * dims);
  float d = depthAt(tc);
  if (d >= 0.999999) discard;
  mat4 inv = mat4(v_i0, v_i1, v_i2, v_i3);
  vec3 p = worldAt(tc);
  vec3 lp = (inv * vec4(p, 1.0)).xyz;
  if (any(greaterThan(abs(lp), vec3(0.5)))) discard;
  vec3 pl = worldAt(tc + ivec2(-1, 0)); vec3 pr = worldAt(tc + ivec2(1, 0));
  vec3 pu = worldAt(tc + ivec2(0, -1)); vec3 pd = worldAt(tc + ivec2(0, 1));
  bool useR = length(pr - p) < length(p - pl);
  bool useD = length(pd - p) < length(p - pu);
  vec3 dx = useR ? pr - p : p - pl;
  vec3 dy = useD ? pd - p : p - pu;
  vec3 n = normalize(cross(dx, dy));
  vec3 toEye = u_eye - p;
  if (dot(n, toEye) < 0.0) n = -n;
  float angle = smoothstep(u_fade.y, u_fade.x, dot(n, v_az));
  float e = u_fade.z;
  float edge = (1.0 - smoothstep(0.5 - e, 0.5, abs(lp.x))) * (1.0 - smoothstep(0.5 - e, 0.5, abs(lp.y))) * (1.0 - smoothstep(0.5 - e, 0.5, abs(lp.z)));
  vec2 inset = 0.5 / vec2(textureSize(u_albedo, 0));
  vec2 uv = clamp(vec2(lp.x + 0.5, 0.5 - lp.y) * v_rect.zw + v_rect.xy, v_rect.xy + inset, v_rect.xy + v_rect.zw - inset);
  vec2 lx = (inv * vec4(dx + p, 1.0)).xy - lp.xy;
  vec2 ly = (inv * vec4(dy + p, 1.0)).xy - lp.xy;
  vec2 ddx = vec2(lx.x, -lx.y) * v_rect.zw;
  vec2 ddy = vec2(ly.x, -ly.y) * v_rect.zw;
  vec4 albedo = textureGrad(u_albedo, uv, ddx, ddy);
  float alpha = albedo.a * v_tint.a * edge * angle;
  if (alpha <= 0.002) discard;
  vec3 base = albedo.rgb * v_tint.rgb * u_color.rgb;
  if (u_color.a > 0.5) { fragColor = vec4(mix(vec3(1.0), base, alpha), 0.0); return; }
  vec3 nm = n;
  if (u_pbr.z > 0.5) {
    vec3 t = textureGrad(u_normal, uv, ddx, ddy).xyz * 2.0 - 1.0;
    nm = normalize(n + (v_ax * t.x + v_ay * t.y) * u_fade.w);
  }
  float rough = u_pbr.x;
  if (u_pbr.w > 0.5) rough *= textureGrad(u_rough, uv, ddx, ddy).g;
  rough = clamp(rough, 0.04, 1.0);
  vec3 toSun = -u_sunDir;
  float ndl = max(dot(nm, toSun), 0.0);
  vec3 light = u_ambient + u_sunColor * ndl;
  vec3 h = normalize(toSun + normalize(toEye));
  float shininess = 2.0 / (rough * rough) - 2.0;
  vec3 spec = ndl > 0.0 ? u_sunColor * pow(max(dot(nm, h), 0.0), shininess) * (1.0 - rough) * 0.25 : vec3(0.0);
  vec3 emit = u_emissiveColor.w > 0.5 ? textureGrad(u_emissive, uv, ddx, ddy).rgb * u_emissiveColor.rgb * u_pbr.y : u_emissiveColor.rgb * u_pbr.y;
  fragColor = vec4((base * light + spec + emit) * alpha, alpha);
}`,J=`#version 300 es
out vec2 v_uv;
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); v_uv = p; gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`,D=`#version 300 es
precision highp float;
in vec2 v_uv; uniform sampler2D u_texture; out vec4 fragColor;
void main() { fragColor = texture(u_texture, v_uv); }`;function q(e,t,N){const A=(z,T)=>{const r=e.createShader(z);if(e.shaderSource(r,T),e.compileShader(r),!e.getShaderParameter(r,e.COMPILE_STATUS))throw new Error("decal shader: "+e.getShaderInfoLog(r));return r},x=e.createProgram(),h=A(e.VERTEX_SHADER,t),S=A(e.FRAGMENT_SHADER,N);if(e.attachShader(x,h),e.attachShader(x,S),e.linkProgram(x),e.deleteShader(h),e.deleteShader(S),!e.getProgramParameter(x,e.LINK_STATUS))throw new Error("decal program: "+e.getProgramInfoLog(x));return x}function Q(e){const t=b.createDecalSet(),N=b.DECAL_INSTANCE_FLOATS*4,A=new Float32Array(16),x=new Float32Array(3),h=new Float32Array(3),S=new Float32Array(3),z=new Float32Array(3);let T=null,r=null,n=null,a=null,u=0,d=null;const l={},L={};let w=!1,R=!1,V=[],v=null;const _=new Map,f={};function E(G,C){if(f[G])return f[G];const H=e.createTexture();return e.bindTexture(e.TEXTURE_2D,H),e.texImage2D(e.TEXTURE_2D,0,e.RGBA8,1,1,0,e.RGBA,e.UNSIGNED_BYTE,new Uint8Array(C)),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,e.NEAREST),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,e.NEAREST),f[G]=H}function y(G,C){const H=E(C,C==="normal"?[128,128,255,255]:C==="emissive"?[0,0,0,255]:[255,255,255,255]);if(!G)return{texture:H};const i=C+"|"+G;let c=_.get(i);return c||(c={texture:H},_.set(i,c),b.loadBitmap(G).then(P=>{if(R){P.close&&P.close();return}const s=e.createTexture();e.activeTexture(e.TEXTURE0),e.bindTexture(e.TEXTURE_2D,s),e.pixelStorei(e.UNPACK_FLIP_Y_WEBGL,!1),e.pixelStorei(e.UNPACK_PREMULTIPLY_ALPHA_WEBGL,!1);const o=C==="albedo"||C==="emissive";e.texImage2D(e.TEXTURE_2D,0,o?e.SRGB8_ALPHA8:e.RGBA8,P.width,P.height,0,e.RGBA,e.UNSIGNED_BYTE,P),e.generateMipmap(e.TEXTURE_2D),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,e.LINEAR_MIPMAP_LINEAR),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,e.LINEAR),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_S,e.CLAMP_TO_EDGE),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_T,e.CLAMP_TO_EDGE),P.close&&P.close(),c.texture=s,c.loaded=!0}).catch(P=>{console.warn("[gosx] decal texture failed:",G,P&&P.message||P)}),c)}function I(){T=q(e,K,te);for(const G of["u_viewProj","u_invViewProj","u_eye","u_sunDir","u_sunColor","u_ambient","u_size","u_depth","u_albedo","u_normal","u_rough","u_emissive","u_fade","u_pbr","u_emissiveColor","u_color"])l[G]=e.getUniformLocation(T,G);r=q(e,J,D),L.texture=e.getUniformLocation(r,"u_texture"),d=e.createVertexArray(),a=e.createBuffer(),n=e.createVertexArray()}function B(G){e.bindVertexArray(n),e.bindBuffer(e.ARRAY_BUFFER,a);for(let C=0;C<10;C++)e.enableVertexAttribArray(C),e.vertexAttribPointer(C,4,e.FLOAT,!1,N,G*N+C*16),e.vertexAttribDivisor(C,1)}function M(G,C,H,i,c,P,s){if(w||R||!P||!s||!s.viewProj)return!1;try{T||I(),(t.update(G)||v!==t.materials)&&(v=t.materials,V=t.materials.map(F=>[y(F.albedo,"albedo"),y(F.normal,"normal"),y(F.roughness,"rough"),y(F.emissive,"emissive")]));const m=s.camera||{};x[0]=+m.x||0,x[1]=+m.y||0,x[2]=+m.z||0;const X=t.prepare(s.viewProj,!1,x);if(X===0||!b.invert(A,s.viewProj))return!1;b.lightSummary(s,h,S,z),e.bindFramebuffer(e.FRAMEBUFFER,H?H.fbo:null),e.viewport(0,0,i,c),e.disable(e.DEPTH_TEST),e.disable(e.BLEND),e.disable(e.CULL_FACE),e.useProgram(r),e.bindVertexArray(d),e.activeTexture(e.TEXTURE0),e.bindTexture(e.TEXTURE_2D,C),e.uniform1i(L.texture,0),e.drawArrays(e.TRIANGLES,0,3),e.bindBuffer(e.ARRAY_BUFFER,a);const W=X*N;W>u&&(u=Math.max(W,u*2),e.bufferData(e.ARRAY_BUFFER,u,e.DYNAMIC_DRAW)),e.bufferSubData(e.ARRAY_BUFFER,0,t.instances,0,X*b.DECAL_INSTANCE_FLOATS),e.useProgram(T),e.uniformMatrix4fv(l.u_viewProj,!1,s.viewProj),e.uniformMatrix4fv(l.u_invViewProj,!1,A),e.uniform3fv(l.u_eye,x),e.uniform3fv(l.u_sunDir,S),e.uniform3fv(l.u_sunColor,z),e.uniform3fv(l.u_ambient,h),e.uniform2f(l.u_size,i,c),e.activeTexture(e.TEXTURE1),e.bindTexture(e.TEXTURE_2D,P),e.uniform1i(l.u_depth,1),e.uniform1i(l.u_albedo,2),e.uniform1i(l.u_normal,3),e.uniform1i(l.u_rough,4),e.uniform1i(l.u_emissive,5),e.enable(e.BLEND),e.enable(e.CULL_FACE),e.cullFace(e.FRONT);const Z=t.materials,O=t.runMaterial,p=t.runFirst,g=t.runLength;let j=-1;for(let F=0;F<t.runs;F++){const k=O[F],Y=Z[k],U=Y.uniforms;j!==(Y.multiply?1:0)&&(j=Y.multiply?1:0,Y.multiply?e.blendFuncSeparate(e.DST_COLOR,e.ZERO,e.ZERO,e.ONE):e.blendFuncSeparate(e.ONE,e.ONE_MINUS_SRC_ALPHA,e.ONE,e.ONE_MINUS_SRC_ALPHA));const re=V[k];for(let ee=0;ee<4;ee++)e.activeTexture(e.TEXTURE2+ee),e.bindTexture(e.TEXTURE_2D,re[ee].texture);e.uniform4f(l.u_fade,U[0],U[1],U[2],U[3]),e.uniform4f(l.u_pbr,U[4],U[5],U[6],U[7]),e.uniform4f(l.u_emissiveColor,U[8],U[9],U[10],U[11]),e.uniform4f(l.u_color,U[12],U[13],U[14],U[15]),B(p[F]),e.drawArraysInstanced(e.TRIANGLES,0,36,g[F])}for(let F=0;F<10;F++)e.disableVertexAttribArray(F);e.bindVertexArray(null),e.disable(e.BLEND),e.disable(e.CULL_FACE);for(let F=5;F>=1;F--)e.activeTexture(e.TEXTURE0+F),e.bindTexture(e.TEXTURE_2D,null);return e.activeTexture(e.TEXTURE0),b.stats.decals.frames++,b.stats.decals.visible=X,!0}catch(o){return w=!0,console.error("[gosx] decal pass disabled:",o&&o.message||o),!1}}return{apply:M,stats:()=>({visible:t.visible,runs:t.runs}),dispose(){R=!0,T&&e.deleteProgram(T),r&&e.deleteProgram(r),a&&e.deleteBuffer(a),n&&e.deleteVertexArray(n),d&&e.deleteVertexArray(d),_.forEach(G=>G.loaded&&e.deleteTexture(G.texture)),Object.keys(f).forEach(G=>e.deleteTexture(f[G]))}}}b.webgl.decals=Q})(),(()=>{const b=window.__gosx_scene3d_depthfx_api;if(!b)return;const $=["survival","minimal","low","off"],K=["reduced","balanced","medium"],te={low:{samples:6,tile:32},medium:{samples:10,tile:24},high:{samples:16,tile:16}},J={skip:!1,samples:10,tile:24,maxBlur:32,strength:.5,quality:"medium"};function D(A,x,h){const S=b.qualityTier(x);J.skip=$.indexOf(S)>=0;let z=typeof A.quality=="string"&&te[A.quality]?A.quality:"medium";K.indexOf(S)>=0&&(z="low");const T=te[z];J.quality=z,J.samples=T.samples,J.tile=T.tile;const r=Number(A.strength);J.strength=isFinite(r)&&r>0?Math.min(1,r):.5;const n=Number(A.maxBlur),a=(isFinite(n)&&n>0?Math.min(128,n):32)*Math.max(.25,h/1080);return J.maxBlur=Math.max(1,Math.min(a,J.tile)),J}function q(){const A=new Float32Array(16),x=new Float32Array(16),h=new Float32Array(3);let S=!1,z=!1,T=0;return{get prev(){return A},begin(r,n,a){if(S&&r-T>=3){const u=n[0]-h[0],d=n[1]-h[1],l=n[2]-h[2];z=r-T<=250&&u*u+d*d+l*l<100,A.set(x)}return(!S||r-T>=3)&&(T=r),S=!0,x.set(a),h.set(n),z},reset(){S=!1,z=!1}}}const Q=new Float32Array(4),e=new Float32Array(4);function t(A,x,h,S,z){const T=x[0]*h+x[4]*S+x[8]*z+x[12],r=x[1]*h+x[5]*S+x[9]*z+x[13],n=x[2]*h+x[6]*S+x[10]*z+x[14],a=x[3]*h+x[7]*S+x[11]*z+x[15];A[0]=T/a,A[1]=r/a,A[2]=n/a}function N(A,x,h,S,z){t(Q,A,0,0,x),t(e,A,0,0,h);const T=e[0]-Q[0],r=e[1]-Q[1],n=e[2]-Q[2],a=Math.hypot(T,r,n)||1;z[0]=T/a,z[1]=r/a,z[2]=n/a,S[0]=Q[0],S[1]=Q[1],S[2]=Q[2]}b.motionBlurPlan=D,b.createMotionHistory=q,b.eyeAndForward=N})(),(()=>{const b=window.__gosx_scene3d_depthfx_api;if(!b||!b.motionBlurPlan)return;const $=`
struct VOut { @builtin(position) pos: vec4f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: VOut; o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0); return o;
}`,te=$+`
struct Params {
  invViewProj: mat4x4f, prevViewProj: mat4x4f, viewProj: mat4x4f,
  eye: vec4f, forward: vec4f,
  settings: vec4f,  // strength, maxBlur px, hasPrevious, hasMoverVelocity
  size: vec4f,      // width, height, 1/width, 1/height
};`+`
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var moverTex: texture_2d<f32>;
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(depthTex));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), dims - vec2i(1));
  let depth = textureLoad(depthTex, px, 0);
  let uv = (vec2f(px) + 0.5) * P.size.zw;
  var world = P.invViewProj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  world = world / world.w;
  var v = vec2f(0.0);
  if (P.settings.z > 0.5) {
    let prev = P.prevViewProj * vec4f(world.xyz, 1.0);
    if (prev.w > 0.0) { v = vec2f(prev.x / prev.w * 0.5 + 0.5, 0.5 - prev.y / prev.w * 0.5) - uv; }
  }
  if (P.settings.w > 0.5) {
    let m = textureLoad(moverTex, px, 0);
    let surfaceW = (P.viewProj * vec4f(world.xyz, 1.0)).w;
    if (m.a < 0.0 && abs(m.b - surfaceW) <= 0.02 * abs(surfaceW) + 0.02) { v = m.xy; }
  }
  var vp = v * P.size.xy * P.settings.x;
  let len = length(vp);
  if (len > P.settings.y) { vp = vp * (P.settings.y / len); }
  if (len < 0.5) { vp = vec2f(0.0); }
  return vec4f(vp, -dot(world.xyz - P.eye.xyz, P.forward.xyz), 1.0); // view-space z: negative in front, as the gather expects
}`;function J(e){return $+`
@group(0) @binding(0) var velTex: texture_2d<f32>;
@fragment fn fs(in: VOut) -> @location(0) vec2f {
  let dims = vec2i(textureDimensions(velTex));
  let base = vec2i(in.pos.xy) * ${e};
  var best = vec2f(0.0); var bestLen = 0.0;
  for (var y = 0; y < ${e}; y++) {
    for (var x = 0; x < ${e}; x++) {
      let p = base + vec2i(x, y);
      if (p.x >= dims.x || p.y >= dims.y) { continue; }
      let v = textureLoad(velTex, p, 0).xy;
      let l = dot(v, v);
      if (l > bestLen) { bestLen = l; best = v; }
    }
  }
  return best;
}`}const D=$+`
@group(0) @binding(0) var tileTex: texture_2d<f32>;
@fragment fn fs(in: VOut) -> @location(0) vec2f {
  let dims = vec2i(textureDimensions(tileTex));
  let c = vec2i(in.pos.xy);
  var best = vec2f(0.0); var bestLen = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let v = textureLoad(tileTex, clamp(c + vec2i(x, y), vec2i(0), dims - vec2i(1)), 0).xy;
      let l = dot(v, v);
      if (l > bestLen) { bestLen = l; best = v; }
    }
  }
  return best;
}`;function q(e,t){return $+`
@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var velTex: texture_2d<f32>;
@group(0) @binding(2) var neighborTex: texture_2d<f32>;
const SAMPLES = ${t};
const SOFT_Z = 0.25;
fn softDepth(a: f32, b: f32, extent: f32) -> f32 { return clamp(1.0 - (a - b) / extent, 0.0, 1.0); }
fn cone(dist: f32, len: f32) -> f32 { return clamp(1.0 - dist / max(len, 0.0001), 0.0, 1.0); }
fn cylinder(dist: f32, len: f32) -> f32 { return 1.0 - smoothstep(0.95 * len, 1.05 * len, dist); }
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(colorTex));
  let px = vec2i(in.pos.xy);
  let c0 = textureLoad(colorTex, px, 0);
  let tileDims = vec2i(textureDimensions(neighborTex));
  let vN = textureLoad(neighborTex, clamp(px / ${e}, vec2i(0), tileDims - vec2i(1)), 0).xy;
  let lenN = length(vN);
  if (lenN < 0.5) { return c0; }
  let center = textureLoad(velTex, px, 0);
  let vX = center.xy; let zX = center.z;
  let lenX = length(vX);
  let pos = vec2f(px) + 0.5;
  let jitter = fract(52.9829189 * fract(dot(in.pos.xy, vec2f(0.06711056, 0.00583715)))) - 0.5;
  let extent = max(0.25, abs(zX) * 0.1);
  var sum = c0 * (1.0 / max(lenX, 1.0) * f32(SAMPLES) / 40.0);
  var weight = (1.0 / max(lenX, 1.0) * f32(SAMPLES) / 40.0);
  for (var i = 0; i < SAMPLES; i++) {
    let t = (f32(i) + 0.5 + jitter * 0.5) / f32(SAMPLES) * 2.0 - 1.0;
    // Alternate between the neighborhood's dominant velocity and this pixel's own.
    let dir = select(vN, select(vN, vX, lenX > 0.5), (i & 1) == 1);
    let q = clamp(vec2i(pos + dir * t), vec2i(0), dims - vec2i(1));
    let s = textureLoad(velTex, q, 0);
    let vY = s.xy; let zY = s.z;
    let dist = length(vec2f(q) + 0.5 - pos);
    let f = softDepth(zX, zY, extent);   // Y in front of X
    let b = softDepth(zY, zX, extent);   // Y behind X
    let lenY = length(vY);
    let alpha = f * cone(dist, lenY) + b * cone(dist, lenX) + cylinder(dist, lenY) * cylinder(dist, lenX) * 2.0;
    sum = sum + textureLoad(colorTex, q, 0) * alpha;
    weight = weight + alpha;
  }
  return vec4f(sum.rgb / max(weight, 0.0001), c0.a);
}`}function Q(e){const t=b.createMotionHistory(),N=new Float32Array(64),A=e.createBuffer({label:"gosx-motion-blur",size:256,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),x=new Float32Array(16),h=new Float32Array(3),S=new Float32Array(3),z=e.createTexture({size:[1,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING}),T=z.createView(),r=new Map,n=new Map;let a=null,u=!1,d=!1;function l(f,E){let y=n.get(f);return y||(y=e.createBindGroupLayout({entries:E}),n.set(f,y)),y}const L=(f,E="unfilterable-float")=>({binding:f,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:E}});function w(f,E,y,I){let B=r.get(f);if(!B){const M=e.createShaderModule({label:"gosx-motion-blur:"+f,code:E});B=e.createRenderPipeline({label:"gosx-motion-blur:"+f,layout:e.createPipelineLayout({bindGroupLayouts:[y]}),vertex:{module:M,entryPoint:"vs"},fragment:{module:M,entryPoint:"fs",targets:[{format:I}]},primitive:{topology:"triangle-list"}}),r.set(f,B)}return B}function R(f,E,y){if(a&&a.w===f&&a.h===E&&a.tile===y)return a;V();const I=Math.ceil(f/y),B=Math.ceil(E/y),M=(G,C,H)=>{const i=e.createTexture({size:[G,C],format:H,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});return{texture:i,view:i.createView()}};return a={w:f,h:E,tile:y,velocity:M(f,E,"rgba16float"),tileMax:M(I,B,"rg16float"),neighbor:M(I,B,"rg16float")},a}function V(){if(a){for(const f of["velocity","tileMax","neighbor"])a[f].texture.destroy();a=null}}function v(f,E,y,I,B){const M=f.beginRenderPass({label:E,colorAttachments:[{view:y,loadOp:"clear",clearValue:{r:0,g:0,b:0,a:0},storeOp:"store"}]});M.setPipeline(I),M.setBindGroup(0,B),M.draw(3),M.end()}function _(f,E,y,I,B,M,G,C,H){if(u||d||!H||!H.viewProj)return!1;try{const i=b.motionBlurPlan(f,H,C),c=typeof performance<"u"?performance.now():Date.now();if(!b.invert(x,H.viewProj))return!1;b.eyeAndForward(x,0,1,h,S);const P=t.begin(c,h,H.viewProj),s=t.prev,o=H.motion,m=o&&o.velocityView||null,X=N;if(i.skip||!P)return!1;const W=R(G,C,i.tile);b.stats.motionBlur.frames++,m&&b.stats.motionBlur.moverFrames++,X.set(x,0),X.set(s,16),X.set(H.viewProj,32),X.set([h[0],h[1],h[2],0],48),X.set([S[0],S[1],S[2],0],52),X.set([i.strength,i.maxBlur,1,m?1:0],56),X.set([G,C,1/G,1/C],60),e.queue.writeBuffer(A,0,X);const Z=l("velocity",[{binding:0,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth"}},L(2)]),O=F=>l("tex"+F,Array.from({length:F},(k,Y)=>L(Y))),p=e.createBindGroup({layout:Z,entries:[{binding:0,resource:{buffer:A}},{binding:1,resource:M},{binding:2,resource:m||T}]});v(E,"gosx-motion-velocity",W.velocity.view,w("velocity:"+B,te,Z,"rgba16float"),p);const g=O(1);v(E,"gosx-motion-tilemax",W.tileMax.view,w("tile:"+i.tile,J(i.tile),g,"rg16float"),e.createBindGroup({layout:g,entries:[{binding:0,resource:W.velocity.view}]})),v(E,"gosx-motion-neighbor",W.neighbor.view,w("neighbor",D,g,"rg16float"),e.createBindGroup({layout:g,entries:[{binding:0,resource:W.tileMax.view}]}));const j=O(3);return v(E,"gosx-motion-gather",I,w("gather:"+i.tile+":"+i.samples+":"+B,q(i.tile,i.samples),j,B),e.createBindGroup({layout:j,entries:[{binding:0,resource:y},{binding:1,resource:W.velocity.view},{binding:2,resource:W.neighbor.view}]})),!0}catch(i){return u=!0,console.error("[gosx] motion blur disabled:",i&&i.message||i),!1}}return{apply:_,dispose(){d=!0,V(),A.destroy(),z.destroy()}}}b.webgpu.motionBlur=Q})(),(()=>{const b=window.__gosx_scene3d_depthfx_api;if(!b||!b.motionBlurPlan)return;const $=`#version 300 es
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`,K=`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
out vec4 fragColor;
`,te=K+`
uniform sampler2D u_depth;
uniform mat4 u_invViewProj; uniform mat4 u_prevViewProj;
uniform vec3 u_eye; uniform vec3 u_forward;
uniform vec4 u_settings; uniform vec2 u_size;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  float depth = texelFetch(u_depth, px, 0).r;
  vec2 uv = (gl_FragCoord.xy) / u_size;
  vec4 world = u_invViewProj * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  world /= world.w;
  vec2 v = vec2(0.0);
  if (u_settings.z > 0.5) {
    vec4 prev = u_prevViewProj * vec4(world.xyz, 1.0);
    if (prev.w > 0.0) v = prev.xy / prev.w * 0.5 + 0.5 - uv;
  }
  vec2 vp = v * u_size * u_settings.x;
  float len = length(vp);
  if (len > u_settings.y) vp *= u_settings.y / len;
  if (len < 0.5) vp = vec2(0.0);
  fragColor = vec4(vp, -dot(world.xyz - u_eye, u_forward), 1.0); // view-space z: negative in front, as the gather expects
}`,J=t=>K+`
uniform sampler2D u_velocity;
void main() {
  ivec2 dims = textureSize(u_velocity, 0);
  ivec2 base = ivec2(gl_FragCoord.xy) * ${t};
  vec2 best = vec2(0.0); float bestLen = 0.0;
  for (int y = 0; y < ${t}; y++) for (int x = 0; x < ${t}; x++) {
    ivec2 p = base + ivec2(x, y);
    if (p.x >= dims.x || p.y >= dims.y) continue;
    vec2 v = texelFetch(u_velocity, p, 0).xy;
    float l = dot(v, v);
    if (l > bestLen) { bestLen = l; best = v; }
  }
  fragColor = vec4(best, 0.0, 1.0);
}`,D=K+`
uniform sampler2D u_tiles;
void main() {
  ivec2 dims = textureSize(u_tiles, 0);
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec2 best = vec2(0.0); float bestLen = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 v = texelFetch(u_tiles, clamp(c + ivec2(x, y), ivec2(0), dims - ivec2(1)), 0).xy;
    float l = dot(v, v);
    if (l > bestLen) { bestLen = l; best = v; }
  }
  fragColor = vec4(best, 0.0, 1.0);
}`,q=(t,N)=>K+`
uniform sampler2D u_color; uniform sampler2D u_velocity; uniform sampler2D u_neighbor;
const int SAMPLES = ${N};
float softDepth(float a, float b, float extent) { return clamp(1.0 - (a - b) / extent, 0.0, 1.0); }
float cone(float dist, float len) { return clamp(1.0 - dist / max(len, 0.0001), 0.0, 1.0); }
float cylinder(float dist, float len) { return 1.0 - smoothstep(0.95 * len, 1.05 * len, dist); }
void main() {
  ivec2 dims = textureSize(u_color, 0);
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec4 c0 = texelFetch(u_color, px, 0);
  ivec2 tileDims = textureSize(u_neighbor, 0);
  vec2 vN = texelFetch(u_neighbor, clamp(px / ${t}, ivec2(0), tileDims - ivec2(1)), 0).xy;
  float lenN = length(vN);
  if (lenN < 0.5) { fragColor = c0; return; }
  vec4 center = texelFetch(u_velocity, px, 0);
  vec2 vX = center.xy; float zX = center.z;
  float lenX = length(vX);
  vec2 pos = gl_FragCoord.xy;
  float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
  float extent = max(0.25, abs(zX) * 0.1);
  float w0 = 1.0 / max(lenX, 1.0) * float(SAMPLES) / 40.0;
  vec4 sum = c0 * w0; float weight = w0;
  for (int i = 0; i < SAMPLES; i++) {
    float t = (float(i) + 0.5 + jitter * 0.5) / float(SAMPLES) * 2.0 - 1.0;
    vec2 dir = ((i & 1) == 1 && lenX > 0.5) ? vX : vN;
    ivec2 q = clamp(ivec2(pos + dir * t), ivec2(0), dims - ivec2(1));
    vec4 s = texelFetch(u_velocity, q, 0);
    vec2 vY = s.xy; float zY = s.z;
    float dist = length(vec2(q) + 0.5 - pos);
    float f = softDepth(zX, zY, extent);
    float b = softDepth(zY, zX, extent);
    float lenY = length(vY);
    float alpha = f * cone(dist, lenY) + b * cone(dist, lenX) + cylinder(dist, lenY) * cylinder(dist, lenX) * 2.0;
    sum += texelFetch(u_color, q, 0) * alpha;
    weight += alpha;
  }
  fragColor = vec4(sum.rgb / max(weight, 0.0001), c0.a);
}`;function Q(t,N){const A=(z,T)=>{const r=t.createShader(z);if(t.shaderSource(r,T),t.compileShader(r),!t.getShaderParameter(r,t.COMPILE_STATUS))throw new Error("motion blur shader: "+t.getShaderInfoLog(r));return r},x=t.createProgram(),h=A(t.VERTEX_SHADER,$),S=A(t.FRAGMENT_SHADER,N);if(t.attachShader(x,h),t.attachShader(x,S),t.linkProgram(x),t.deleteShader(h),t.deleteShader(S),!t.getProgramParameter(x,t.LINK_STATUS))throw new Error("motion blur program: "+t.getProgramInfoLog(x));return x}function e(t){const N=b.createMotionHistory(),A=new Float32Array(16),x=new Float32Array(3),h=new Float32Array(3),S=new Map;let z=null,T=null,r=!1,n=!1;const a=!!t.getExtension("EXT_color_buffer_float");function u(v,_){let f=S.get(v);return f||(f=Q(t,_),S.set(v,f)),f}function d(v,_,f,E){const y=t.createTexture();t.bindTexture(t.TEXTURE_2D,y),t.texImage2D(t.TEXTURE_2D,0,f,v,_,0,E,t.HALF_FLOAT,null),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_MIN_FILTER,t.NEAREST),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_MAG_FILTER,t.NEAREST),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_WRAP_S,t.CLAMP_TO_EDGE),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_WRAP_T,t.CLAMP_TO_EDGE);const I=t.createFramebuffer();if(t.bindFramebuffer(t.FRAMEBUFFER,I),t.framebufferTexture2D(t.FRAMEBUFFER,t.COLOR_ATTACHMENT0,t.TEXTURE_2D,y,0),t.checkFramebufferStatus(t.FRAMEBUFFER)!==t.FRAMEBUFFER_COMPLETE)throw new Error("motion blur target incomplete");return{texture:y,fbo:I,width:v,height:_}}function l(v,_,f){if(T&&T.w===v&&T.h===_&&T.tile===f)return T;L();const E=Math.ceil(v/f),y=Math.ceil(_/f);return T={w:v,h:_,tile:f,velocity:d(v,_,t.RGBA16F,t.RGBA),tileMax:d(E,y,t.RG16F,t.RG),neighbor:d(E,y,t.RG16F,t.RG)},T}function L(){if(T){for(const v of["velocity","tileMax","neighbor"])t.deleteTexture(T[v].texture),t.deleteFramebuffer(T[v].fbo);T=null}}function w(v,_,f,E){t.activeTexture(t.TEXTURE0+v),t.bindTexture(t.TEXTURE_2D,_),t.uniform1i(t.getUniformLocation(f,E),v)}function R(v,_,f,E){t.bindFramebuffer(t.FRAMEBUFFER,v),t.viewport(0,0,_,f),t.useProgram(E),t.drawArrays(t.TRIANGLES,0,3)}function V(v,_,f,E,y,I,B){if(r||n||!a||!I||!B||!B.viewProj)return!1;try{const M=b.motionBlurPlan(v,B,y),G=typeof performance<"u"?performance.now():Date.now();if(!b.invert(A,B.viewProj))return!1;b.eyeAndForward(A,-1,1,x,h);const C=N.begin(G,x,B.viewProj),H=N.prev;if(M.skip||!C)return!1;const i=l(E,y,M.tile);b.stats.motionBlur.frames++,z||(z=t.createVertexArray()),t.bindVertexArray(z),t.disable(t.DEPTH_TEST),t.disable(t.BLEND),t.disable(t.CULL_FACE);const c=u("velocity",te);t.useProgram(c),w(0,I,c,"u_depth"),t.uniformMatrix4fv(t.getUniformLocation(c,"u_invViewProj"),!1,A),t.uniformMatrix4fv(t.getUniformLocation(c,"u_prevViewProj"),!1,H),t.uniform3fv(t.getUniformLocation(c,"u_eye"),x),t.uniform3fv(t.getUniformLocation(c,"u_forward"),h),t.uniform4f(t.getUniformLocation(c,"u_settings"),M.strength,M.maxBlur,1,0),t.uniform2f(t.getUniformLocation(c,"u_size"),E,y),R(i.velocity.fbo,E,y,c);const P=u("tile:"+M.tile,J(M.tile));t.useProgram(P),w(0,i.velocity.texture,P,"u_velocity"),R(i.tileMax.fbo,i.tileMax.width,i.tileMax.height,P);const s=u("neighbor",D);t.useProgram(s),w(0,i.tileMax.texture,s,"u_tiles"),R(i.neighbor.fbo,i.neighbor.width,i.neighbor.height,s);const o=u("gather:"+M.tile+":"+M.samples,q(M.tile,M.samples));t.useProgram(o),w(0,_,o,"u_color"),w(1,i.velocity.texture,o,"u_velocity"),w(2,i.neighbor.texture,o,"u_neighbor"),R(f?f.fbo:null,E,y,o);for(let m=2;m>=0;m--)t.activeTexture(t.TEXTURE0+m),t.bindTexture(t.TEXTURE_2D,null);return t.activeTexture(t.TEXTURE0),t.bindVertexArray(null),!0}catch(M){return r=!0,console.error("[gosx] motion blur disabled:",M&&M.message||M),!1}}return{apply:V,dispose(){n=!0,L(),S.forEach(v=>t.deleteProgram(v)),z&&t.deleteVertexArray(z)}}}b.webgl.motionBlur=e})();

var __defProp=Object.defineProperty,__defNormalProp=(F,M,L)=>M in F?__defProp(F,M,{enumerable:!0,configurable:!0,writable:!0,value:L}):F[M]=L,__publicField=(F,M,L)=>__defNormalProp(F,typeof M!="symbol"?M+"":M,L);(function(){"use strict";let F=window.__gosx_register_bootstrap_feature;if(typeof F!="function"){const a=window.__gosx_bootstrap_features||(window.__gosx_bootstrap_features=Object.create(null));F=function(e,r){const s=String(e||"").trim();s&&typeof r=="function"&&(a[s]=r)}}function M(a){if(!a||typeof a!="object")throw new Error("lit2d: missing surface config");const e=a;function r(i){const h=e[i];if(typeof h!="number"||!Number.isSafeInteger(h)||h<1||h>16384)throw new Error("lit2d: invalid "+i);return h}const s=e.backend??"auto",l=e.scaling??"pixel-perfect";if(s!=="auto"&&s!=="webgpu"&&s!=="webgl2")throw new Error("lit2d: invalid backend");if(l!=="pixel-perfect"&&l!=="fill"&&l!=="stretch")throw new Error("lit2d: invalid scaling");const n=e.clearColor??[0,0,0,0];if(!Array.isArray(n)||n.length!==4||!n.every(i=>typeof i=="number"&&Number.isInteger(i)&&i>=0&&i<=255))throw new Error("lit2d: invalid clearColor");return{width:r("width"),height:r("height"),backend:s,scaling:l,clearColor:[Number(n[0]),Number(n[1]),Number(n[2]),Number(n[3])]}}function L(a,e,r,s,l){if(a<=0||e<=0||r<=0||s<=0)return[1,1,0,0];if(l==="stretch")return[r/a,s/e,0,0];let n=Math.min(r/a,s/e);return l==="pixel-perfect"&&(n=Math.max(1,Math.floor(n))),[n,n,(r-a*n)/2,(s-e*n)/2]}async function W(a,e,r){const s=[];for(const[l,n]of[["webgpu",e],["webgl2",r]])if(!(a!=="auto"&&a!==l))try{const i=await n();if(i)return i}catch(i){s.push(String(i))}throw new Error("lit2d: no supported "+a+" backend"+(s.length?": "+s.join("; "):""))}const O={rgba8unorm:4,rg8unorm:2,r8unorm:1,rgba16float:8,rg16float:4,r16float:2,rgba32float:16,r32float:4,depth24plus:4,rg11b10ufloat:4};class q{constructor(e){__publicField(this,"live",new Map),__publicField(this,"closed",!1),__publicField(this,"bytes",0),__publicField(this,"driver"),this.driver=e}allocate(e,r){if(this.closed)throw new Error("lit2d: allocator disposed");const s=this.driver.facts;for(const i of[r.width,r.height])if(!Number.isSafeInteger(i)||i<1||i>s.maxTextureSize)throw new Error("lit2d: invalid target size for "+e);if(!Object.prototype.hasOwnProperty.call(O,r.format))throw new Error("lit2d: unknown target format");if(!r.sampledOnly&&r.format.includes("float")&&!s.floatTargets)throw new Error("lit2d: float render targets unavailable (flat tier only)");if(r.format==="rg11b10ufloat"&&!s.rg11b10Renderable)throw new Error("lit2d: rg11b10ufloat is not renderable; use rgba16float");const l=this.live.get(e);if(l&&l.width===r.width&&l.height===r.height&&l.format===r.format&&!!l.sampledOnly==!!r.sampledOnly)return l;const n=this.driver.createTarget(e,r);return this.release(e),this.live.set(e,n),this.bytes+=n.bytes,n}get(e){const r=this.live.get(e);if(!r)throw new Error("lit2d: unknown target "+e);return r}specs(){return Array.from(this.live.values(),e=>({name:e.name,width:e.width,height:e.height,format:e.format,...e.sampledOnly?{sampledOnly:!0}:{}}))}release(e){const r=this.live.get(e);r&&(this.live.delete(e),this.bytes-=r.bytes,r.destroy())}dispose(){for(const e of this.live.keys())this.release(e);this.closed=!0}}function I(a,e,r){const s=r&&(a<0||Object.is(a,-0))?1<<5+e:0,l=r?Math.abs(a):Math.max(0,a),n=2**e;if(Number.isNaN(l))return s|31*n|1;if(!Number.isFinite(l))return s|31*n;if(l===0)return s;function i(y){const A=Math.floor(y),b=y-A;return A+ +(b>.5||b===.5&&(A&1)===1)}const h=Math.floor(Math.log2(l));if(h<-14)return s|i(l*2**(14+e));const _=(h+14)*n+i(l*2**(e-h));return s|Math.min(31*n,_)}function H(a,e){if(a==="depth24plus")throw new Error("lit2d: depth24plus has no portable byte representation");const r=e.length/4,s=new Uint8Array(r*O[a]),l=new DataView(s.buffer),n=a.startsWith("rgba")?4:a.startsWith("rg")?2:1;for(let i=0;i<r;i++)if(a==="rg11b10ufloat"){const h=I(e[i*4],6,!1),_=I(e[i*4+1],6,!1),y=I(e[i*4+2],5,!1);l.setUint32(i*4,h|_<<11|y<<22,!0)}else for(let h=0;h<n;h++){const _=e[i*4+h],y=i*n+h;a.endsWith("16float")?l.setUint16(y*2,I(_,10,!0),!0):a.endsWith("32float")?l.setFloat32(y*4,_,!0):s[y]=_}return s}function z(a,e,r,s){const l=new ArrayBuffer(Math.max(16,a.uniformBlock.size)),n=new DataView(l);for(const i of a.uniformBlock.fields){const h=a.uniformBlock.defaults?.find(b=>b.name===i.name)?.values??[],_=i.name==="screenSize"?[r,s]:e[i.name]??h,y=typeof _=="number"?[_]:_,A=i.type==="mat3"?9:i.type==="mat4"?16:Number(i.type.match(/[234]$/)?.[0]??1);for(let b=0;b<(i.count||1);b++)for(let u=0;u<A;u++){const t=i.offset+b*(i.stride||i.size)+(i.type==="mat3"?Math.floor(u/3)*16+u%3*4:u*4),o=y[b*A+u]??0;i.type==="int"||i.type.startsWith("ivec")?n.setInt32(t,o,!0):i.type==="bool"||i.type==="uint"||i.type.startsWith("uvec")?n.setUint32(t,o,!0):n.setFloat32(t,o,!0)}}return l}function G(a,e){const r=a.layout;if(r.kind!=="screen")throw new Error("lit2d: expected a Selena screen material");if(r.textures.length>e.maxTextures)throw new Error("lit2d: material exceeds texture limit");if(r.textures.some(s=>s.dimension!=="2d"))throw new Error("lit2d: screen materials require 2D textures");if(r.wgsl.group!==0||r.textures.some(s=>s.wgsl.group!==0))throw new Error("lit2d: screen bindings must use group 0")}function V(a,e,r){if(a?.sampledOnly||a?.format==="depth24plus")throw new Error("lit2d: output is not a color target");if(Object.values(e).some(s=>s===a||s===r))throw new Error("lit2d: pass cannot sample its output");if(r&&(!a||r.format!=="depth24plus"||r.width!==a.width||r.height!==a.height))throw new Error("lit2d: incompatible depth target")}const X={present:{wgsl:`struct Uniforms {
  view : vec4<f32>,
  background : vec4<f32>,
  screenSize : vec2<f32>,
};
@group(0) @binding(0) var<uniform> u : Uniforms;

@group(0) @binding(1) var image : texture_2d<f32>;
@group(0) @binding(2) var imageSampler : sampler;

struct ScreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) v_uv           : vec2<f32>,
};

const _screenPositions = array<vec2<f32>, 3>(
  vec2<f32>(-1.0, -1.0),
  vec2<f32>( 3.0, -1.0),
  vec2<f32>(-1.0,  3.0),
);
const _screenUVs = array<vec2<f32>, 3>(
  vec2<f32>(0.0, 1.0),
  vec2<f32>(2.0, 1.0),
  vec2<f32>(0.0, -1.0),
);

@vertex fn vertexMain(@builtin(vertex_index) vi : u32) -> ScreenOutput {
  var out : ScreenOutput;
  out.position = vec4<f32>(_screenPositions[vi], 0.0, 1.0);
  out.v_uv     = _screenUVs[vi];
  return out;
}

struct ScreenInput {
  @location(0) v_uv : vec2<f32>,
};

@fragment fn fragmentMain(in : ScreenInput) -> @location(0) vec4<f32> {
  let p = (((in.v_uv * u.screenSize) - u.view.zw) / u.view.xy);
  let dims = vec2<f32>(textureDimensions(image));
  if (((((p.x < 0.0) || (p.y < 0.0)) || (p.x >= dims.x)) || (p.y >= dims.y))) {
    return u.background;
  }
  return textureLoad(image, vec2<i32>(i32(floor(p.x)), i32(floor(p.y))), 0);
}
`,vertex:`#version 300 es

out vec2 v_uv;

void main() {
  const vec2[3] positions = vec2[3](
    vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0)
  );
  const vec2[3] uvs = vec2[3](
    vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0)
  );
  v_uv = uvs[gl_VertexID];
  gl_Position = vec4(positions[gl_VertexID], -1.0, 1.0);
}
`,fragment:`#version 300 es
precision highp float;
precision highp int;
uniform vec4 view;
uniform vec4 background;
uniform vec2 screenSize;
in vec2 v_uv;
uniform sampler2D image;
out vec4 fragColor;

void main() {
  vec2 p = (((v_uv * screenSize) - view.zw) / view.xy);
  vec2 dims = vec2(textureSize(image, 0));
  if (((((p.x < 0.0) || (p.y < 0.0)) || (p.x >= dims.x)) || (p.y >= dims.y))) {
    fragColor = background; return;
  }
  fragColor = texelFetch(image, ivec2(int(floor(p.x)), int(floor(p.y))), 0);
}
`,layout:{schemaVersion:"selena.descriptor.v1",languageVersion:"selena.lang.v1",material:"LitPresent",kind:"screen",entryPoints:{vertex:"vertexMain",fragment:"fragmentMain"},uniformBlock:{size:48,fields:[{name:"view",type:"vec4",offset:0,size:16},{name:"background",type:"vec4",offset:16,size:16},{name:"screenSize",type:"vec2",offset:32,size:8,class:"context"}]},attributes:[],textures:[{name:"image",dimension:"2d",wgsl:{group:0,textureBinding:1,samplerBinding:2},gl:{uniform:"image",unit:0},metal:{texture:0,sampler:0},format:"rgba8unorm",sampleMode:"load"}],wgsl:{group:0,binding:0},metal:{buffer:0},context:["screenSize"],requires:{glTexSizeUniforms:["_texSize_image"]},pipeline:{blend:"opaque",depthTest:!1,depthWrite:!1}}},copy:{wgsl:`@group(0) @binding(1) var image : texture_2d<f32>;
@group(0) @binding(2) var imageSampler : sampler;

struct ScreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) v_uv           : vec2<f32>,
};

const _screenPositions = array<vec2<f32>, 3>(
  vec2<f32>(-1.0, -1.0),
  vec2<f32>( 3.0, -1.0),
  vec2<f32>(-1.0,  3.0),
);
const _screenUVs = array<vec2<f32>, 3>(
  vec2<f32>(0.0, 1.0),
  vec2<f32>(2.0, 1.0),
  vec2<f32>(0.0, -1.0),
);

@vertex fn vertexMain(@builtin(vertex_index) vi : u32) -> ScreenOutput {
  var out : ScreenOutput;
  out.position = vec4<f32>(_screenPositions[vi], 0.0, 1.0);
  out.v_uv     = _screenUVs[vi];
  return out;
}

struct ScreenInput {
  @location(0) v_uv : vec2<f32>,
};

@fragment fn fragmentMain(in : ScreenInput) -> @location(0) vec4<f32> {
  let p = floor((in.v_uv * vec2<f32>(textureDimensions(image))));
  return textureLoad(image, vec2<i32>(i32(p.x), i32(p.y)), 0);
}
`,vertex:`#version 300 es

out vec2 v_uv;

void main() {
  const vec2[3] positions = vec2[3](
    vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0)
  );
  const vec2[3] uvs = vec2[3](
    vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0)
  );
  v_uv = uvs[gl_VertexID];
  gl_Position = vec4(positions[gl_VertexID], -1.0, 1.0);
}
`,fragment:`#version 300 es
precision highp float;
precision highp int;
in vec2 v_uv;
uniform sampler2D image;
out vec4 fragColor;

void main() {
  vec2 p = floor((v_uv * vec2(textureSize(image, 0))));
  fragColor = texelFetch(image, ivec2(int(p.x), int(p.y)), 0);
}
`,layout:{schemaVersion:"selena.descriptor.v1",languageVersion:"selena.lang.v1",material:"LitCopy",kind:"screen",entryPoints:{vertex:"vertexMain",fragment:"fragmentMain"},uniformBlock:{size:0,fields:[]},attributes:[],textures:[{name:"image",dimension:"2d",wgsl:{group:0,textureBinding:1,samplerBinding:2},gl:{uniform:"image",unit:0},metal:{texture:0,sampler:0},format:"rgba8unorm",sampleMode:"load"}],wgsl:{group:0,binding:0},metal:{buffer:0},requires:{glTexSizeUniforms:["_texSize_image"]},pipeline:{blend:"opaque",depthTest:!1,depthWrite:!1}}},marker:{wgsl:`struct Uniforms {
  marker : vec2<f32>,
  ink : vec4<f32>,
  screenSize : vec2<f32>,
};
@group(0) @binding(0) var<uniform> u : Uniforms;

struct ScreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) v_uv           : vec2<f32>,
};

const _screenPositions = array<vec2<f32>, 3>(
  vec2<f32>(-1.0, -1.0),
  vec2<f32>( 3.0, -1.0),
  vec2<f32>(-1.0,  3.0),
);
const _screenUVs = array<vec2<f32>, 3>(
  vec2<f32>(0.0, 1.0),
  vec2<f32>(2.0, 1.0),
  vec2<f32>(0.0, -1.0),
);

@vertex fn vertexMain(@builtin(vertex_index) vi : u32) -> ScreenOutput {
  var out : ScreenOutput;
  out.position = vec4<f32>(_screenPositions[vi], 0.0, 1.0);
  out.v_uv     = _screenUVs[vi];
  return out;
}

struct ScreenInput {
  @location(0) v_uv : vec2<f32>,
};

@fragment fn fragmentMain(in : ScreenInput) -> @location(0) vec4<f32> {
  let p = floor((in.v_uv * u.screenSize));
  if (((p.x == u.marker.x) && (p.y == u.marker.y))) {
    return u.ink;
  }
  return vec4<f32>(0.0, 0.0, 0.0, 0.0);
}
`,vertex:`#version 300 es

out vec2 v_uv;

void main() {
  const vec2[3] positions = vec2[3](
    vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0)
  );
  const vec2[3] uvs = vec2[3](
    vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0)
  );
  v_uv = uvs[gl_VertexID];
  gl_Position = vec4(positions[gl_VertexID], -1.0, 1.0);
}
`,fragment:`#version 300 es
precision highp float;
precision highp int;
uniform vec2 marker;
uniform vec4 ink;
uniform vec2 screenSize;
in vec2 v_uv;
out vec4 fragColor;

void main() {
  vec2 p = floor((v_uv * screenSize));
  if (((p.x == marker.x) && (p.y == marker.y))) {
    fragColor = ink; return;
  }
  fragColor = vec4(0.0, 0.0, 0.0, 0.0);
}
`,layout:{schemaVersion:"selena.descriptor.v1",languageVersion:"selena.lang.v1",material:"LitMarker",kind:"screen",entryPoints:{vertex:"vertexMain",fragment:"fragmentMain"},uniformBlock:{size:48,fields:[{name:"marker",type:"vec2",offset:0,size:8},{name:"ink",type:"vec4",offset:16,size:16},{name:"screenSize",type:"vec2",offset:32,size:8,class:"context"}]},attributes:[],textures:[],wgsl:{group:0,binding:0},metal:{buffer:0},context:["screenSize"],pipeline:{blend:"opaque",depthTest:!1,depthWrite:!1}}}};async function j(a){const e=window,r=navigator.gpu;if(!r)return null;let s=null,l=!1;if(e.__gosx_scene3d_webgpu_probe_ready&&e.__gosx_scene3d_webgpu_probe){await e.__gosx_scene3d_webgpu_probe_ready();const t=e.__gosx_scene3d_webgpu_probe();t.ready&&t.device&&(s=t.device)}else{const t=await r.requestAdapter();t&&(s=await t.requestDevice(),l=!0)}if(!s)return null;const n=s,i=a.getContext("webgpu");if(!i)return l&&n.destroy(),null;const h=r.getPreferredCanvasFormat();try{i.configure({device:n,format:h,alphaMode:"premultiplied",usage:17})}catch(t){throw l&&n.destroy(),t}const _={backend:"webgpu",floatTargets:!0,maxTextureSize:n.limits.maxTextureDimension2D,maxTextures:n.limits.maxSampledTexturesPerShaderStage,rg11b10Renderable:n.features.has("rg11b10ufloat-renderable")},y=new Map,A=new Set;let b=!1;n.lost.then(t=>{b||a.dispatchEvent(new CustomEvent("gosx:lit2d:lost",{detail:{message:t.message}}))});function u(t,o,g){let d=y.get(t);d||(d=new Map,y.set(t,d));const m=o+":"+g,E=d.get(m);if(E)return E;const v=(async()=>{const c=t.layout,p=[];let w=null;c.uniformBlock.fields.length&&(w=n.createBuffer({size:Math.max(16,c.uniformBlock.size),usage:72}),A.add(w),p.push({binding:c.wgsl.binding,visibility:2,buffer:{type:"uniform"}}));const x=[];for(const P of c.textures){if(P.wgsl.group!==0)throw new Error("lit2d: screen bindings must use group 0");const N=P.sampleMode==="load";if(!N&&(P.format==="rgba32float"||P.format==="r32float")&&!n.features.has("float32-filterable"))throw new Error("lit2d: float32 texture filtering unavailable");p.push({binding:P.wgsl.textureBinding,visibility:2,texture:{sampleType:N?"unfilterable-float":"float"}}),p.push({binding:P.wgsl.samplerBinding,visibility:2,sampler:{type:N?"non-filtering":"filtering"}}),x.push(n.createSampler({minFilter:N?"nearest":"linear",magFilter:N?"nearest":"linear"}))}const S=n.createBindGroupLayout({entries:p}),f=n.createShaderModule({code:t.wgsl}),T=c.pipeline?.blend??"alpha",R=T==="opaque"?{}:{blend:{color:{operation:"add",srcFactor:T==="premultiplied"?"one":"src-alpha",dstFactor:T==="additive"?"one":"one-minus-src-alpha"},alpha:{operation:"add",srcFactor:"one",dstFactor:T==="additive"?"one":"one-minus-src-alpha"}}};return{pipeline:await n.createRenderPipelineAsync({layout:n.createPipelineLayout({bindGroupLayouts:[S]}),vertex:{module:f,entryPoint:c.entryPoints.vertex},fragment:{module:f,entryPoint:c.entryPoints.fragment,targets:[{format:o,...R}]},primitive:{topology:"triangle-list",cullMode:"none"},...g?{depthStencil:{format:"depth24plus",depthWriteEnabled:!!c.pipeline?.depthWrite,depthCompare:c.pipeline?.depthTest?"less-equal":"always"}}:{}}),buffer:w,samplers:x}})();return d.set(m,v),v}return{facts:_,createTarget(t,o){const g=o.format==="depth24plus"?20:7|(o.sampledOnly?0:16),d=n.createTexture({label:"lit2d/"+t,size:[o.width,o.height,1],format:o.format,usage:g});return{...o,name:t,texture:d,bytes:o.width*o.height*O[o.format],destroy(){d.destroy()}}},upload(t,o){if(!t.texture||o.byteLength!==t.bytes||t.format==="depth24plus")throw new Error("lit2d: invalid upload");n.queue.writeTexture({texture:t.texture},o,{bytesPerRow:t.width*O[t.format],rowsPerImage:t.height},{width:t.width,height:t.height})},async run(t,o,g,d={},m){if(G(t,_),b)throw new Error("lit2d: device disposed");V(o,g,m);const E=t.layout.pipeline;if((E?.depthTest||E?.depthWrite)&&!m?.texture)throw new Error("lit2d: screen pass requires a depth target");const v=await u(t,o?.format??h,!!m);if(b)throw new Error("lit2d: device disposed");const c=o?.width??a.width,p=o?.height??a.height,w=[];v.buffer&&(n.queue.writeBuffer(v.buffer,0,z(t.layout,d,c,p)),w.push({binding:t.layout.wgsl.binding,resource:{buffer:v.buffer}})),t.layout.textures.forEach((f,T)=>{const R=g[f.name];if(!R?.texture)throw new Error("lit2d: missing texture "+f.name);w.push({binding:f.wgsl.textureBinding,resource:R.texture.createView()}),w.push({binding:f.wgsl.samplerBinding,resource:v.samplers[T]})});const x=n.createCommandEncoder(),S=x.beginRenderPass({colorAttachments:[{view:(o?.texture??i.getCurrentTexture()).createView(),loadOp:"load",storeOp:"store"}],...m?.texture?{depthStencilAttachment:{view:m.texture.createView(),depthLoadOp:m.depthInitialized?"load":"clear",depthClearValue:1,depthStoreOp:"store"}}:{}});S.setPipeline(v.pipeline),S.setBindGroup(0,n.createBindGroup({layout:v.pipeline.getBindGroupLayout(0),entries:w})),S.draw(3),S.end(),n.queue.submit([x.finish()]),m&&(m.depthInitialized=!0)},async capture(t){if(t?.format==="depth24plus")throw new Error("lit2d: depth24plus has no portable byte representation");const o=t?.width??a.width,g=t?.height??a.height,d=o*(t?O[t.format]:4),m=Math.ceil(d/256)*256,E=n.createBuffer({size:m*g,usage:9});try{const v=n.createCommandEncoder();v.copyTextureToBuffer({texture:t?.texture??i.getCurrentTexture()},{buffer:E,bytesPerRow:m,rowsPerImage:g},{width:o,height:g}),n.queue.submit([v.finish()]),await E.mapAsync(1);const c=new Uint8Array(E.getMappedRange()),p=new Uint8Array(d*g),w=!t&&h.startsWith("bgra");for(let x=0;x<g;x++){const S=c.subarray(x*m,x*m+d);if(p.set(S,x*d),w)for(let f=x*o*4;f<(x+1)*o*4;f+=4){const T=p[f];p[f]=p[f+2],p[f+2]=T}}return E.unmap(),p}finally{E.destroy()}},dispose(){b=!0;for(const t of A)t.destroy();A.clear(),y.clear(),i.unconfigure(),l&&n.destroy()}}}function Y(a){const e=a.getContext("webgl2",{alpha:!0,premultipliedAlpha:!1,antialias:!1,preserveDrawingBuffer:!0});if(!e)return null;const r=!!e.getExtension("EXT_color_buffer_float"),s=r||!!e.getExtension("EXT_color_buffer_half_float"),l=!!e.getExtension("OES_texture_float_linear"),n={backend:"webgl2",floatTargets:s,maxTextureSize:Number(e.getParameter(e.MAX_TEXTURE_SIZE)),maxTextures:Number(e.getParameter(e.MAX_TEXTURE_IMAGE_UNITS)),rg11b10Renderable:r},i=new Map,h=e.createSampler(),_=e.createSampler();if(!h||!_)throw e.deleteSampler(h),e.deleteSampler(_),new Error("lit2d: sampler allocation failed");for(const[u,t]of[[h,e.NEAREST],[_,e.LINEAR]])e.samplerParameteri(u,e.TEXTURE_MIN_FILTER,t),e.samplerParameteri(u,e.TEXTURE_MAG_FILTER,t),e.samplerParameteri(u,e.TEXTURE_WRAP_S,e.CLAMP_TO_EDGE),e.samplerParameteri(u,e.TEXTURE_WRAP_T,e.CLAMP_TO_EDGE);const y={rgba8unorm:[e.RGBA8,e.RGBA,e.UNSIGNED_BYTE],rg8unorm:[e.RG8,e.RG,e.UNSIGNED_BYTE],r8unorm:[e.R8,e.RED,e.UNSIGNED_BYTE],rgba16float:[e.RGBA16F,e.RGBA,e.HALF_FLOAT],rg16float:[e.RG16F,e.RG,e.HALF_FLOAT],r16float:[e.R16F,e.RED,e.HALF_FLOAT],rgba32float:[e.RGBA32F,e.RGBA,e.FLOAT],r32float:[e.R32F,e.RED,e.FLOAT],depth24plus:[e.DEPTH_COMPONENT24,e.DEPTH_COMPONENT,e.UNSIGNED_INT],rg11b10ufloat:[e.R11F_G11F_B10F,e.RGB,e.UNSIGNED_INT_10F_11F_11F_REV]};function A(u,t){const o=e.createShader(u);if(!o)throw new Error("lit2d: shader allocation failed");if(e.shaderSource(o,t),e.compileShader(o),!e.getShaderParameter(o,e.COMPILE_STATUS)){const g=e.getShaderInfoLog(o);throw e.deleteShader(o),new Error("lit2d: "+g)}return o}function b(u,t){let o=i.get(u);o||(o=new Map,i.set(u,o));const g=o.get(t);if(g)return g;const d=t?u.vertex.replace(/}\s*$/,`  gl_Position.y = -gl_Position.y;
}
`):u.vertex,m=A(e.VERTEX_SHADER,d);let E;try{E=A(e.FRAGMENT_SHADER,u.fragment)}catch(c){throw e.deleteShader(m),c}const v=e.createProgram();if(!v)throw e.deleteShader(m),e.deleteShader(E),new Error("lit2d: program allocation failed");if(e.attachShader(v,m),e.attachShader(v,E),e.linkProgram(v),e.deleteShader(m),e.deleteShader(E),!e.getProgramParameter(v,e.LINK_STATUS)){const c=e.getProgramInfoLog(v);throw e.deleteProgram(v),new Error("lit2d: "+c)}return o.set(t,v),v}return{facts:n,createTarget(u,t){const o=e.createTexture();if(!o)throw new Error("lit2d: texture allocation failed");let g=null;try{if(e.bindTexture(e.TEXTURE_2D,o),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,e.NEAREST),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,e.NEAREST),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_S,e.CLAMP_TO_EDGE),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_T,e.CLAMP_TO_EDGE),e.texStorage2D(e.TEXTURE_2D,1,y[t.format][0],t.width,t.height),e.getError()!==e.NO_ERROR)throw new Error("lit2d: texture storage allocation failed for "+u);if(!t.sampledOnly){if(g=e.createFramebuffer(),!g)throw new Error("lit2d: framebuffer allocation failed");e.bindFramebuffer(e.FRAMEBUFFER,g);const d=t.format==="depth24plus"?e.DEPTH_ATTACHMENT:e.COLOR_ATTACHMENT0;if(e.framebufferTexture2D(e.FRAMEBUFFER,d,e.TEXTURE_2D,o,0),t.format==="depth24plus"&&(e.drawBuffers([e.NONE]),e.readBuffer(e.NONE)),e.checkFramebufferStatus(e.FRAMEBUFFER)!==e.FRAMEBUFFER_COMPLETE)throw new Error("lit2d: incomplete target "+u)}return{...t,name:u,bytes:t.width*t.height*O[t.format],glTexture:o,...g?{framebuffer:g}:{},destroy(){e.deleteTexture(o),e.deleteFramebuffer(g)}}}catch(d){throw e.deleteTexture(o),e.deleteFramebuffer(g),d}finally{e.bindFramebuffer(e.FRAMEBUFFER,null)}},upload(u,t){if(!u.glTexture||t.byteLength!==u.bytes||u.format==="depth24plus")throw new Error("lit2d: invalid upload");const[,o,g]=y[u.format];e.bindTexture(e.TEXTURE_2D,u.glTexture),e.pixelStorei(e.UNPACK_ALIGNMENT,1),e.pixelStorei(e.UNPACK_FLIP_Y_WEBGL,!1);const d=g===e.FLOAT?new Float32Array(t.slice().buffer):g===e.HALF_FLOAT?new Uint16Array(t.slice().buffer):g===e.UNSIGNED_INT_10F_11F_11F_REV?new Uint32Array(t.slice().buffer):t;e.texSubImage2D(e.TEXTURE_2D,0,0,0,u.width,u.height,o,g,d)},async run(u,t,o,g={},d){G(u,n),V(t,o,d);const m=u.layout.pipeline;if((m?.depthTest||m?.depthWrite)&&!d)throw new Error("lit2d: screen pass requires a depth target");const E=b(u,!!t),v=t?.width??a.width,c=t?.height??a.height;e.bindFramebuffer(e.FRAMEBUFFER,t?.framebuffer??null),t&&e.framebufferTexture2D(e.FRAMEBUFFER,e.DEPTH_ATTACHMENT,e.TEXTURE_2D,d?.glTexture??null,0),e.viewport(0,0,v,c),e.disable(e.SCISSOR_TEST),e.disable(e.CULL_FACE),e.disable(e.DITHER),e.depthMask(!!m?.depthWrite),m?.depthTest?(e.enable(e.DEPTH_TEST),e.depthFunc(e.LEQUAL)):e.disable(e.DEPTH_TEST),d&&!d.depthInitialized&&(e.depthMask(!0),e.clearDepth(1),e.clear(e.DEPTH_BUFFER_BIT),e.depthMask(!!m?.depthWrite),d.depthInitialized=!0);const p=m?.blend??"alpha";p==="opaque"?e.disable(e.BLEND):(e.enable(e.BLEND),e.blendEquation(e.FUNC_ADD),e.blendFuncSeparate(p==="premultiplied"?e.ONE:e.SRC_ALPHA,p==="additive"?e.ONE:e.ONE_MINUS_SRC_ALPHA,e.ONE,p==="additive"?e.ONE:e.ONE_MINUS_SRC_ALPHA)),e.useProgram(E);const w=z(u.layout,g,v,c),x=new DataView(w);for(const f of u.layout.uniformBlock.fields){const T=e.getUniformLocation(E,f.name);if(T===null)continue;const R=f.type==="mat3"?9:f.type==="mat4"?16:Number(f.type.match(/[234]$/)?.[0]??1),U=[],P=f.type==="int"||f.type==="bool"||f.type.startsWith("ivec"),N=f.type==="uint"||f.type.startsWith("uvec");for(let B=0;B<(f.count||1);B++)for(let D=0;D<R;D++){const C=f.offset+B*(f.stride||f.size)+(f.type==="mat3"?Math.floor(D/3)*16+D%3*4:D*4);U.push(P?x.getInt32(C,!0):N?x.getUint32(C,!0):x.getFloat32(C,!0))}f.type==="mat3"?e.uniformMatrix3fv(T,!1,U):f.type==="mat4"?e.uniformMatrix4fv(T,!1,U):N?[e.uniform1uiv,e.uniform2uiv,e.uniform3uiv,e.uniform4uiv][R-1].call(e,T,U):P?[e.uniform1iv,e.uniform2iv,e.uniform3iv,e.uniform4iv][R-1].call(e,T,U):[e.uniform1fv,e.uniform2fv,e.uniform3fv,e.uniform4fv][R-1].call(e,T,U)}for(const f of u.layout.textures){const T=o[f.name];if(!T?.glTexture)throw new Error("lit2d: missing texture "+f.name);if(f.sampleMode!=="load"&&T.format.endsWith("32float")&&!l)throw new Error("lit2d: float32 texture filtering unavailable");e.activeTexture(e.TEXTURE0+f.gl.unit),e.bindTexture(e.TEXTURE_2D,T.glTexture),e.bindSampler(f.gl.unit,f.sampleMode==="load"?h:_),e.uniform1i(e.getUniformLocation(E,f.gl.uniform),f.gl.unit)}e.drawArrays(e.TRIANGLES,0,3);const S=e.getError();if(S!==e.NO_ERROR)throw new Error("lit2d: WebGL2 draw error "+S)},async capture(u){if(u&&(!u.framebuffer||u.format==="depth24plus"))throw new Error("lit2d: capture requires a color render target");const t=u?.width??a.width,o=u?.height??a.height,g=!!u?.format.includes("float"),d=g?new Float32Array(t*o*4):new Uint8Array(t*o*4);if(e.bindFramebuffer(e.FRAMEBUFFER,u?.framebuffer??null),e.pixelStorei(e.PACK_ALIGNMENT,1),e.readPixels(0,0,t,o,e.RGBA,g?e.FLOAT:e.UNSIGNED_BYTE,d),e.getError()!==e.NO_ERROR)throw new Error("lit2d: WebGL2 readback failed");if(u)return H(u.format,d);const m=new Uint8Array(d.length),E=t*4;for(let v=0;v<o;v++)m.set(d.subarray(v*E,(v+1)*E),(o-v-1)*E);return m},dispose(){for(const u of i.values())for(const t of u.values())e.deleteProgram(t);i.clear(),e.deleteSampler(h),e.deleteSampler(_)}}}const k=new Map;function K(a){const e=X[a];if(!e)throw new Error("lit2d: unknown screen material "+a);return e}async function $(a,e){if(a.thread==="worker")throw new Error("lit2d: main-thread engines only");const r=M(a.litSurface),s=Array.from(e.childNodes);let l,n,i,h=!1,_="image",y,A=Promise.resolve();const b={status:"preparing"};async function u(){const c=async w=>{const x=document.createElement("canvas");x.width=r.width,x.height=r.height;const S=w==="webgpu"?await j(x):Y(x);if(!S)return null;if(r.width>S.facts.maxTextureSize||r.height>S.facts.maxTextureSize)throw S.dispose(),new Error("lit2d: surface exceeds device texture limit");return{canvas:x,driver:S}},p=await W(r.backend,()=>c("webgpu"),()=>c("webgl2"));if(h)throw p.driver.dispose(),new Error("lit2d: mount disposed");l=p.canvas,n=p.driver,i=new q(n);try{i.allocate("image",{width:r.width,height:r.height,format:"rgba8unorm"})}catch(w){throw i.dispose(),n.dispose(),w}l.style.cssText="display:block;width:100%;height:100%;image-rendering:pixelated",l.setAttribute("data-gosx-lit2d","true"),l.addEventListener("webglcontextlost",E),l.addEventListener("gosx:lit2d:lost",E)}function t(){if(h||b.status!=="ready")throw new Error("lit2d: surface "+b.status)}function o(c){const p=A.then(()=>(t(),c()));return A=p.catch(()=>{}),p}function g(){const c=window.devicePixelRatio||1,p=Math.max(1,Math.round((e.clientWidth||r.width)*c)),w=Math.max(1,Math.round((e.clientHeight||r.height)*c));if(p>n.facts.maxTextureSize||w>n.facts.maxTextureSize)throw new Error("lit2d: display exceeds device texture limit");l.width!==p&&(l.width=p),l.height!==w&&(l.height=w)}async function d(c){g();const p=i.get(c);await n.run(K("present"),null,{image:p},{view:L(p.width,p.height,l.width,l.height,r.scaling),background:r.clearColor.map(w=>w/255)}),_=c}function m(){e.replaceChildren(l),e.setAttribute("data-gosx-lit2d-mounted","true"),e.setAttribute("data-gosx-lit2d-backend",n.facts.backend),e.setAttribute("data-gosx-lit2d-status",b.status)}function E(c){if(c.preventDefault(),h||b.status!=="ready")return;b.status="lost",e.setAttribute("data-gosx-lit2d-status","lost");const p=i.specs();A=A.catch(()=>{}).then(async()=>{if(!h){i.dispose(),n.dispose();try{await u();for(const w of p)i.allocate(w.name,w);b.status="ready",m(),e.dispatchEvent(new CustomEvent("gosx:lit2d:restored",{detail:{resend:!0,surface:b.handle}}))}catch(w){b.status="failed",e.replaceChildren(...s),e.removeAttribute("data-gosx-lit2d-mounted"),e.setAttribute("data-gosx-lit2d-status","failed"),e.dispatchEvent(new CustomEvent("gosx:lit2d:error",{detail:{message:String(w)}}))}}})}await u(),b.status="ready";const v={get canvas(){return l},config:r,get facts(){return n.facts},get targets(){return i},materials:X,upload(c,p="image"){const w=c.slice();return o(async()=>{n.upload(i.get(p),w)})},pass(c,p,w={},x={},S){return o(async()=>{const f={};for(const[T,R]of Object.entries(w))f[T]=i.get(R);await n.run(c,i.get(p),f,x,S===void 0?void 0:i.get(S))})},present(c="image"){return o(()=>d(c))},capture(c){return o(async()=>c===void 0?(await d(_),n.capture(null)):n.capture(i.get(c)))},dispose(){h||(h=!0,b.status="disposed",y?.disconnect(),i.dispose(),n.dispose(),l.removeEventListener("webglcontextlost",E),l.removeEventListener("gosx:lit2d:lost",E),l.remove(),k.delete(a.id),e.removeAttribute("data-gosx-lit2d-mounted"),e.removeAttribute("data-gosx-lit2d-backend"),e.removeAttribute("data-gosx-lit2d-status"),e.childNodes.length||e.replaceChildren(...s))}};return b.handle=v,k.set(a.id,b),m(),typeof ResizeObserver=="function"&&(y=new ResizeObserver(()=>{!h&&b.status==="ready"&&o(()=>d(_)).catch(c=>e.dispatchEvent(new CustomEvent("gosx:lit2d:error",{detail:String(c)})))}),y.observe(e)),v}F("lit2d",()=>{const a=window,e=a.__gosx_prepare_engine_surface;return a.__gosx_prepare_engine_surface=async(r,s)=>{if(!r.litSurface){if(r.capabilities?.includes("lit-surface"))throw new Error("lit2d: missing surface config");return e?.(r,s)}if(!s)throw new Error("lit2d: missing mount");try{return await $(r,s)}catch(l){throw s.setAttribute("data-gosx-lit2d-status","failed"),l}},a.__gosx_lit2d_debug={surfaces:()=>Array.from(k.keys()),inspect(r){const s=k.get(r);if(!s)throw new Error("lit2d: unknown surface "+r);return{facts:s.handle.facts,config:s.handle.config,gpuBytes:s.handle.targets.bytes,status:s.status}},async capture(r,s){const l=k.get(r);if(!l)throw new Error("lit2d: unknown surface "+r);return Array.from(await l.handle.capture(s))}},{}})})();
/*! pixelcore https://github.com/xikhar/pixelcore commit 0f429331b51c02bf42aece0c371ec30704129adc.
MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md. */

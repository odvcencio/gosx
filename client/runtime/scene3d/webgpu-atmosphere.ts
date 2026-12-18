// BEGIN SELENA CLOUDS: generated from scene/clouds.sel; do not edit.
const SCENE_CLOUD_LIBRARY_WGSL = "fn gosxCloudSurface(ray:vec3f,eye:vec3f,settings:vec4f,drift:vec4f,ambient:vec3f,sunLight:vec3f,sun:vec3f,horizon:vec3f)->vec4f {\nlet origin = (eye + vec3<f32>(0.0, 6371000.0, 0.0));\n  let b = dot(origin, ray);\n  let radius = (6371000.0 + settings.y);\n  let t = max((sqrt(max(fma(radius, radius, fma(b, b, (-dot(origin, origin)))), 0.0)) - b), 0.0);\n  var p : vec2<f32> = (((eye.xz + (ray.xz * t)) - (drift.xy * drift.z)) / settings.z);\n  var footprint : f32 = length(fwidth(p));\n  var density : f32 = 0.0;\n  var weight : f32 = 0.52;\n  var total : f32 = 0.0;\n  for (var i : i32 = 0i; (i < 5i); i = (i + 1i)) {\n    if ((f32(i) >= drift.w)) {\n      break;\n    }\n    if ((footprint >= 1.0)) {\n      density = fma(weight, 0.5, density);\n      total = (total + weight);\n      p = ((p * 2.03) + vec2<f32>(17.1, 9.2));\n      footprint = (footprint * 2.03);\n      weight = (weight * 0.5);\n      continue;\n    }\n    let filtered = (1.0 - smoothstep(0.3, 1.0, footprint));\n    let q = floor(p);\n    let f = fract(p);\n    let blend = ((f * f) * (3.0 - (2.0 * f)));\n    let selenaLib1 = fract((q * vec2<f32>(0.1031, 0.103)));\n    let selenaLib2 = (selenaLib1 + dot(selenaLib1, (selenaLib1.yx + 33.33)));\n    let selenaLib3 = fract(((selenaLib2.x + selenaLib2.y) * selenaLib2.x));\n    let selenaLib4 = (q + vec2<f32>(1.0, 0.0));\n    let selenaLib5 = fract((selenaLib4 * vec2<f32>(0.1031, 0.103)));\n    let selenaLib6 = (selenaLib5 + dot(selenaLib5, (selenaLib5.yx + 33.33)));\n    let selenaLib7 = fract(((selenaLib6.x + selenaLib6.y) * selenaLib6.x));\n    let selenaLib8 = (q + vec2<f32>(0.0, 1.0));\n    let selenaLib9 = fract((selenaLib8 * vec2<f32>(0.1031, 0.103)));\n    let selenaLib10 = (selenaLib9 + dot(selenaLib9, (selenaLib9.yx + 33.33)));\n    let selenaLib11 = fract(((selenaLib10.x + selenaLib10.y) * selenaLib10.x));\n    let selenaLib12 = (q + vec2<f32>(1.0, 1.0));\n    let selenaLib13 = fract((selenaLib12 * vec2<f32>(0.1031, 0.103)));\n    let selenaLib14 = (selenaLib13 + dot(selenaLib13, (selenaLib13.yx + 33.33)));\n    let selenaLib15 = fract(((selenaLib14.x + selenaLib14.y) * selenaLib14.x));\n    density = fma(weight, mix(0.5, mix(mix(selenaLib3, selenaLib7, blend.x), mix(selenaLib11, selenaLib15, blend.x), blend.y), filtered), density);\n    total = (total + weight);\n    p = ((p * 2.03) + vec2<f32>(17.1, 9.2));\n    footprint = (footprint * 2.03);\n    weight = (weight * 0.5);\n  }\n  let threshold = (1.0 - settings.x);\n  let shape = (smoothstep((threshold - 0.12), (threshold + 0.18), (density / max(total, 0.1))) * smoothstep(0.0, 0.025, settings.x));\n  let tau = (shape * 3.5);\n  let beer = exp((-tau));\n  let powder = (1.0 - exp(((-tau) * 2.0)));\n  let silver = (((pow(max(dot(ray, sun), 0.0), 32.0) * exp(((-tau) * 0.7))) * (1.0 - beer)) * 2.2);\n  let lighting = ((ambient * fma(0.4, beer, 0.45)) + ((sunLight * fma(0.35, powder, silver)) * smoothstep(-0.04, 0.03, sun.y)));\n  let color = mix(lighting, horizon, (1.0 - exp(((-t) * 0.000015384615384615384))));\n  let alpha = (((1.0 - beer) * settings.w) * smoothstep(-0.005, 0.025, ray.y));\n  return vec4<f32>((color * alpha), alpha);\n}\n";
// END SELENA CLOUDS
// Living daylight sky overlay, drawn before opaque geometry.
const SCENE_CLOUD_WGSL = SCENE_CLOUD_LIBRARY_WGSL + [
 "fn gosxVolumeNoise(p:vec2f)->f32 { let i=floor(p); let f=fract(p); let u=f*f*(3.0-2.0*f); let a=fract(sin(dot(i,vec2f(127.1,311.7)))*43758.5453); let b=fract(sin(dot(i+vec2f(1.0,0.0),vec2f(127.1,311.7)))*43758.5453); let c=fract(sin(dot(i+vec2f(0.0,1.0),vec2f(127.1,311.7)))*43758.5453); let d=fract(sin(dot(i+vec2f(1.0,1.0),vec2f(127.1,311.7)))*43758.5453); return mix(mix(a,b,u.x),mix(c,d,u.x),u.y); } fn gosxVolumetricCloud(ray:vec3f,eye:vec3f,settings:vec4f,drift:vec4f,ambient:vec3f,sunLight:vec3f,sun:vec3f)->vec4f { if(ray.y<=0.025||settings.x<=0.0){return vec4f(0.0);} let start=max(0.0,(settings.y-eye.y)/max(ray.y,0.025)); let span=min(12000.0,6000.0/max(ray.y,0.15)); let steps=select(6,select(10,14,drift.w>=4.0),drift.w>=2.0); var tau=0.0; var light=vec3f(0.0); for(var i=0;i<14;i++){if(i>=steps){break;} let f=(f32(i)+fract(sin(dot(eye.xz+ray.xz*start,vec2f(12.9898,78.233)))*43758.5453))/f32(steps); let pos=eye+ray*(start+span*f); let p=(pos.xz-drift.xy*drift.z)/max(settings.z,1.0); let n=gosxVolumeNoise(p)*0.57+gosxVolumeNoise(p*2.03+17.1)*0.29+gosxVolumeNoise(p*4.11+9.2)*0.14; let shape=smoothstep(1.0-settings.x-0.18,1.0-settings.x+0.13,n)*smoothstep(0.0,0.12,f)*(1.0-smoothstep(0.75,1.0,f)); var shadow=0.0; for(var k=1;k<=3;k++){let sp=p+sun.xz*(f32(k)*0.045); shadow+=smoothstep(1.0-settings.x-0.16,1.0-settings.x+0.12,gosxVolumeNoise(sp));} let mu=dot(ray,-sun); let phase=0.78*(1.0-0.78*0.78)/(12.56637*pow(max(1.0+0.78*0.78-2.0*0.78*mu,0.02),1.5))+0.22*(1.0-0.28*0.28)/(12.56637*pow(max(1.0+0.28*0.28+2.0*0.28*mu,0.02),1.5)); let stepTau=shape*span/f32(steps)*0.00035; let trans=exp(-tau); let powder=1.0-exp(-2.0*stepTau); let altitude=smoothstep(0.0,1.0,f); let tint=mix(vec3f(0.48,0.61,0.78),vec3f(1.0,0.83,0.65),altitude); light+=trans*shape*(ambient*tint+sunLight*tint*exp(-shadow*0.7)*(phase+powder)); tau+=stepTau;} let alpha=1.0-exp(-tau); return vec4f(light*alpha/max(tau,0.001),alpha); }",
 "fn gosxClouds(ray:vec3f,eye:vec3f,settings:vec4f,drift:vec4f,ambient:vec3f,sunLight:vec3f,sun:vec3f)->vec4f {",
 " let horizon=gosxPhysicalSky(normalize(vec3f(ray.x,0.025,ray.z)),cloud.p[7],cloud.p[8],vec4f(cloud.p[9].xyz,2.0),cloud.p[10].x,cloud.p[10].yzw)*cloud.p[3].w;",
 " return gosxCloudSurface(ray,eye,settings,drift,ambient,sunLight,sun,horizon); }"
].join("\n");
const SCENE_CLOUD_SHADER_WGSL = [
 "struct Cloud { p: array<vec4f,16> }; @group(0) @binding(0) var<uniform> cloud: Cloud;",
 "struct Out { @builtin(position) position: vec4f, @location(0) ndc: vec2f };",
 "@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> Out {",
 " let p=vec2f(f32((i<<1u)&2u),f32(i&2u))*2.0-1.0; var o: Out; o.position=vec4f(p,1,1);o.ndc=p;return o; }",
 WGSL_ENCODE_SRGB, "//SKY", "//CLOUD",
 "@fragment fn fragmentMain(in: Out) -> @location(0) vec4f {",
 " let ray=normalize(cloud.p[2].xyz+cloud.p[0].xyz*in.ndc.x*cloud.p[0].w+cloud.p[1].xyz*in.ndc.y*cloud.p[1].w);",
 " var c=gosxClouds(ray,cloud.p[13].xyz,cloud.p[11],cloud.p[12],cloud.p[14].xyz,cloud.p[15].xyz,cloud.p[9].xyz); let v=gosxVolumetricCloud(ray,cloud.p[13].xyz,cloud.p[11],cloud.p[12],cloud.p[14].xyz,cloud.p[15].xyz,cloud.p[9].xyz); c=vec4f(v.rgb+c.rgb*(1.0-v.a),v.a+c.a*(1.0-v.a));",
 " if(cloud.p[6].x==0.0) {c=vec4f(gosxEncodeSRGB(c.rgb/max(c.a,1e-5))*c.a,c.a);} return c; }",
].join("\n");
function createSceneCloudWebGPU(device: any) {
 const data=new Float32Array(64),buffer=device.createBuffer({label:"gosx-clouds",size:256,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
 const layout=device.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}}]});
 const pipelineLayout=device.createPipelineLayout({bindGroupLayouts:[layout]});
 const module=device.createShaderModule({label:"gosx-clouds",code:SCENE_CLOUD_SHADER_WGSL.replace("//SKY",sceneSkyPhysicalSource("wgsl")).replace("//CLOUD",SCENE_CLOUD_WGSL)});
 const group=device.createBindGroup({layout,entries:[{binding:0,resource:{buffer}}]}),pipelines=new Map();
 return {draw:function(pass: any,opts: any){
   sceneCloudUniformData(opts,data);device.queue.writeBuffer(buffer,0,data);
   const key=opts.format+":"+opts.samples;let pipeline=pipelines.get(key);
   if(!pipeline){const blend={srcFactor:"one",dstFactor:"one-minus-src-alpha",operation:"add"};
     pipeline=wgpuCreateValidatedPipeline(device, "render", {label:"gosx-clouds",layout:pipelineLayout,vertex:{module,entryPoint:"vertexMain"},
       fragment:{module,entryPoint:"fragmentMain",targets:[{format:opts.format,blend:{color:blend,alpha:blend}}]},
       multisample:{count:opts.samples},depthStencil:{format:"depth24plus",depthWriteEnabled:false,depthCompare:"always"}});pipelines.set(key,pipeline);}
   pass.setPipeline(wgpuRequirePipeline(pipeline));pass.setBindGroup(0,group);pass.draw(3);
 },dispose:function(){buffer.destroy();pipelines.clear();}};
}
function sceneWebGPUCloudsEnabled(environment: any,meta: any) {
 const sky=environment && environment.sky,config=sky && sceneSkyClouds(sky.clouds);
 return Boolean(config && sky.mode==="physical" && config.coverage>0 && sceneAtmosphereQuality(meta).clouds);
}
function sceneCloudWebGPUDraw(resources: any,device: any,pass: any,opts: any) {
 if(!sceneWebGPUCloudsEnabled(opts.environment,opts.meta)){
   if(resources.clouds)resources.clouds.dispose();resources.clouds=null;return;
 }
 if(!resources.clouds)resources.clouds=createSceneCloudWebGPU(device);
 resources.clouds.draw(pass,opts);
}

function sceneOceanCloudWGSL() {
  return "struct Cloud { p: array<vec4f,16> }; @group(0) @binding(3) var<uniform> cloud: Cloud;\n"+SCENE_CLOUD_WGSL;
}

const SCENE_ATMOSPHERE_WGSL_COMMON = [
 "fn atmosphereHash(p: vec2f) -> f32 { return fract(52.9829189*fract(dot(p,vec2f(0.06711056,0.00583715)))); }",
 "fn atmosphereWorld(uv: vec2f,depth: f32) -> vec3f {",
 " let p=mat4x4f(atmo.p[0],atmo.p[1],atmo.p[2],atmo.p[3])*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),depth,1.0); return p.xyz/p.w;",
 "}"
].join("\n");

const SCENE_ATMOSPHERE_WGSL_HAZE = [
 "let depth=atmosphereDepth(uv);",
 " if(depth<0.999999) {",
 "  let world=atmosphereWorld(uv,depth);let delta=world-atmo.p[4].xyz;",
 "  let distance=length(delta);let ray=delta/max(distance,1e-4);",
 "  let h=clamp(atmo.p[5].y*delta.y,-40.0,40.0);",
 "  var integral=1.0-h*0.5;if(abs(h)>=0.001){integral=(1.0-exp(-h))/h;}",
 "  let optical=atmo.p[5].x*distance*exp(-atmo.p[5].y*max(atmo.p[4].y,0.0))*integral;",
 "  let transmittance=exp(-min(optical,40.0));",
 "  let horizon=gosxPhysicalSky(normalize(vec3f(ray.x,0.025,ray.z)),atmo.p[6],atmo.p[7],vec4f(atmo.p[8].xyz,2.0),atmo.p[9].x,atmo.p[15].xyz)*atmo.p[12].z*(1.0-0.85*atmo.p[10].w);",
 "  let mu=max(dot(ray,atmo.p[9].yzw),0.0);let forward=pow(mu,12.0)*atmo.p[5].z;",
 "  let scatter=mix(horizon,atmo.p[14].xyz*0.7,forward);",
 "  color=mix(scatter,color,transmittance);",
 "  color+=vec3f(atmosphereHash(position.xy)-0.5)*(1.0-transmittance)/1024.0;",
 " }"
].join("\n");

const SCENE_ATMOSPHERE_WGSL_RAYS = [
 "var shafts=vec3f(0.0);",
 " if(atmo.p[10].z>0.5 && atmo.p[11].x>0.0) {",
 "  let stepUV=(uv-atmo.p[10].xy)*atmo.p[11].z/max(atmo.p[11].w,1.0);",
 "  var sampleUV=uv-stepUV*(0.5+atmosphereHash(position.xy)*0.25);",
 "  var weight=1.0;var sum=0.0;var normalization=0.0;",
 "  for(var i=0;i<64;i++) {",
 "   if(f32(i)>=atmo.p[11].w){break;}",
 "   var mask=0.0;",
 "   if(all(sampleUV>vec2f(0.0)) && all(sampleUV<vec2f(1.0))) {",
 "    let visible=select(0.0,1.0,atmosphereDepth(sampleUV)>=0.999999);",
 "    let r=sampleUV-atmo.p[10].xy;mask=visible*exp(-dot(r,r)/0.012);",
 "   }",
 "   sum+=mask*weight;normalization+=weight;weight*=atmo.p[11].y;sampleUV-=stepUV;",
 "  }",
 "  let lowSun=1.0-smoothstep(0.15,0.8,atmo.p[8].y);",
 "  shafts=atmo.p[14].xyz*atmo.p[11].x*sum/max(normalization,1e-3)*(0.15+0.85*lowSun);",
 " }",
 " color+=shafts;"
].join("\n");

const SCENE_ATMOSPHERE_WGSL_GRAIN = [
 "let grain=(atmosphereHash(position.xy)-0.5)*atmo.p[12].y;",
 " color=max(color+grain*(0.4+0.6*sqrt(max(dot(color,vec3f(0.2126,0.7152,0.0722)),0.0))),vec3f(0.0));"
].join("\n");
function sceneAtmospherePostWGSL(effect: any,samples: number,rayOnly: any) {
 const needsDepth=rayOnly || effect.haze;
 const depth=needsDepth?`@group(0) @binding(3) var sceneDepth: ${samples>1?"texture_depth_multisampled_2d":"texture_depth_2d"};
fn atmosphereDepth(uv: vec2f) -> f32 {
 let size=textureDimensions(sceneDepth);let p=clamp(vec2i(uv*vec2f(size)),vec2i(0),vec2i(size)-1);var d=1.0;
 ${samples>1?`for(var i=0;i<${samples};i++){d=min(d,textureLoad(sceneDepth,p,i));}`:"d=textureLoad(sceneDepth,p,0);"}return d;
}`:"";
 return [
   "struct Atmosphere { p: array<vec4f,16> }; @group(0) @binding(2) var<uniform> atmo: Atmosphere;",
   "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSampler: sampler;",
   depth,!rayOnly && effect.rays?"@group(0) @binding(4) var shaftsTex: texture_2d<f32>;":"",
   SCENE_ATMOSPHERE_WGSL_COMMON,
   effect.haze?sceneSkyPhysicalSource("wgsl"):"",effect.agx?sceneAgXSource("wgsl")+"\n"+WGSL_ENCODE_SRGB:"",
   "@fragment fn fragmentMain(@location(0) uv: vec2f,@builtin(position) position: vec4f) -> @location(0) vec4f {",
   rayOnly?"var color=vec3f(0.0);":"var color=textureSampleLevel(inputTex,inputSampler,uv,0.0).rgb;",
   !rayOnly && effect.haze?SCENE_ATMOSPHERE_WGSL_HAZE:"",
   rayOnly?SCENE_ATMOSPHERE_WGSL_RAYS:effect.rays?"color+=textureSampleLevel(shaftsTex,inputSampler,uv,0.0).rgb;":"",
   effect.agx?"color=gosxEncodeSRGB(gosxAgX(color*atmo.p[12].x));":"",
   effect.grain?SCENE_ATMOSPHERE_WGSL_GRAIN:"",
   effect.agx || effect.grain?"color+=vec3f(atmosphereHash(position.xy)-0.5)/255.0;":"",
   "return vec4f(max(color,vec3f(0.0)),"+(rayOnly?"1.0":"textureSampleLevel(inputTex,inputSampler,uv,0.0).a")+");}",
 ].join("\n");
}
function createSceneAtmospherePostWebGPU(host: any) {
 const device=host.device,data=new Float32Array(64),layouts=new Map(),wgslCache: any={};let bgCache: any={},rays: any=null;
 function release(){if(rays)rays.texture.destroy();rays=null;bgCache={};}
 function layout(key: any,depth: any,samples: number,composite: any) {
   if(layouts.has(key))return layouts.get(key);
   const F=GPUShaderStage.FRAGMENT,entries: any[]=[{binding:0,visibility:F,texture:{sampleType:"float"}},{binding:1,visibility:F,sampler:{type:"filtering"}},{binding:2,visibility:F,buffer:{type:"uniform"}}];
   if(depth)entries.push({binding:3,visibility:F,texture:{sampleType:"depth",multisampled:samples>1}});
   if(composite)entries.push({binding:4,visibility:F,texture:{sampleType:"float"}});
   const result=device.createBindGroupLayout({entries});layouts.set(key,result);return result;
 }
 function pass(args: any,effect: any,target: any,rayOnly: any) {
   // A resolved depth view is single-sampled even when the frame rendered
   // MSAA; derive the depth sample count from the view actually bound.
   const depth=rayOnly || effect.haze,depthSamples=depth?(args.context.depthResolved?1:args.context.samples):1;
   const key="atmosphere:"+(rayOnly?"rays":sceneAtmospherePostKey(effect))+":"+depthSamples;
   const bgl=layout(key,depth,depthSamples,!rayOnly && effect.rays);
   const pipeline=host.getPipeline(key,wgslCache[key]||(wgslCache[key]=sceneAtmospherePostWGSL(effect,depthSamples,rayOnly)),bgl);
   const buffer=host.getParamBuffer(key,256);device.queue.writeBuffer(buffer,0,data);
   const entries: any[]=[{binding:0,resource:args.input},{binding:1,resource:host.sampler},{binding:2,resource:{buffer}}];
   if(depth)entries.push({binding:3,resource:args.context.depthView});
   if(!rayOnly && effect.rays)entries.push({binding:4,resource:rays.view});
   const g=typeof wgpuCachedBindGroup==="function"?wgpuCachedBindGroup(device,bgCache,key,bgl,entries):device.createBindGroup({layout:bgl,entries});
   host.fullscreenPass(args.encoder,pipeline,g,target);
 }
 return {begin:function(effects: any){if(!effects.some((e: any)=>e.rays))release();},
   apply:function(args: any){
     sceneAtmospherePostUniforms(args.effect,args.context,true,data);
     if(args.effect.rays){
       const scale=sceneAtmosphereQuality(args.context.meta).raySamples<=12?0.25:0.5;
       const w=Math.max(1,Math.round(args.width*scale)),h=Math.max(1,Math.round(args.height*scale));
       if(!rays || rays.width!==w || rays.height!==h){release();const texture=device.createTexture({label:"gosx-sun-shafts",size:[w,h,1],format:host.format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});rays={texture,view:texture.createView(),width:w,height:h};}
       pass(args,{rays:args.effect.rays},rays.view,true);
     }
     pass(args,args.effect,args.output,false);return args.output;
   },dispose:function(){release();layouts.clear();},
 };
}

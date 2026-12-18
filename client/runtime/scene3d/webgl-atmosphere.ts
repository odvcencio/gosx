// BEGIN SELENA CLOUDS: generated from scene/clouds.sel; do not edit.
const SCENE_CLOUD_LIBRARY_GLSL = "vec4 gosxCloudSurface(vec3 ray,vec3 eye,vec4 settings,vec4 drift,vec3 ambient,vec3 sunLight,vec3 sun,vec3 horizon) {\nvec3 origin=(eye + vec3(0.0,6371000.0,0.0));\nfloat b=dot(origin,ray);\nfloat radius=(6371000.0 + settings.y);\nfloat t=max((sqrt(max(fma(radius,radius,fma(b,b,(-dot(origin,origin)))),0.0)) - b),0.0);\nvec2 p=(((eye.xz + (ray.xz * t)) - (drift.xy * drift.z)) / settings.z);\nfloat footprint=length(fwidth(p));\nfloat density=0.0;\nfloat weight=0.52;\nfloat total=0.0;\nfor (int i=0; (i < 5); i+=1) {\nif ((float(i) >= drift.w)) {\nbreak;\n}\nif ((footprint >= 1.0)) {\ndensity=fma(weight,0.5,density);\ntotal=(total + weight);\np=((p * 2.03) + vec2(17.1,9.2));\nfootprint=(footprint * 2.03);\nweight=(weight * 0.5);\ncontinue;\n}\nfloat filtered=(1.0 - smoothstep(0.3,1.0,footprint));\nvec2 q=floor(p);\nvec2 f=fract(p);\nvec2 blend=((f * f) * (3.0 - (2.0 * f)));\nvec2 selenaLib1=fract((q * vec2(0.1031,0.103)));\nvec2 selenaLib2=(selenaLib1 + dot(selenaLib1,(selenaLib1.yx + 33.33)));\nfloat selenaLib3=fract(((selenaLib2.x + selenaLib2.y) * selenaLib2.x));\nvec2 selenaLib4=(q + vec2(1.0,0.0));\nvec2 selenaLib5=fract((selenaLib4 * vec2(0.1031,0.103)));\nvec2 selenaLib6=(selenaLib5 + dot(selenaLib5,(selenaLib5.yx + 33.33)));\nfloat selenaLib7=fract(((selenaLib6.x + selenaLib6.y) * selenaLib6.x));\nvec2 selenaLib8=(q + vec2(0.0,1.0));\nvec2 selenaLib9=fract((selenaLib8 * vec2(0.1031,0.103)));\nvec2 selenaLib10=(selenaLib9 + dot(selenaLib9,(selenaLib9.yx + 33.33)));\nfloat selenaLib11=fract(((selenaLib10.x + selenaLib10.y) * selenaLib10.x));\nvec2 selenaLib12=(q + vec2(1.0,1.0));\nvec2 selenaLib13=fract((selenaLib12 * vec2(0.1031,0.103)));\nvec2 selenaLib14=(selenaLib13 + dot(selenaLib13,(selenaLib13.yx + 33.33)));\nfloat selenaLib15=fract(((selenaLib14.x + selenaLib14.y) * selenaLib14.x));\ndensity=fma(weight,mix(0.5,mix(mix(selenaLib3,selenaLib7,blend.x),mix(selenaLib11,selenaLib15,blend.x),blend.y),filtered),density);\ntotal=(total + weight);\np=((p * 2.03) + vec2(17.1,9.2));\nfootprint=(footprint * 2.03);\nweight=(weight * 0.5);\n}\nfloat threshold=(1.0 - settings.x);\nfloat shape=(smoothstep((threshold - 0.12),(threshold + 0.18),(density / max(total,0.1))) * smoothstep(0.0,0.025,settings.x));\nfloat tau=(shape * 3.5);\nfloat beer=exp((-tau));\nfloat powder=(1.0 - exp(((-tau) * 2.0)));\nfloat silver=(((pow(max(dot(ray,sun),0.0),32.0) * exp(((-tau) * 0.7))) * (1.0 - beer)) * 2.2);\nvec3 lighting=((ambient * fma(0.4,beer,0.45)) + ((sunLight * fma(0.35,powder,silver)) * smoothstep(-0.04,0.03,sun.y)));\nvec3 color=mix(lighting,horizon,(1.0 - exp(((-t) * 0.000015384615384615384))));\nfloat alpha=(((1.0 - beer) * settings.w) * smoothstep(-0.005,0.025,ray.y));\nreturn vec4((color * alpha),alpha);\n}\n";
// END SELENA CLOUDS
// Living daylight sky overlay, drawn before opaque geometry.
// GLSL ES 3.00 lacks fma. The Selena cloud library only uses its scalar
// form. Lower it at this backend boundary and leave the WGSL source intact.
const SCENE_CLOUD_GLSL = "float gosxCloudMulAdd(float a,float b,float c){return a*b+c;}\n" +
 SCENE_CLOUD_LIBRARY_GLSL.replace(/\bfma\(/g, "gosxCloudMulAdd(") + [
 "vec4 gosxClouds(vec3 ray,vec3 eye,vec4 settings,vec4 drift,vec3 ambient,vec3 sunLight,vec3 sun) {",
 " vec3 horizon=gosxPhysicalSky(normalize(vec3(ray.x,0.025,ray.z)),u_cloud[7],u_cloud[8],vec4(u_cloud[9].xyz,2.),u_cloud[10].x,u_cloud[10].yzw)*u_cloud[3].w;",
 " return gosxCloudSurface(ray,eye,settings,drift,ambient,sunLight,sun,horizon); }"
].join("\n");
const SCENE_CLOUD_FRAGMENT_GLSL = [
 "#version 300 es", "precision highp float;", "in vec2 v_uv; out vec4 fragColor; uniform vec4 u_cloud[16];",
 "//SKY", "//CLOUD",
 "void main() {",
 " vec2 ndc=v_uv*2.-1.; vec3 ray=normalize(u_cloud[2].xyz+u_cloud[0].xyz*ndc.x*u_cloud[0].w+u_cloud[1].xyz*ndc.y*u_cloud[1].w);",
 " vec4 c=gosxClouds(ray,u_cloud[13].xyz,u_cloud[11],u_cloud[12],u_cloud[14].xyz,u_cloud[15].xyz,u_cloud[9].xyz);",
 " float mu=max(dot(ray,u_cloud[9].xyz),0.); float hg=0.42/pow(max(1.5625-1.5*mu,0.01),1.5); float jit=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(0.06711056,0.00583715))))-0.5; c.rgb=max(c.rgb+u_cloud[15].rgb*(c.a*(1.-c.a)*hg*0.28*smoothstep(-0.04,0.05,u_cloud[9].y))+vec3(jit*c.a/512.),vec3(0.)); if(u_cloud[6].x==0.) { vec3 rgb=c.rgb/max(c.a,1e-5); c.rgb=mix(1.055*pow(rgb,vec3(1./2.4))-.055,rgb*12.92,lessThanEqual(rgb,vec3(.0031308)))*c.a; }",
 " fragColor=c; }",
].join("\n");
function createSceneCloudWebGL(gl: any) {
 const program=createScenePostProgram(gl,SCENE_CLOUD_FRAGMENT_GLSL.replace("//SKY",sceneSkyPhysicalSource("glsl")).replace("//CLOUD",SCENE_CLOUD_GLSL));
 if(!program) return null;
 const data=new Float32Array(64),loc=gl.getUniformLocation(program.program,"u_cloud[0]"),quad=createSceneFullscreenQuad(gl);
 return {draw:function(opts: any) {
   sceneCloudUniformData(opts,data);const cull=gl.isEnabled(gl.CULL_FACE);
   gl.useProgram(program.program);gl.uniform4fv(loc,data);
   gl.disable(gl.CULL_FACE);gl.disable(gl.DEPTH_TEST);gl.depthMask(false);
   gl.enable(gl.BLEND);gl.blendFuncSeparate(gl.ONE,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
   drawSceneFullscreenQuad(gl,quad.vao);
   gl.disable(gl.BLEND);gl.enable(gl.DEPTH_TEST);gl.depthMask(true);if(cull)gl.enable(gl.CULL_FACE);
 },dispose:function(){gl.deleteProgram(program.program);gl.deleteShader(program.vertexShader);gl.deleteShader(program.fragmentShader);gl.deleteVertexArray(quad.vao);gl.deleteBuffer(quad.vbo);}};
}
function sceneCloudWebGLDraw(resources: any,gl: any,opts: any) {
 const sky=opts.environment && opts.environment.sky,config=sky && sceneSkyClouds(sky.clouds);
 if(!config || sky.mode!=="physical" || config.coverage<=0 || !sceneAtmosphereQuality(opts.meta).clouds) {
   if(resources.clouds)resources.clouds.dispose();resources.clouds=null;return;
 }
 if(!resources.clouds)resources.clouds=createSceneCloudWebGL(gl);
 if(resources.clouds)resources.clouds.draw(opts);
}

function sceneOceanCloudGLSL() { return "uniform vec4 u_cloud[16];\n"+SCENE_CLOUD_GLSL; }
function sceneOceanCloudWebGL(gl: any,program: any,opts: any,data: any) {
  sceneCloudUniformData(Object.assign({},opts,{aspect:opts.aspect||1}),data);
  if(!sceneAtmosphereQuality(opts.meta).clouds)data[44]=0;
  gl.uniform4fv(gl.getUniformLocation(program,"u_cloud[0]"),data);
}

const SCENE_ATMOSPHERE_GLSL_COMMON = [
 "float atmosphereHash(vec2 p) { return fract(52.9829189*fract(dot(p,vec2(0.06711056,0.00583715)))); }",
 "vec3 atmosphereWorld(vec2 uv,float depth) {",
 " vec4 p=mat4(u_atmo[0],u_atmo[1],u_atmo[2],u_atmo[3])*vec4(uv*2.-1.,depth*2.-1.,1.); return p.xyz/p.w;",
 "}"
].join("\n");

const SCENE_ATMOSPHERE_GLSL_HAZE = [
 "float depth=texture(u_depth,v_uv).r;",
 " if(depth<0.999999) {",
 "  vec3 world=atmosphereWorld(v_uv,depth),delta=world-u_atmo[4].xyz;",
 "  float distance=length(delta);vec3 ray=delta/max(distance,1e-4);",
 "  float h=clamp(u_atmo[5].y*delta.y,-40.,40.);",
 "  float integral=abs(h)<0.001?1.-h*0.5:(1.-exp(-h))/h;",
 "  float optical=u_atmo[5].x*distance*exp(-u_atmo[5].y*max(u_atmo[4].y,0.))*integral;",
 "  float transmittance=exp(-min(optical,40.));",
 "  vec3 horizon=gosxPhysicalSky(normalize(vec3(ray.x,0.025,ray.z)),u_atmo[6],u_atmo[7],vec4(u_atmo[8].xyz,2.),u_atmo[9].x,u_atmo[15].xyz)*u_atmo[12].z*(1.-0.85*u_atmo[10].w);",
 "  float mu=max(dot(ray,u_atmo[9].yzw),0.);",
 "  float forward=pow(mu,12.)*u_atmo[5].z;",
 "  vec3 scatter=mix(horizon,u_atmo[14].xyz*0.7,forward);",
 "  color=mix(scatter,color,transmittance);",
 "  color+=vec3(atmosphereHash(gl_FragCoord.xy)-0.5)*(1.-transmittance)/1024.;",
 " }"
].join("\n");

const SCENE_ATMOSPHERE_GLSL_RAYS = [
 "vec3 shafts=vec3(0.);",
 " if(u_atmo[10].z>0.5 && u_atmo[11].x>0.) {",
 "  vec2 stepUV=(v_uv-u_atmo[10].xy)*u_atmo[11].z/max(u_atmo[11].w,1.);",
 "  vec2 sampleUV=v_uv-stepUV*(0.5+atmosphereHash(gl_FragCoord.xy)*0.25);",
 "  float weight=1.,sum=0.,normalization=0.;",
 "  for(int i=0;i<64;i++) {",
 "   if(float(i)>=u_atmo[11].w)break;",
 "   float mask=0.;",
 "   if(all(greaterThan(sampleUV,vec2(0.))) && all(lessThan(sampleUV,vec2(1.)))) {",
 "    float visible=step(0.999999,texture(u_depth,sampleUV).r);",
 "    vec2 r=sampleUV-u_atmo[10].xy;",
 "    mask=visible*exp(-dot(r,r)/0.012);",
 "   }",
 "   sum+=mask*weight;normalization+=weight;weight*=u_atmo[11].y;sampleUV-=stepUV;",
 "  }",
 "  float lowSun=1.-smoothstep(0.15,0.8,u_atmo[8].y);",
 "  shafts=u_atmo[14].xyz*u_atmo[11].x*sum/max(normalization,1e-3)*(0.15+0.85*lowSun);",
 " }",
 " color+=shafts;"
].join("\n");

const SCENE_ATMOSPHERE_GLSL_GRAIN = [
 "float grain=(atmosphereHash(gl_FragCoord.xy)-0.5)*u_atmo[12].y;",
 " color=max(color+grain*(0.4+0.6*sqrt(max(dot(color,vec3(0.2126,0.7152,0.0722)),0.))),vec3(0.));"
].join("\n");
function sceneAtmospherePostGLSL(effect: any,rayOnly: any) {
 const needsDepth=rayOnly || effect.haze;
 return ["#version 300 es","precision highp float; precision highp sampler2D;",
   "in vec2 v_uv; out vec4 fragColor; uniform sampler2D u_texture; uniform vec4 u_atmo[16];",
   needsDepth?"uniform sampler2D u_depth;":"",
   !rayOnly && effect.rays?"uniform sampler2D u_shafts;":"",
   SCENE_ATMOSPHERE_GLSL_COMMON,
   effect.haze?sceneSkyPhysicalSource("glsl"):"",effect.agx?sceneAgXSource("glsl"):"",
   "void main(){",rayOnly?"vec3 color=vec3(0.);":"vec3 color=texture(u_texture,v_uv).rgb;",
   !rayOnly && effect.haze?SCENE_ATMOSPHERE_GLSL_HAZE:"",
   rayOnly?SCENE_ATMOSPHERE_GLSL_RAYS:effect.rays?"color+=texture(u_shafts,v_uv).rgb;":"",
   effect.grain?SCENE_ATMOSPHERE_GLSL_GRAIN:"",
   effect.agx?"color=gosxAgX(color*u_atmo[12].x); color=mix(1.055*pow(color,vec3(1./2.4))-.055,color*12.92,lessThanEqual(color,vec3(.0031308)));":"",
   effect.agx || effect.grain?"color+=vec3(atmosphereHash(gl_FragCoord.xy)-0.5)/255.;":"",
   "fragColor=vec4(max(color,vec3(0.)),"+(rayOnly?"1.":"texture(u_texture,v_uv).a")+");}",
 ].join("\n");
}
function createSceneAtmospherePostWebGL(host: any) {
 const gl=host.gl,data=new Float32Array(64);let rays: any=null;
 function release(){if(rays)disposeScenePostFBO(gl,rays);rays=null;}
 function pass(args: any,effect: any,target: any,w: any,h: any,rayOnly: any) {
   const key="atmosphere:"+(rayOnly?"rays":sceneAtmospherePostKey(effect));
   const program=host.getProgram(key,sceneAtmospherePostGLSL(effect,rayOnly));
   if(!program)return args.input;
   host.beginPostPass(program,args.input,target?target.fbo:null,w,h);
   gl.uniform4fv(gl.getUniformLocation(program.program,"u_atmo[0]"),data);
   if(rayOnly || effect.haze){scenePBRBindTexture(gl,1,args.depth,gl.TEXTURE_2D);gl.uniform1i(gl.getUniformLocation(program.program,"u_depth"),1);}
   if(!rayOnly && effect.rays){scenePBRBindTexture(gl,2,rays.colorTex,gl.TEXTURE_2D);gl.uniform1i(gl.getUniformLocation(program.program,"u_shafts"),2);}
   drawSceneFullscreenQuad(gl,host.quad.vao);return target?target.colorTex:null;
 }
 return {
   begin:function(effects: any){if(!effects.some((e: any)=>e.rays))release();},
   apply:function(args: any){
     sceneAtmospherePostUniforms(args.effect,args.context,false,data);
     if(args.effect.rays){
       const scale=sceneAtmosphereQuality(args.context.meta).raySamples<=12?0.25:0.5;
       const w=Math.max(1,Math.round(args.width*scale)),h=Math.max(1,Math.round(args.height*scale));
       if(!rays || rays.width!==w || rays.height!==h){release();rays=createScenePostFBO(gl,w,h,false);}
       pass(args,{rays:args.effect.rays},rays,w,h,true);
     }
     return pass(args,args.effect,args.target,args.passWidth,args.passHeight,false);
   },dispose:release,
 };
}

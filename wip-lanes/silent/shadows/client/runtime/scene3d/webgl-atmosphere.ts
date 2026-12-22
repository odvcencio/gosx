// BEGIN SELENA CLOUDS: generated from scene/clouds.sel; do not edit.
const SCENE_CLOUD_LIBRARY_GLSL = "vec4 gosxCloudSurface(vec3 ray,vec3 eye,vec4 settings,vec4 drift,vec3 ambient,vec3 sunLight,vec3 sun,vec3 horizon) {\nvec3 origin=(eye + vec3(0.0,6371000.0,0.0));\nfloat b=dot(origin,ray);\nfloat radius=(6371000.0 + settings.y);\nfloat t=max((sqrt(max(fma(radius,radius,fma(b,b,(-dot(origin,origin)))),0.0)) - b),0.0);\nvec2 p=(((eye.xz + (ray.xz * t)) - (drift.xy * drift.z)) / settings.z);\nfloat footprint=length(fwidth(p));\nfloat density=0.0;\nfloat weight=0.52;\nfloat total=0.0;\nfor (int i=0; (i < 5); i+=1) {\nif ((float(i) >= drift.w)) {\nbreak;\n}\nif ((footprint >= 1.0)) {\ndensity=fma(weight,0.5,density);\ntotal=(total + weight);\np=((p * 2.03) + vec2(17.1,9.2));\nfootprint=(footprint * 2.03);\nweight=(weight * 0.5);\ncontinue;\n}\nfloat filtered=(1.0 - smoothstep(0.3,1.0,footprint));\nvec2 q=floor(p);\nvec2 f=fract(p);\nvec2 blend=((f * f) * (3.0 - (2.0 * f)));\nvec2 selenaLib1=fract((q * vec2(0.1031,0.103)));\nvec2 selenaLib2=(selenaLib1 + dot(selenaLib1,(selenaLib1.yx + 33.33)));\nfloat selenaLib3=fract(((selenaLib2.x + selenaLib2.y) * selenaLib2.x));\nvec2 selenaLib4=(q + vec2(1.0,0.0));\nvec2 selenaLib5=fract((selenaLib4 * vec2(0.1031,0.103)));\nvec2 selenaLib6=(selenaLib5 + dot(selenaLib5,(selenaLib5.yx + 33.33)));\nfloat selenaLib7=fract(((selenaLib6.x + selenaLib6.y) * selenaLib6.x));\nvec2 selenaLib8=(q + vec2(0.0,1.0));\nvec2 selenaLib9=fract((selenaLib8 * vec2(0.1031,0.103)));\nvec2 selenaLib10=(selenaLib9 + dot(selenaLib9,(selenaLib9.yx + 33.33)));\nfloat selenaLib11=fract(((selenaLib10.x + selenaLib10.y) * selenaLib10.x));\nvec2 selenaLib12=(q + vec2(1.0,1.0));\nvec2 selenaLib13=fract((selenaLib12 * vec2(0.1031,0.103)));\nvec2 selenaLib14=(selenaLib13 + dot(selenaLib13,(selenaLib13.yx + 33.33)));\nfloat selenaLib15=fract(((selenaLib14.x + selenaLib14.y) * selenaLib14.x));\ndensity=fma(weight,mix(0.5,mix(mix(selenaLib3,selenaLib7,blend.x),mix(selenaLib11,selenaLib15,blend.x),blend.y),filtered),density);\ntotal=(total + weight);\np=((p * 2.03) + vec2(17.1,9.2));\nfootprint=(footprint * 2.03);\nweight=(weight * 0.5);\n}\nfloat threshold=(1.0 - settings.x);\nfloat shape=(smoothstep((threshold - 0.12),(threshold + 0.18),(density / max(total,0.1))) * smoothstep(0.0,0.025,settings.x));\nfloat tau=(shape * 3.5);\nfloat beer=exp((-tau));\nfloat powder=(1.0 - exp(((-tau) * 2.0)));\nfloat silver=(((pow(max(dot(ray,sun),0.0),32.0) * exp(((-tau) * 0.7))) * (1.0 - beer)) * 2.2);\nvec3 lighting=((ambient * fma(0.4,beer,0.45)) + ((sunLight * fma(0.35,powder,silver)) * smoothstep(-0.04,0.03,sun.y)));\nvec3 color=mix(lighting,horizon,(1.0 - exp(((-t) * 0.000015384615384615384))));\nfloat alpha=(((1.0 - beer) * settings.w) * smoothstep(-0.005,0.025,ray.y));\nreturn vec4((color * alpha),alpha);\n}\n";
// END SELENA CLOUDS
// Lower Selena's scalar fma for GLSL ES 3.00 when building the sky overlay.
const SCENE_CLOUD_GLSL = "float gosxCloudMulAdd(float a,float b,float c){return a*b+c;}\n" + SCENE_CLOUD_LIBRARY_GLSL.replace(/\bfma\(/g, "gosxCloudMulAdd(") + [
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
// Environment.VolumetricFog on WebGL2: the same medium and lights as the froxel
// grid of WebGPU, marched per pixel. u_fog holds the view (0-6), the medium and
// the sun (7-10), the sun's shadow map (11-15) and four vec4 per light.
const SCENE_FOG_LIGHTS = 16;
const SCENE_VOLUMETRIC_FOG_GLSL = `#version 300 es
precision highp float; precision highp sampler2D; precision highp sampler2DArray;
in vec2 v_uv; out vec4 fragColor;
uniform sampler2D u_texture, u_depth;
uniform sampler2DArray u_sunMap, u_atlasMap;
uniform vec4 u_fog[${16 + SCENE_FOG_LIGHTS * 4}];
layout(std140) uniform SceneShadowAtlasUBO { uvec4 u_atlasHeader; uvec4 u_atlasLights[32]; vec4 u_atlasTiles[384]; };
float phaseHG(float c, float g) { float d = max(1e-5, 1.0 + g * g - 2.0 * g * clamp(c, -1.0, 1.0)); return (1.0 - g * g) / (12.5663706 * d * sqrt(d)); }
float sunShadow(vec3 at) {
    if (u_fog[11].x < 0.5) return 1.0;
    vec4 p = mat4(u_fog[12], u_fog[13], u_fog[14], u_fog[15]) * vec4(at, 1.0);
    vec3 c = p.xyz / p.w * 0.5 + 0.5;
    if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return 1.0;
    ivec2 size = textureSize(u_sunMap, 0).xy;
    return texelFetch(u_sunMap, ivec3(min(ivec2(c.xy * vec2(size)), size - 1), int(u_fog[11].y)), 0).r < c.z - u_fog[11].z ? 0.0 : 1.0;
}
float casterShadow(int caster, vec3 at) {
    for (int a = 0; a < 16; a++) {
        if (a >= int(u_atlasHeader.x)) break;
        uvec4 meta = u_atlasLights[a * 2];
        if (int(meta.z) != caster) continue;
        int tile = int(meta.x);
        float bias = u_atlasTiles[tile * 6 + 5].x;
        vec3 position = at;
        if (meta.w == 2u) {
            vec3 from = uintBitsToFloat(u_atlasLights[a * 2 + 1].xyz), d = at - from, m = abs(d);
            tile += m.x >= m.y && m.x >= m.z ? (d.x >= 0.0 ? 0 : 1) : m.y >= m.z ? (d.y >= 0.0 ? 2 : 3) : (d.z >= 0.0 ? 4 : 5);
            position = mix(from, at, 1.0 - bias);
            bias = 0.0;
        }
        int b = tile * 6;
        vec4 p = mat4(u_atlasTiles[b], u_atlasTiles[b + 1], u_atlasTiles[b + 2], u_atlasTiles[b + 3]) * vec4(position, 1.0);
        if (p.w <= 0.0) return 1.0;
        vec3 c = p.xyz / p.w * 0.5 + 0.5;
        if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return 1.0;
        vec4 rect = u_atlasTiles[b + 4] * uintBitsToFloat(u_atlasHeader.w);
        ivec2 texel = ivec2(rect.xy + min(c.xy * rect.zw, rect.zw - 1.0));
        return texelFetch(u_atlasMap, ivec3(texel, 0), 0).r < c.z - bias ? 0.0 : 1.0;
    }
    return 1.0;
}
void main() {
    vec4 scene = texture(u_texture, v_uv);
    float depth = texture(u_depth, v_uv).r;
    vec4 h = mat4(u_fog[0], u_fog[1], u_fog[2], u_fog[3]) * vec4(vec3(v_uv, depth) * 2.0 - 1.0, 1.0);
    vec3 eye = u_fog[4].xyz, ray = h.xyz / h.w - eye;
    float near = u_fog[5].x, far = u_fog[5].y, reach = depth < 0.99999 ? min(length(ray), far) : far;
    ray = normalize(ray);
    vec3 sun = normalize(u_fog[8].xyz), light = vec3(0.0);
    float clear = 1.0, start = 0.0;
    float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) * u_fog[5].w;
    float phase = mix(phaseHG(dot(ray, sun), 0.82), phaseHG(dot(ray, sun), -0.22), 0.25);
    for (int step = 1; step <= 48; step++) {
        float end = min(reach, near * pow(far / near, pow(float(step) / 48.0, u_fog[5].z)));
        float length_ = end - start;
        if (length_ <= 0.0) continue;
        vec3 at = eye + ray * (start + length_ * (0.25 + 0.5 * jitter));
        start = end;
        float density = u_fog[6].x * exp(-clamp(u_fog[6].y * max(0.0, at.y - u_fog[6].z), 0.0, 40.0));
        vec3 in_ = u_fog[9].rgb * phase * sunShadow(at) + u_fog[10].rgb * 0.07957747;
        for (int i = 0; i < ${SCENE_FOG_LIGHTS}; i++) {
            if (i >= int(u_fog[10].w)) break;
            vec4 posRange = u_fog[16 + i * 4], color = u_fog[17 + i * 4], spot = u_fog[18 + i * 4];
            vec3 toward = -normalize(spot.xyz);
            float atten = 1.0;
            if (spot.w < 2.5) {
                vec3 to = posRange.xyz - at;
                float d = length(to), fade = max(0.0, 1.0 - pow(clamp(d / posRange.w, 0.0, 1.0), 4.0));
                toward = to / max(d, 1e-4);
                atten = fade * fade / (1.0 + d * d);
                if (spot.w <= 1.0) atten *= smoothstep(spot.w - 0.08, spot.w + 0.08, dot(-toward, normalize(spot.xyz)));
            }
            int caster = int(u_fog[19 + i * 4].x) - 1;
            if (caster >= 0) atten *= casterShadow(caster, at);
            in_ += color.rgb * color.w * atten * phaseHG(dot(ray, toward), u_fog[9].w);
        }
        float extinction = density * u_fog[6].w, kept = exp(-extinction * length_);
        light += clear * in_ * u_fog[7].rgb * density * (extinction > 1e-5 ? (1.0 - kept) / extinction : length_);
        clear *= kept;
    }
    fragColor = vec4(scene.rgb * clear + light, scene.a);
}`;

// The shadow maps the fog reads: the sun's widest cascade and the atlas.
function sceneWebGLFogShadows(slots: any[], lightIndices: number[], bundle: any): any {
  const atlas = slots[1]?.external ? slots[1].depthTexture : null;
  return { sunShadow: sceneWebGLFogSun(slots[0], bundle.lights?.[lightIndices[0]!]), atlas };
}

function sceneWebGLFogSun(slot: any, light: any): any {
  const last = slot?.depthTexture && String(light?.kind || "").toLowerCase() === "directional" ? slot.numCascades - 1 : -1;
  const matrix = last >= 0 ? slot.cascades[last]?.lightMatrix : null;
  return matrix ? { texture: slot.depthTexture, matrix, layer: last, bias: sceneNumber(light.shadowBias, 0.005) } : null;
}

// context carries { viewProj, camera, environment, lights, sunShadow }.
function sceneVolumetricFogUniforms(config: any, context: any, out: Float32Array): void {
  const num = (value: any, fallback: number, low: number, high: number) => Math.max(low, Math.min(high, sceneNumber(value, fallback)));
  const triple = (value: any, fallback: number[]) => [0, 1, 2].map((i) => num(value?.[i], fallback[i]!, -1e6, 1e6));
  const camera = context.camera || {}, lights = sceneFogLights(config, context.lights).slice(0, SCENE_FOG_LIGHTS);
  // Zero leaves a setting at its default, as in the Go API.
  const near = num(config.near || 0.1, 0.1, 0.01, 100), far = num(config.far || 120, 120, near + 1, 1e4);
  out.fill(0);
  const atmosphere = new Float32Array(64);
  sceneAtmospherePostUniforms({}, context, false, atmosphere); // vec4 0 to 3 hold the inverse view.
  out.set(atmosphere.subarray(0, 16), 0);
  out.set([camera.x || 0, camera.y || 0, camera.z || 0, 0], 16);
  out.set([near, far, num(config.depthDistribution || 2, 2, 0.5, 4), config.jitter === false ? 0 : 1], 20);
  out.set([num(config.baseDensity || 0.015, 0.015, 0, 2), num(config.heightFalloff, 0.08, 0, 4), num(config.baseHeight, 0, -1e4, 1e4), num(config.extinctionScale || 1, 1, 0, 8)], 24);
  out.set(triple(config.albedo, [0.85, 0.9, 0.98]), 28);
  out.set(triple(config.sunDirection || context.environment?.sky?.sunDirection, [0.42, 0.56, -0.71]), 32);
  const sunPower = num(config.sunIntensity || 2.5, 2.5, 0, 100) * num(config.godRaysIntensity || 1, 1, 0, 8);
  out.set(triple(config.sunColor, [1, 0.95, 0.85]).map((c) => c * sunPower), 36);
  out[39] = num(config.anisotropy, 0.62, -0.95, 0.95);
  const ambient = num(config.ambientIntensity || 0.35, 0.35, 0, 10);
  out.set(triple(config.ambientColor, [0.18, 0.22, 0.28]).map((c) => c * ambient), 40);
  out[43] = lights.length;
  const shadow = context.sunShadow;
  if (shadow?.matrix) {
    out.set([1, shadow.layer, shadow.bias, 0], 44);
    out.set(shadow.matrix, 48);
  }
  lights.forEach((light: any, i: number) => {
    const at = 64 + i * 16, kind = String(light.kind || "point").toLowerCase();
    out.set([...triple(light.position, [0, 0, 0]), num(light.range || 25, 25, 0.1, 2000)], at);
    out.set([...triple(light.color, [1, 1, 1]), num(light.intensity, 1, 0, 1000)], at + 4);
    out.set([...triple(light.direction, [0, -1, 0]), kind === "directional" ? 3 : kind === "spot" ? Math.cos(num(light.spotAngle, Math.PI / 4, 0.05, Math.PI)) : 2], at + 8);
    out[at + 12] = light.caster;
  });
}

function createSceneAtmospherePostWebGL(host: any) {
 const gl=host.gl,data=new Float32Array(64);let rays: any=null,empty: any=null;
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
   },
   fog:function(args: any){
     const program=host.getProgram("volumetricFog",SCENE_VOLUMETRIC_FOG_GLSL);
     if(!program)return args.input;
     const fogData=new Float32Array((16+SCENE_FOG_LIGHTS*4)*4),shadow=args.context.sunShadow,atlas=args.context.atlas;
     sceneVolumetricFogUniforms(args.effect.config||args.effect,args.context,fogData);
     host.beginPostPass(program,args.input,args.target?args.target.fbo:null,args.passWidth,args.passHeight);
     sceneWebGLShadowAtlasBlock(gl,program.program);sceneWebGLShadowAtlasBind(gl);
     gl.uniform4fv(gl.getUniformLocation(program.program,"u_fog[0]"),fogData);
     if(!empty){empty=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D_ARRAY,empty);gl.texImage3D(gl.TEXTURE_2D_ARRAY,0,gl.RGBA8,1,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,null);gl.texParameteri(gl.TEXTURE_2D_ARRAY,gl.TEXTURE_MIN_FILTER,gl.NEAREST);}
     [["u_depth",args.depth,gl.TEXTURE_2D],["u_sunMap",shadow?.texture||empty,gl.TEXTURE_2D_ARRAY],["u_atlasMap",atlas||empty,gl.TEXTURE_2D_ARRAY]].forEach(function(bound: any,i: number){
       scenePBRBindTexture(gl,i+1,bound[1],bound[2]);gl.uniform1i(gl.getUniformLocation(program.program,bound[0]),i+1);
     });
     drawSceneFullscreenQuad(gl,host.quad.vao);return args.target?args.target.colorTex:null;
   },
   dispose:function(){release();if(empty)gl.deleteTexture(empty);empty=null;},
 };
}

struct Reflection { vp: mat4x4f, inverse: mat4x4f, planarVP: mat4x4f, settings: vec4f };
@group(1) @binding(0) var<uniform> reflection: Reflection;
@group(1) @binding(1) var reflectionSampler: sampler;
@group(1) @binding(2) var opaqueColor: texture_2d<f32>;
@group(1) @binding(3) var opaqueDepth: texture_2d<f32>;
@group(1) @binding(4) var planarColor: texture_2d<f32>;
fn reflectionLinear(c: vec3f) -> vec3f {
  if (reflection.settings.w > 0.5) { return c; }
  return select(pow((c+0.055)/1.055,vec3f(2.4)),c/12.92,c <= vec3f(0.04045));
}
fn reflectionWorld(uv: vec2f, depth: f32) -> vec3f {
  let p = reflection.inverse*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),depth,1.0);
  return p.xyz/p.w;
}
fn reflectionUV(p: vec3f) -> vec3f {
  let c = reflection.vp*vec4f(p,1.0);
  return vec3f(c.xy/c.w*vec2f(0.5,-0.5)+0.5,c.w);
}
fn reflectionDelta(p: vec3f, uv: vec2f) -> f32 {
  let dims = textureDimensions(opaqueDepth);
  let d = textureLoad(opaqueDepth,clamp(vec2i(uv*vec2f(dims)),vec2i(0),vec2i(dims)-1),0).r;
  if (d >= 0.999999) { return -1e6; }
  return length(p-ocean.p[7].xyz)-length(reflectionWorld(uv,d)-ocean.p[7].xyz);
}
fn oceanGeometryReflection(world: vec3f, ray: vec3f, N: vec3f, rough: f32, sky: vec3f) -> vec3f {
  if (reflection.settings.x <= 0.0) { return sky; }
  var result = sky;
  if (reflection.settings.z > 0.5) {
    let c = reflection.planarVP*vec4f(world,1.0);
    let baseUV = c.xy/c.w*vec2f(0.5,-0.5)+0.5;
    let uv = baseUV+N.xz*0.018*smoothstep(0.0,0.12,min(min(baseUV.x,baseUV.y),min(1.0-baseUV.x,1.0-baseUV.y)));
    if (c.w > 0.0 && all(uv > vec2f(0.0)) && all(uv < vec2f(1.0))) {
      let probe = textureSampleLevel(planarColor,reflectionSampler,uv,0.0);
      result = mix(sky,reflectionLinear(probe.rgb),probe.a);
    }
  }
  var previous = 0.35;
  let start = world+N*0.15;
  for (var i = 0; i < 20; i++) {
    if (f32(i) >= reflection.settings.y) { break; }
    let jitter = fract(sin(dot(world.xz,vec2f(127.1,311.7)))*43758.5453);
    let t = 0.6+(f32(i)+jitter)*0.7+f32(i*i)*0.65;
    var p = start+ray*t; let screen = reflectionUV(p); var uv = screen.xy;
    if (screen.z <= 0.0 || any(uv < vec2f(0.015)) || any(uv > vec2f(0.985))) { break; }
    var delta = reflectionDelta(p,uv);
    if (delta >= 0.0) {
      var lo = previous; var hi = t;
      for (var j = 0; j < 5; j++) {
        let mid = (lo+hi)*0.5; let q = start+ray*mid;
        if (reflectionDelta(q,reflectionUV(q).xy) > 0.0) { hi = mid; } else { lo = mid; }
      }
      p = start+ray*hi; uv = reflectionUV(p).xy; delta = reflectionDelta(p,uv);
      let thickness = 0.35+hi*0.012;
      let edge = smoothstep(0.015,0.12,min(min(uv.x,uv.y),min(1.0-uv.x,1.0-uv.y)));
      let hit = edge*(1.0-smoothstep(thickness*0.5,thickness,delta));
      result = mix(result,reflectionLinear(textureSampleLevel(opaqueColor,reflectionSampler,uv,0.0).rgb),hit);
      break;
    }
    previous = t;
  }
  return mix(sky,result,reflection.settings.x*(1.0-smoothstep(0.18,0.5,rough)));
}
fn oceanSunPath(N: vec3f, H: vec3f, L: vec3f, V: vec3f, rough: f32, sun: vec3f) -> vec3f {
  let wind = normalize(ocean.p[9].xy); let crossWind = vec2f(-wind.y,wind.x);
  let slope = H.xz/max(H.y,0.08)-N.xz/max(N.y,0.15);
  let along = 0.025+rough*rough*1.8; let across = 0.012+rough*rough*0.8;
  let exponent = pow(dot(slope,wind),2.0)/along+pow(dot(slope,crossWind),2.0)/across;
  let D = exp(-min(exponent,80.0))/(3.14159265*sqrt(along*across)*pow(max(H.y,0.08),4.0));
  let fresnel = 0.02+0.98*pow(1.0-max(dot(H,V),0.0),5.0);
  let visibility = max(L.y,0.0)/(max(L.y,0.0)+0.12)*smoothstep(-0.01,0.02,L.y);
  return min(sun*D*fresnel*visibility/max(4.0*max(dot(N,V),0.05),0.2),vec3f(32.0));
}
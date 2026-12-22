// WebGL2 water beyond one authored system: the built-in shaders, one renderer per WaterSystem, and the live entry each
// one reads. The passes themselves are createSceneWaterRendererWebGL, in the WebGL2 renderer.
(function() {
  const HEAD = "#version 300 es\nprecision highp float;\nprecision highp sampler2D;\n";
  // Every pass that fills a target or runs the simulation draws one triangle over it.
  const SCREEN = HEAD + "out vec2 vUv;\nvoid main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); vUv = p; gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }";
  const STATE = HEAD + "uniform sampler2D stateTex;\nout vec4 outState;\n";
  const CELL = "ivec2 at = ivec2(gl_FragCoord.xy); ivec2 size = textureSize(stateTex, 0); vec4 info = texelFetch(stateTex, at, 0); vec2 uv = gl_FragCoord.xy / vec2(size);\n";
  const DROP = "float bump(vec2 center, vec2 uv, float radius) { return 0.5 - cos(max(0.0, 1.0 - length(center - uv) / max(radius, 0.0001)) * 3.141592653589793) * 0.5; }\n";

  const SIM = {
    simulation: STATE + `uniform float waveSpeed; uniform float damping;
void main() { ${CELL}ivec2 last = size - 1;
float avg = (texelFetch(stateTex, max(at - ivec2(1, 0), ivec2(0)), 0).x + texelFetch(stateTex, min(at + ivec2(1, 0), last), 0).x
  + texelFetch(stateTex, max(at - ivec2(0, 1), ivec2(0)), 0).x + texelFetch(stateTex, min(at + ivec2(0, 1), last), 0).x) * 0.25;
info.y = (info.y + (avg - info.x) * 2.0 * waveSpeed) * damping; info.x += info.y; outState = info; }`,
    normal: STATE + `uniform float cellSizeX; uniform float cellSizeZ;
void main() { ${CELL}ivec2 last = size - 1;
vec3 dx = vec3(cellSizeX, texelFetch(stateTex, min(at + ivec2(1, 0), last), 0).x - info.x, 0.0);
vec3 dz = vec3(0.0, texelFetch(stateTex, min(at + ivec2(0, 1), last), 0).x - info.x, cellSizeZ);
vec3 n = normalize(cross(dz, dx)); outState = vec4(info.xy, n.x, n.z); }`,
    seed: STATE + DROP + `uniform float dropCount; uniform float dropRadius; uniform vec4 drops[64];
void main() { ${CELL}for (int i = 0; i < int(dropCount); i++) info.x += bump(drops[i].xy, uv, dropRadius) * drops[i].w;
outState = info; }`,
    drop: STATE + DROP + `uniform vec2 dropCenter; uniform float dropRadius; uniform float dropStrength;
void main() { ${CELL}info.x += bump(dropCenter * 0.5 + 0.5, uv, dropRadius) * dropStrength; outState = info; }`,
    displacement: STATE + `uniform float objectKind; uniform float displacementScale; uniform vec3 objectCenter; uniform vec3 objectPrevCenter;
uniform float objectRadius; uniform vec3 objectHalfSize; uniform float sphereCount; uniform vec4 spheres[32];
float volume(vec3 center, float t) { float dy = exp(-pow(t * 1.5, 6.0)); float low = min(0.0, center.y - dy);
  return (min(max(0.0, center.y + dy), low + 2.0 * dy) - low) * 0.1 * displacementScale; }
float inSphere(vec3 p, vec3 c, float r) { return volume(c, length(p - c) / max(r, 0.0001)); }
float inCube(vec3 p, vec3 c, vec3 half3) { vec3 s = max(half3, vec3(0.0001)); vec3 d = abs(p - c) - s;
  float sd = length(max(d, vec3(0.0))) + min(max(d.x, max(d.y, d.z)), 0.0); return volume(c, max(sd, 0.0) / max(max(s.x, s.y), s.z)); }
void main() { ${CELL}vec3 p = vec3(uv.x * 2.0 - 1.0, 0.0, uv.y * 2.0 - 1.0);
if (objectKind >= 0.5 && objectKind < 1.5) info.x += inSphere(p, objectPrevCenter, objectRadius) - inSphere(p, objectCenter, objectRadius);
else if (objectKind >= 1.5 && objectKind < 2.5) info.x += inCube(p, objectPrevCenter, objectHalfSize) - inCube(p, objectCenter, objectHalfSize);
else if (objectKind >= 2.5) for (int i = 0; i < int(sphereCount); i++)
  info.x += inSphere(p, objectPrevCenter + spheres[i].xyz, spheres[i].w) - inSphere(p, objectCenter + spheres[i].xyz, spheres[i].w);
outState = info; }`,
  };

  const SURFACE_VERTEX = HEAD + `uniform sampler2D stateTex; uniform mat4 mvp;
uniform float poolWidth; uniform float poolHeight; uniform float poolLength; uniform float normalScale; uniform float gridResolution;
out vec3 vWorld; out vec3 vNormal; out vec2 vUv; out float vHeight;
void main() {
int cells = max(int(gridResolution) - 1, 1), quad = gl_VertexID / 6, corner = gl_VertexID - quad * 6;
int gx = quad % cells + (corner == 1 || corner == 2 || corner == 4 ? 1 : 0), gz = quad / cells + (corner == 2 || corner == 4 || corner == 5 ? 1 : 0);
vec2 uv = vec2(gx, gz) / float(cells);
vec2 size = vec2(textureSize(stateTex, 0));
vec4 info = texture(stateTex, (uv * (size - 1.0) + 0.5) / size);
vHeight = info.x; vUv = uv;
vWorld = vec3((uv.x - 0.5) * poolWidth * 2.0, info.x * poolHeight, (uv.y - 0.5) * poolLength * 2.0);
vNormal = normalize(vec3(info.z * normalScale, sqrt(max(0.0, 1.0 - info.z * info.z - info.w * info.w)), info.w * normalScale));
gl_Position = mvp * vec4(vWorld, 1.0);
}`;

  const surfaceFragment = (below: boolean) => HEAD + `#define BELOW ${below ? 1 : 0}
uniform float poolWidth; uniform float poolLength; uniform float cornerRadius; uniform float poolShape; uniform float gridResolution;
uniform vec3 cameraPos; uniform vec3 shallowColor; uniform vec3 deepColor; uniform vec3 aboveTint;
uniform float objectKind; uniform float objectSubtype; uniform float objectRadius; uniform vec3 objectCenter; uniform vec3 objectHalf;
uniform float opticsEnable; uniform float opticsCaustic; uniform float opticsReflection; uniform float opticsRefraction;
uniform mat4 refractionMatrix; uniform mat4 reflectionMatrix;
uniform sampler2D causticTexture; uniform samplerCube sky;
uniform sampler2D objectRefractionTex; uniform sampler2D objectReflectionTex; uniform sampler2D objectClippedReflectionTex;
in vec3 vWorld; in vec3 vNormal; in vec2 vUv; in float vHeight;
out vec4 fragColor;
vec3 skyColor(vec3 d) { return mix(mix(deepColor * 0.55, shallowColor * 1.12, clamp(d.y * 0.5 + 0.5, 0.0, 1.0)), texture(sky, normalize(d)).rgb, 0.82); }
vec4 projected(sampler2D tex, mat4 m, vec3 p) { vec4 c = m * vec4(p, 1.0); if (c.w <= 0.0001) return vec4(0.0);
  vec2 uv = c.xy / c.w * 0.5 + 0.5; return any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0))) ? vec4(0.0) : textureLod(tex, uv, 0.0); }
float boundsHit(vec3 o, vec3 ray) { float radius = objectKind < 2.5 ? max(max(max(objectHalf.x, objectHalf.y), objectHalf.z), objectRadius) : max(objectRadius, 0.31);
  vec3 to = o - objectCenter; float a = dot(ray, ray), b = 2.0 * dot(to, ray), d = b * b - 4.0 * a * (dot(to, to) - radius * radius);
  if (d > 0.0 && a > 0.0000001) { float root = sqrt(d), near = (-b - root) / (2.0 * a), far = (-b + root) / (2.0 * a); if (near > 0.0) return near; if (far > 0.0) return 0.0; }
  return 1000000.0; }
void main() {
float alpha = 1.0;
if (poolShape > 0.5) {
  vec2 halfSize = max(vec2(poolWidth, poolLength), vec2(0.001));
  float inset = max(min(halfSize.x, halfSize.y) * 0.018, 0.012);
  vec2 inner = max(halfSize - inset, vec2(0.001));
  float r = clamp(max(cornerRadius - inset, 0.0), 0.0, max(0.0, min(inner.x, inner.y) - 0.001));
  vec2 q = abs(vWorld.xz) - max(inner - r, vec2(0.001));
  float sdf = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
  float edge = max(0.008, min(poolWidth, poolLength) / max(gridResolution, 1.0));
  alpha = smoothstep(edge, -edge, sdf); if (alpha <= 0.001) discard;
}
vec3 n = normalize(vNormal) * (BELOW == 1 ? -1.0 : 1.0);
vec3 view = normalize(cameraPos - vWorld), reflected = reflect(-view, n), refracted = refract(-view, n, BELOW == 1 ? 1.333 : 1.0 / 1.333);
float f = 1.0 - clamp(dot(n, view), 0.0, 1.0), fresnel = mix(BELOW == 1 ? 0.50 : 0.25, 1.0, f * f * f);
float caustic = opticsCaustic > 0.0 ? texture(causticTexture, clamp(vUv, 0.0, 1.0)).r : 0.0;
vec3 reflectedColor = opticsReflection > 0.0 ? skyColor(reflected) : deepColor * 0.55;
vec3 refractedColor = opticsRefraction > 0.0 ? mix(deepColor, shallowColor, clamp(0.38 + vHeight * 8.0 + vUv.y * 0.18, 0.0, 1.0)) : deepColor;
#if BELOW == 1
reflectedColor *= vec3(0.4, 0.9, 1.0); refractedColor = refractedColor * vec3(0.8, 1.0, 1.1) + vec3(0.10, 0.38, 0.46) * caustic * 0.10;
#else
refractedColor = refractedColor * aboveTint + vec3(0.18, 0.28, 0.22) * caustic * 0.08;
#endif
if (objectKind >= 2.5 && opticsEnable > 0.0) {
  bool knot = objectSubtype > 0.5 && objectSubtype < 1.5;
  float hit = boundsHit(vWorld, refracted);
  vec4 through = hit < 1000000.0 ? projected(objectRefractionTex, refractionMatrix, vWorld + refracted * hit) : vec4(0.0);
  refractedColor = mix(refractedColor, through.rgb, through.a * opticsRefraction);
  vec4 mirrored = vec4(0.0);
  if (BELOW == 1 || knot) { hit = boundsHit(vWorld, reflected); if (hit < 1000000.0) mirrored = projected(objectReflectionTex, reflectionMatrix, vWorld + reflected * hit); }
  else mirrored = projected(objectClippedReflectionTex, reflectionMatrix, vWorld);
  reflectedColor = mix(reflectedColor, mirrored.rgb, mirrored.a * opticsReflection);
}
fragColor = BELOW == 1 ? vec4(mix(reflectedColor, refractedColor, (1.0 - fresnel) * length(refracted)), alpha)
  : vec4(mix(refractedColor, reflectedColor, fresnel), alpha);
}`;

  const POOL_VERTEX = HEAD + `uniform mat4 mvp; uniform float poolWidth; uniform float poolHeight; uniform float poolLength; uniform float cornerRadius; uniform float poolShape;
out vec3 vWorld; out vec3 vNormal; out vec2 vTile; out vec2 vWaterUv;
vec2 boundary(int index, vec2 size, float radius) {
  int w = index % 44, c = min(w / 11, 3); float th = (float(c) + float(w % 11) / 10.0) * 1.57079632679;
  return vec2(c == 1 || c == 2 ? -1.0 : 1.0, c >= 2 ? -1.0 : 1.0) * max(size - radius, vec2(0.001)) + vec2(cos(th), sin(th)) * radius;
}
vec2 inward(vec2 p, vec2 size, float radius) {
  vec2 inset = max(size - radius, vec2(0.001)), a = abs(p);
  if (a.x > inset.x && a.y > inset.y && radius > 0.0001) return -normalize(p - sign(p) * inset);
  return a.x / max(size.x, 0.001) > a.y / max(size.y, 0.001) ? vec2(-sign(p.x), 0.0) : vec2(0.0, -sign(p.y));
}
void main() {
float hw = max(poolWidth, 0.001), hl = max(poolLength, 0.001), fy = -max(poolHeight, 0.001), ry = max(poolHeight * 2.0 / 12.0, 0.025);
float radius = clamp(cornerRadius, 0.0, max(0.0, min(hw, hl) - 0.001));
vec3 wp = vec3(0.0), n = vec3(0.0, 1.0, 0.0); vec2 tile = vec2(0.0);
int vi = gl_VertexID - gl_VertexID % 3 + 2 - gl_VertexID % 3; // wound to match the pool pass's front-face cull
if (poolShape > 0.5 && radius > 0.0001) {
  if (vi < 132) { int c = vi % 3; vec2 p = c == 0 ? vec2(0.0) : boundary(c == 1 ? (vi / 3 + 1) % 44 : vi / 3, vec2(hw, hl), radius); wp = vec3(p.x, fy, p.y); tile = p * 0.42; }
  else {
    int li = vi - 132, seg = (li / 6) % 44, q = li % 6;
    float qx = q == 1 || q == 2 || q == 4 ? 1.0 : 0.0, qy = q == 2 || q == 4 || q == 5 ? 1.0 : 0.0;
    vec2 p = mix(boundary(seg, vec2(hw, hl), radius), boundary((seg + 1) % 44, vec2(hw, hl), radius), qx);
    vec2 in2 = inward(p, vec2(hw, hl), radius);
    wp = vec3(p.x, mix(fy, ry, qy), p.y); n = vec3(in2.x, 0.0, in2.y); tile = vec2((float(seg) + qx) * 0.18, wp.y * 0.72);
  }
} else {
  int face = min(vi / 6, 4), c = vi % 6;
  float u = c == 1 || c == 2 || c == 5 ? 1.0 : 0.0, v = c == 1 || c == 4 || c == 5 ? 1.0 : 0.0;
  if (face == 0) { wp = vec3(mix(-hw, hw, u), fy, mix(-hl, hl, v)); tile = wp.xz * 0.42; }
  else {
    if (face == 1) { wp = vec3(mix(-hw, hw, u), mix(fy, ry, v), hl); n = vec3(0.0, 0.0, -1.0); }
    else if (face == 2) { wp = vec3(mix(hw, -hw, u), mix(fy, ry, v), -hl); n = vec3(0.0, 0.0, 1.0); }
    else if (face == 3) { wp = vec3(hw, mix(fy, ry, v), mix(hl, -hl, u)); n = vec3(-1.0, 0.0, 0.0); }
    else { wp = vec3(-hw, mix(fy, ry, v), mix(-hl, hl, u)); n = vec3(1.0, 0.0, 0.0); }
    tile = vec2((face < 3 ? wp.x : wp.z) * 0.42, wp.y * 0.72);
  }
}
vWorld = wp; vNormal = n; vTile = tile; vWaterUv = wp.xz / max(vec2(hw, hl) * 2.0, vec2(0.001)) + 0.5;
gl_Position = mvp * vec4(wp, 1.0);
}`;

  const POOL_FRAGMENT = HEAD + `uniform sampler2D stateTex; uniform sampler2D tileTexture; uniform sampler2D causticTexture; uniform sampler2D shadowTexture;
uniform float poolWidth; uniform float poolHeight; uniform float poolLength; uniform vec3 lightDir; uniform float opticsCaustic;
in vec3 vWorld; in vec3 vNormal; in vec2 vTile; in vec2 vWaterUv;
out vec4 fragColor;
void main() {
float waterHeight = texture(stateTex, clamp(vWaterUv, 0.0, 1.0)).x * poolHeight;
vec3 light = refract(-normalize(lightDir), vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
float ly = abs(light.y) > 0.05 ? light.y : 0.05;
vec2 at = clamp((vWorld.xz - vWorld.y * light.xz / ly) / max(vec2(poolWidth, poolLength) * 2.0, vec2(0.001)) * 0.75 + 0.5, 0.0, 1.0);
vec3 tile = texture(tileTexture, vTile).rgb, caustic = texture(causticTexture, at).rgb * opticsCaustic;
float shadow = texture(shadowTexture, vWaterUv).r, diffuse = max(dot(normalize(vNormal), normalize(-light)), 0.0);
float below = vWorld.y < waterHeight ? 1.0 : 0.0;
vec3 color = tile * (0.46 + diffuse * 0.34) / max(length(vWorld) * 0.52, 1.0);
color = mix(color, color * vec3(0.42, 0.92, 1.0) * (0.72 + diffuse * 0.22) + caustic * (1.55 + dot(caustic, vec3(0.34, 0.44, 0.22)) * 0.6), below);
color *= 1.0 - clamp(shadow, 0.0, 1.0) * 0.62;
color = mix(color, color + vec3(0.05, 0.035, 0.018), smoothstep(0.0, 0.12, vWorld.y) * (1.0 - below));
fragColor = vec4(color, 1.0);
}`;

  const CAUSTICS_FRAGMENT = HEAD + `uniform sampler2D stateTex; uniform sampler2D objectShadowTexture;
uniform float resolution; uniform float time; uniform float normalScale; uniform float opticsEnable; uniform vec3 lightDir;
in vec2 vUv; out vec4 fragColor;
void main() {
float tx = 1.0 / max(resolution, 1.0);
vec4 c = texture(stateTex, vUv);
float focus = abs(texture(stateTex, vUv + vec2(tx, 0.0)).x + texture(stateTex, vUv - vec2(tx, 0.0)).x + texture(stateTex, vUv + vec2(0.0, tx)).x + texture(stateTex, vUv - vec2(0.0, tx)).x - c.x * 4.0);
vec3 n = normalize(vec3(c.z * normalScale, 1.0, c.w * normalScale));
vec3 ray = refract(-normalize(lightDir), n, 1.0 / 1.333);
float facing = max(0.0, dot(normalize(vec3(-ray.x, max(ray.y, 0.05), -ray.z)), n));
float shimmer = 0.5 + 0.5 * sin(vUv.x * 41.0 + vUv.y * 37.0 + time * 2.4 + c.x * 180.0);
float intensity = smoothstep(0.001, 0.028, focus * 0.72 + length(c.zw) * 0.035) * (0.52 + 0.48 * shimmer) * (0.58 + 0.42 * facing);
intensity *= 1.0 - texture(objectShadowTexture, vUv).r * 0.82 * step(0.5, opticsEnable);
fragColor = vec4(mix(vec3(0.44, 0.95, 1.0), vec3(1.0, 0.78, 0.42), clamp(intensity * 1.8, 0.0, 1.0)) * intensity, 1.0);
}`;

  const SHADOW_FRAGMENT = HEAD + `uniform float objectKind; uniform float objectRadius; uniform float objectHalfX; uniform float objectHalfZ;
uniform float objectCenterX; uniform float objectCenterZ; uniform float poolWidth; uniform float poolLength;
in vec2 vUv; out vec4 fragColor;
void main() {
float w = max(poolWidth, 0.001), l = max(poolLength, 0.001);
float soft = max(objectRadius / l * 0.55, 0.018);
float radius = objectKind > 1.5 ? max(max(objectHalfX / w, objectHalfZ / l) * 0.6, soft) : soft;
float d = length((vUv - (vec2(objectCenterX / w, objectCenterZ / l) * 0.5 + 0.5)) * vec2(w / l, 1.0));
float mask = 1.0 - smoothstep(radius, radius + max(radius * 1.2, 0.02), d), core = 1.0 - smoothstep(radius * 0.38, radius, d);
fragColor = vec4(vec3(mask * (0.42 + 0.58 * core)), 1.0);
}`;

  const COMPOUND_FRAGMENT = HEAD + `uniform float sphereCount; uniform vec4 spheres[32]; uniform float objectCenterX; uniform float objectCenterZ;
uniform float objectTop; uniform float poolWidth; uniform float poolLength;
in vec2 vUv; out vec4 fragColor;
void main() {
float w = max(poolWidth, 0.001), l = max(poolLength, 0.001), mask = 0.0, core = 0.0;
for (int i = 0; i < int(sphereCount); i++) {
  vec2 at = vec2((objectCenterX + spheres[i].x) / w, (objectCenterZ + spheres[i].z) / l) * 0.5 + 0.5;
  float r = max(spheres[i].w / l * 0.72, 0.012), d = length((vUv - at) * vec2(w / l, 1.0));
  mask = max(mask, 1.0 - smoothstep(r, r + max(r * 1.25, 0.018), d)); core = max(core, 1.0 - smoothstep(r * 0.42, r, d));
}
fragColor = vec4(vec3(mask * (0.42 + 0.58 * core) * smoothstep(-0.08, 0.16, objectTop)), 1.0);
}`;

  const OBJECT_VERTEX = HEAD + `uniform mat4 mvp; uniform mat4 modelMatrix; uniform mat3 normalMatrix;
in vec3 position; in vec3 normal; in vec2 uv;
out vec3 vWorld; out vec3 vNormal; out vec2 vUv;
void main() { vec4 world = modelMatrix * vec4(position, 1.0); vWorld = world.xyz; vUv = uv; vNormal = normalMatrix * normal; gl_Position = mvp * world; }`;

  const OBJECT_FRAGMENT = HEAD + `uniform sampler2D stateTex; uniform sampler2D causticTexture;
uniform float poolWidth; uniform float poolLength; uniform vec3 lightDir; uniform vec4 baseColor; uniform float isTexturePass; uniform float texturePassMode;
in vec3 vWorld; in vec3 vNormal; in vec2 vUv;
out vec4 fragColor;
void main() {
vec2 size = vec2(poolWidth, poolLength) * 2.0;
bool submerged = vWorld.y < texture(stateTex, vWorld.xz / size + 0.5).x;
if (isTexturePass > 0.5 && texturePassMode > 1.5 && submerged) discard;
vec3 light = -refract(-normalize(lightDir), vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
float diffuse = max(dot(normalize(vNormal), light), 0.0) * 0.5;
if (submerged) diffuse *= texture(causticTexture, 0.75 * (vWorld.xz - vWorld.y * light.xz / light.y) / size + 0.5).x * 4.0;
vec3 color = baseColor.rgb * 0.7 + diffuse;
fragColor = vec4(submerged ? color * vec3(0.48, 1.08, 1.2) : color, baseColor.a);
}`;

  // The mesh seen along the refracted light, flattened into the shadow target.
  const MESH_SHADOW_VERTEX = HEAD + `uniform vec3 lightDir; uniform float poolWidth; uniform float poolLength;
in vec3 position;
void main() { vec3 ray = refract(-normalize(lightDir), vec3(0.0, 1.0, 0.0), 1.0 / 1.333); float y = abs(ray.y) > 0.0001 ? ray.y : -0.0001;
vec2 p = 0.75 * (position.xz - position.y * ray.xz / y); gl_Position = vec4(p / max(vec2(poolWidth, poolLength), vec2(0.0001)), 0.0, 1.0); }`;
  const MESH_SHADOW_FRAGMENT = HEAD + "out vec4 fragColor;\nvoid main() { fragColor = vec4(1.0); }";

  // [vertex, fragment] of each pass the renderer compiles, by the name its *VertexGLES and *FragmentGLES fields carry.
  const PASSES: Record<string, string[]> = {
    simulation: [SCREEN, SIM.simulation], normal: [SCREEN, SIM.normal], seed: [SCREEN, SIM.seed], drop: [SCREEN, SIM.drop],
    displacement: [SCREEN, SIM.displacement], pool: [POOL_VERTEX, POOL_FRAGMENT], surface: [SURFACE_VERTEX, surfaceFragment(false)],
    surfaceBelow: [SURFACE_VERTEX, surfaceFragment(true)], caustics: [SCREEN, CAUSTICS_FRAGMENT], objectShadow: [SCREEN, SHADOW_FRAGMENT],
    compoundShadow: [SCREEN, COMPOUND_FRAGMENT], objectMaterial: [OBJECT_VERTEX, OBJECT_FRAGMENT],
  };

  // The renderer sets uniforms by the names a pass descriptor lists, so a built-in pass lists its own, one per `uniform` keyword.
  function describe(sources: string[]) {
    const fields = new Map<string, any>();
    for (const source of sources) for (const [, type, name, count] of source.matchAll(/\buniform\s+(float|vec[234]|mat[34])\s+(\w+)(?:\[(\d+)\])?/g)) {
      fields.set(name, { name, type, count: Number(count) || 0 });
    }
    return { uniformBlock: { fields: [...fields.values()] }, states: [{ gl: { uniform: "stateTex", unit: 0 } }] };
  }

  // complete fills every pass the entry carries no shader for: its *GLES pair, else its *GLSL pair, else the built-in.
  function complete(entry: any, authored: any) {
    const out = Object.assign({}, entry), own = authored || {};
    const descriptors = Object.assign({}, own.shaderDescriptors || entry.shaderDescriptors);
    for (const pass in PASSES) {
      const vertex = own[pass + "VertexGLES"] || own[pass + "VertexGLSL"], fragment = own[pass + "FragmentGLES"] || own[pass + "FragmentGLSL"];
      out[pass + "VertexGLES"] = vertex || PASSES[pass][0];
      out[pass + "FragmentGLES"] = fragment || PASSES[pass][1];
      if (!(vertex || fragment) || !descriptors[pass]) descriptors[pass] = describe([out[pass + "VertexGLES"], out[pass + "FragmentGLES"]]);
    }
    const builtinShadow = !(own.objectMeshShadowFragmentGLES || own.objectMeshShadowFragmentGLSL);
    out.objectMeshShadowVertexGLES = builtinShadow ? MESH_SHADOW_VERTEX : own.objectMeshShadowVertexGLES || own.objectMeshShadowVertexGLSL;
    out.objectMeshShadowFragmentGLES = builtinShadow ? MESH_SHADOW_FRAGMENT : own.objectMeshShadowFragmentGLES || own.objectMeshShadowFragmentGLSL;
    if (builtinShadow) descriptors.objectMeshShadow = describe([MESH_SHADOW_VERTEX]);
    out.shaderDescriptors = descriptors;
    // With the built-in object shader the scene's own mesh is the only object that shows, as on WebGPU.
    out.hideObject = !(own.objectMaterialFragmentGLES || own.objectMaterialFragmentGLSL);
    return out;
  }

  const idOf = (entry: any, index: number) => entry?.id || "scene-water-" + index;
  // What a renderer only reads when it is made; a change makes it anew.
  const signature = (e: any) => JSON.stringify([e.resolution, e.surfaceResolution, e.causticsResolution, e.objectTextureResolution,
    e.objectTexturePixelBudget, e.objectShadowResolution, e.objectTextureResolutionMode, e.cubeMap, e.tileTexture, e.poolWidth, e.poolLength, e.seedDrops]);

  // live turns a normalized entry into the one the passes read this frame.
  function live(entry: any, record: any, bundle: any, canvas: any, seconds: number) {
    const common = window.__gosx_scene3d_water_common, out = Object.assign({}, entry);
    common.check(entry);
    const kind = common.objectKind(entry), center = common.objectCenter(entry, seconds);
    const poolWidth = Number(entry.poolWidth) || 1, poolLength = Number(entry.poolLength) || 1;
    // The solver works in pool coordinates from -1 to 1.
    const inPool = (e: any) => Object.assign({}, e, {
      objectKind: ["none", "sphere", "cube", "mesh"][common.objectKind(e)],
      objectX: e.objectX / poolWidth, objectZ: e.objectZ / poolLength, objectPreviousSet: true,
      objectPreviousX: (e.objectPreviousSet ? e.objectPreviousX || 0 : e.objectX) / poolWidth,
      objectPreviousY: e.objectPreviousSet ? e.objectPreviousY || 0 : e.objectY,
      objectPreviousZ: (e.objectPreviousSet ? e.objectPreviousZ || 0 : e.objectZ) / poolLength,
      objectRadius: (e.objectRadius || (kind === 1 ? 0.25 : 0.31)) / poolLength,
      objectHalfSizeX: (e.objectHalfSizeX || e.objectRadius || 0.31) / poolWidth, objectHalfSizeY: e.objectHalfSizeY || e.objectRadius || 0.31,
      objectHalfSizeZ: (e.objectHalfSizeZ || e.objectRadius || 0.31) / poolLength,
      objectDisplacementSpheres: (e.objectDisplacementSpheres || []).slice(0, 32).map((s: any) => (
        { offsetX: s.offsetX / poolWidth, offsetY: s.offsetY, offsetZ: s.offsetZ / poolLength, radius: s.radius / poolLength })),
    });
    out.objectDisplacementEvents = (entry.objectDisplacementEvents || []).map((event: any) => Object.assign(
      inPool(Object.assign({}, entry, { objectPreviousSet: false }, event, { objectPreviousSet: true })), { id: event.id }));
    out.objectKind = ["none", "sphere", "cube", "mesh"][kind];
    Object.assign(out, { objectX: center.x, objectY: center.y, objectZ: center.z });
    // A moved object pushes the water from where it was.
    const at = [center.x, center.y, center.z].join();
    out.objectMove = null;
    if (kind && record.at !== undefined && record.at !== at && !entry.objectDisplacementEvents?.length) {
      out.objectMove = inPool(Object.assign({}, out, { objectPreviousSet: true, objectPreviousX: record.center.x, objectPreviousY: record.center.y, objectPreviousZ: record.center.z }));
    }
    record.at = at; record.center = center;
    const mesh = common.meshes(bundle?.meshObjects, entry)[0];
    const id = mesh ? common.meshID(mesh) : "";
    out.meshID = id && (kind === 3 || !/^float-(sphere|cube)/.test(id)) ? id : "";
    if (/^(viewport|auto|upstream)$/i.test(entry.objectTextureResolutionMode || "")) {
      const budget = entry.objectTexturePixelBudget ? Math.floor(Math.sqrt(entry.objectTexturePixelBudget / 3)) : 1024;
      out.viewportSide = Math.max(1, Math.min(1024, budget, Math.max(canvas.width, canvas.height)));
      out.objectTextureResolution = 1024;
    }
    return out;
  }

  // create draws every WaterSystem of the frame with factory, one renderer each; only the first clears.
  function create(factory: any, gl: any, canvas: any, props: any) {
    const scene = props?.scene || props;
    const raw: any[] = (scene?.waterSystems || []).filter(Boolean);
    if (!raw.length) return null;
    const authored = new Map(raw.map((entry, i) => [idOf(entry, i), entry]));
    const normalize = window.__gosx_scene3d_api.normalizeSceneWaterSystemEntry;
    const records = new Map<string, any>();
    let lifecycle: any = null;
    function build(entry: any, id: string, record: any) {
      const passes = complete(entry, authored.get(id));
      record.entry = passes;
      record.signature = signature(entry);
      record.renderer = factory(gl, canvas, passes);
      if (record.renderer && lifecycle) record.renderer.setLifecycle?.(lifecycle);
      return record.renderer;
    }
    function draw(bundle: any, viewport: any, frameMeta: any) {
      const list: any[] = bundle?.waterSystems?.length ? bundle.waterSystems : raw.map((e, i) => normalize(e, i, null));
      const seconds = (Number.isFinite(frameMeta?.nowMS) ? frameMeta.nowMS : performance.now()) / 1000;
      const seen = new Set<string>();
      let outcome: any = "submitted";
      list.forEach((entry: any, index: number) => {
        const id = idOf(entry, index);
        seen.add(id);
        let record = records.get(id);
        if (!record) records.set(id, record = { renderer: null });
        const next = live(entry, record, bundle, canvas, seconds);
        if (record.renderer && record.signature !== signature(entry)) { record.renderer.dispose(); record.renderer = null; }
        if (!record.renderer && !build(entry, id, record)) return;
        Object.assign(record.entry, next);
        const meta = index ? Object.assign({}, frameMeta, { compositeWorld: true, clearComposite: false }) : frameMeta;
        const result = record.renderer.render(Object.assign({}, bundle, { waterSystems: [record.entry] }), viewport, meta);
        if (result !== "submitted") outcome = result;
      });
      records.forEach((record, id) => { if (!seen.has(id)) { record.renderer?.dispose(); records.delete(id); } });
      return outcome;
    }
    const first = normalize(raw[0], 0, null), record = { renderer: null as any };
    if (!build(first, idOf(raw[0], 0), record)) return null;
    records.set(idOf(raw[0], 0), record);
    const primary = () => records.values().next().value?.renderer;
    return {
      kind: "webgl",
      supportsRetainedGeometry: false,
      isWaterForced: true,
      render: draw,
      getFailureReason: () => primary()?.getFailureReason?.() || "",
      getStats: () => primary()?.getStats?.(),
      setLifecycle(next: any) { lifecycle = next; records.forEach(r => r.renderer?.setLifecycle?.(next)); },
      dispose() { records.forEach(r => r.renderer?.dispose()); records.clear(); },
    };
  }

  window.__gosx_scene3d_webgl_water_api = { create, complete, passes: PASSES };
})();

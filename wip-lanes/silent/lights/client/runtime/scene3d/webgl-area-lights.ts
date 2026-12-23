// Area lights on WebGL2, drawn in the forward pass: every light is a quad that
// the rect-light BRDF integrates. The hair-SSS chunk packs the list for this
// renderer and for the WebGPU pass alike, so both read one layout.
const GLSL_AREA_LIGHTS = `
// Range and decay of a panel, by the distance to its centre. A decay of 2 is the
// panel's own falloff; a range of 0 is no limit.
float gosxRectFade(float dist, float range, float decay) {
    float fade = pow(max(dist, 1.0), 2.0 - decay);
    if (range > 0.0) { float ratio = clamp(1.0 - pow(dist / range, 4.0), 0.0, 1.0); fade *= ratio * ratio; }
    return fade;
}
vec3 gosxRectLight(vec3 d, vec3 dir, vec2 size, vec3 n, vec3 v, vec3 base, vec3 through,
                   float rough, vec3 f0rgb, float f90, out vec3 spec) {
    spec = vec3(0);
    if (min(size.x,size.y) <= 0.0) return spec;
    dir = dot(dir,dir) > 1e-12 ? normalize(dir) : vec3(0,-1,0);
    vec3 right = normalize(cross(abs(dir.z) > 0.9 ? vec3(1,0,0) : vec3(0,0,1), dir));
    vec3 up = cross(right, dir);
    return gosxQuadLight(d, dir, right * (0.5 * size.x), up * (0.5 * size.y), n, v, base, through, rough, f0rgb, f90, spec);
}

#define GOSX_AREA_CAP 32
uniform int u_areaCount;
uniform vec4 u_area[GOSX_AREA_CAP * 4];
vec3 gosxAreaLights(vec3 p, vec3 n, vec3 v, vec3 base, vec3 through, float rough, vec3 f0rgb, float f90,
                    float viewDepth, out vec3 spec) {
    vec3 sum = vec3(0);
    spec = vec3(0);
    for (int i = 0; i < GOSX_AREA_CAP; i++) {
        if (i >= u_areaCount) break;
        // centre and width, facing and height, tangent and shape, colour and flags
        vec4 a = u_area[4 * i], b = u_area[4 * i + 1], c = u_area[4 * i + 2], k = u_area[4 * i + 3];
        int kind = int(c.w + 0.5), flags = int(k.w + 0.5);
        vec3 d = a.xyz - p;
        vec3 ln = dot(b.xyz, b.xyz) > 1e-12 ? normalize(b.xyz) : vec3(0, -1, 0);
        vec3 lt = kind == 2 ? c.xyz : c.xyz - ln * dot(c.xyz, ln);
        if (dot(lt, lt) < 1e-6) lt = cross(abs(ln.y) < 0.99 ? vec3(0, 1, 0) : vec3(1, 0, 0), ln);
        lt = normalize(lt);
        vec2 size = vec2(a.w, b.w) * 0.5;
        if (kind == 1) size = vec2(max(size.x, size.y) * 0.8862269); // the square of the disk's area
        vec3 w = lt * size.x, h = cross(lt, ln) * size.y;
        if (kind == 2) { // the strip of the tube that faces this point
            h = cross(lt, d);
            if (dot(h, h) < 1e-10) continue;
            h = normalize(h) * b.w;
        }
        if ((kind == 2 || (flags & 1) == 1) && dot(cross(h, w), d) > 0.0) h = -h;
        vec3 s;
        vec3 lit = gosxQuadLight(d, normalize(cross(h, w)), w, h, n, v, base, through, rough, f0rgb, f90, s);
        if (flags > 1 && u_receiveShadow) {
            float shadow = flags < 4 ? shadowFactorSlot0(viewDepth) : shadowFactorSlot1(viewDepth);
            lit *= shadow;
            s *= shadow;
        }
        sum += lit * k.rgb;
        spec += s * k.rgb;
    }
    return sum;
}
`;

// Uniform vectors are scarce on small devices, which draw the first 8 lights.
function sceneWebGLAreaLightSource(gl: any, source: string): string {
  if (gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS) >= 1024) return source;
  return source.replace("#define GOSX_AREA_CAP 32", "#define GOSX_AREA_CAP 8");
}

// The scene's lights, then one for each shadow-casting area light.
function sceneWebGLShadowLights(bundle: any): any[] {
  const lights = Array.isArray(bundle.lights) ? bundle.lights : [];
  return (window as any).__gosx_scene3d_hair_sss_wgpu_api?.areaShadowLights(lights, bundle.environment?.areaLights) || lights;
}

function sceneWebGLUploadAreaLights(gl: any, uniforms: any, environment: any, shadowLightIndices: number[], lights: any[]): void {
  if (!uniforms.areaCount) return;
  const api = (window as any).__gosx_scene3d_hair_sss_wgpu_api;
  const authored = environment?.areaLights;
  if (!api || !authored?.length || environment.hairSSS?.ltcAreaLights === false) {
    gl.uniform1i(uniforms.areaCount, 0);
    return;
  }
  const packed = api.packAreaLights(authored);
  const count = Math.min(packed.count, gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS) >= 1024 ? 32 : 8);
  const data: Float32Array = packed.buffer;
  const kinds = new Uint32Array(data.buffer);
  for (let i = 0; i < count; i++) data[i * 16 + 11] = kinds[i * 16 + 11]!;
  api.warnAreaShadows(lights, shadowLightIndices);
  shadowLightIndices.forEach((index, slot) => {
    const light = lights[index]?.areaLight;
    if (light >= 0 && light < count) data[light * 16 + 15]! += 2 * (slot + 1);
  });
  gl.uniform1i(uniforms.areaCount, count);
  gl.uniform4fv(uniforms.area, data);
}

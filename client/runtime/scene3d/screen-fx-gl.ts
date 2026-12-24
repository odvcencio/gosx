// The post passes of screen-fx.ts: the GLSL ES 3.00 counterparts of
// gtao-wgpu.ts, ssr-wgpu.ts and the glare of optics-tonemap-wgpu.mts. The
// renderer hands the view reconstruction helpers over in state.viewGLSL.
// Framebuffer rows run bottom to top, so texture y and view y point the same way.
(() => {
  const w = window as any;
  const api = w.__gosx_scene3d_screen_fx_api;
  if (!api || api.webgl.gtao) return;

  const VERTEX = `#version 300 es
out vec2 v_uv;
void main() {
  v_uv = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(v_uv * 2.0 - 1.0, 0.0, 1.0);
}`;
  const HEAD = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_texture;
`;
  const NOISE = `
float screenNoise(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }`;
  const OCT = `
vec2 octEncode(vec3 n0) {
  vec3 n = n0 / max(abs(n0.x) + abs(n0.y) + abs(n0.z), 1e-5);
  vec2 p = n.z < 0.0 ? (1.0 - abs(n.yx)) * sign(n.xy) : n.xy;
  return p * 0.5 + 0.5;
}
vec3 octDecode(vec2 e) {
  vec2 f = e * 2.0 - 1.0;
  vec3 n = vec3(f, 1.0 - abs(f.x) - abs(f.y));
  if (n.z < 0.0) n.xy = (1.0 - abs(n.yx)) * sign(n.xy);
  return normalize(n);
}`;

  // Jimenez 2016: the visible arc of each slice between its two horizons.
  const INTEGRATE = (view: string): string => HEAD + view + NOISE + OCT + `
uniform vec4 u_settings; // radius, intensity, bias, falloff
uniform vec2 u_count;    // slices, steps
const float PI = 3.14159265, HALF_PI = 1.57079633;
float arc(float h, float n) { return 0.25 * (-cos(2.0 * h - n) + cos(n) + 2.0 * h * sin(n)); }
float depthAt(vec2 uv) { return texture(u_depthTexture, uv).r; }
// The step to the neighbor on the side where the depths form a straight line, as they do
// on a flat surface. The nearer neighbor can lie on a wall behind the last floor pixel.
vec3 surfaceStep(vec2 uv, vec2 texel, vec3 p) {
  vec2 a = uv - texel, b = uv + texel;
  float depth = depthAt(uv), before = depthAt(a), after = depthAt(b);
  float bendA = abs(2.0 * before - depthAt(a - texel) - depth), bendB = abs(2.0 * after - depthAt(b + texel) - depth);
  // A wire two pixels wide bends alike on both sides. Its own pixel is the nearer one.
  bool alike = abs(bendA - bendB) <= 0.2 * max(bendA, bendB);
  bool ahead = min(a.x, a.y) < 0.0 || (max(b.x, b.y) < 1.0 &&
    (alike ? abs(after - depth) < abs(before - depth) : bendB < bendA));
  return ahead ? postViewPosition(b, after) - p : p - postViewPosition(a, before);
}
vec3 surfaceNormal(vec2 uv, vec3 p) {
  vec2 texel = 1.0 / vec2(textureSize(u_depthTexture, 0));
  vec3 n = cross(surfaceStep(uv, vec2(texel.x, 0.0), p), surfaceStep(uv, vec2(0.0, texel.y), p));
  return n / max(length(n), 0.000001); // x and y point right and up, so it faces the camera
}
// Only a sample that stands above the surface hides it. Its depth belongs to the middle
// of its pixel; taken anywhere else, a floor at a flat angle rises above itself.
vec2 pixelMiddle(vec2 uv) {
  vec2 size = vec2(textureSize(u_depthTexture, 0));
  return (min(floor(uv * size), size - 1.0) + 0.5) / size;
}
float tap(vec2 offset, vec3 p, vec3 normal, vec3 V, float range, float horizon) {
  vec2 uv = v_uv + offset;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return horizon;
  float depth = texture(u_depthTexture, uv).r;
  if (depth >= 0.99999) return horizon;
  vec3 delta = postViewPosition(pixelMiddle(uv), depth) - p;
  float distance = length(delta), bias = max(u_settings.z, 0.0001);
  if (dot(delta, normal) <= bias * distance) return horizon;
  float found = dot(delta / max(distance, 1e-5), V) - bias;
  return max(horizon, mix(horizon, found, smoothstep(0.0, 1.0, 1.0 - distance / range)));
}
void main() {
  float depth = texture(u_depthTexture, v_uv).r;
  if (depth >= 0.99999) { fragColor = vec4(1.0, 0.5, 0.5, 1.0); return; }
  vec2 middle = pixelMiddle(v_uv);
  vec3 p = postViewPosition(middle, depth);
  vec3 normal = surfaceNormal(middle, p);
  vec3 V = u_projection[2][3] == 0.0 ? vec3(0.0, 0.0, 1.0) : normalize(-p);
  vec2 texel = 1.0 / vec2(textureSize(u_depthTexture, 0));
  int slices = int(clamp(u_count.x, 1.0, 8.0)), steps = int(clamp(u_count.y, 2.0, 12.0));
  float pixels = clamp(clamp(u_settings.x, 1.0, 64.0) * 4.0, 4.0, 96.0);
  float viewRadius = max(0.15, abs(u_projection[2][3] * p.z + u_projection[3][3]) * pixels * texel.y / max(abs(u_projection[1][1]), 0.1));
  float range = viewRadius * max(u_settings.w, 0.05);
  float turn = screenNoise(gl_FragCoord.xy) * PI, jitter = screenNoise(gl_FragCoord.xy + vec2(17.0, 31.0));
  float visible = 0.0, lengths = 0.0, weight = 0.0;
  vec3 bent = normal;
  for (int s = 0; s < slices; s++) {
    float phi = turn + float(s) / float(slices) * PI;
    vec2 direction = vec2(cos(phi), sin(phi));
    vec3 axis = cross(vec3(direction, 0.0), V);
    axis = length(axis) > 1e-5 ? normalize(axis) : vec3(0.0, 1.0, 0.0);
    vec3 flatNormal = normal - axis * dot(normal, axis);
    float flatLength = length(flatNormal);
    float n = sign(dot(flatNormal, cross(V, axis))) * acos(clamp(dot(flatNormal, V) / max(flatLength, 1e-5), -1.0, 1.0));
    float ahead = -1.0, behind = -1.0;
    for (int k = 0; k < steps; k++) {
      float fraction = (float(k) + jitter) / float(steps);
      vec2 offset = direction * (mix(fraction, fraction * fraction, 0.55) * pixels) * texel;
      ahead = tap(offset, p, normal, V, range, ahead);
      behind = tap(-offset, p, normal, V, range, behind);
    }
    float h1 = n + max(-acos(clamp(behind, -1.0, 1.0)) - n, -HALF_PI);
    float h2 = n + min(acos(clamp(ahead, -1.0, 1.0)) - n, HALF_PI);
    float open = arc(n - HALF_PI, n) + arc(n + HALF_PI, n);
    float access = clamp((arc(h1, n) + arc(h2, n)) / max(open, 1e-4), 0.0, 1.0);
    visible += access * flatLength;
    lengths += flatLength;
    weight += access;
    float between = (h1 + h2) * 0.5;
    bent += normalize(V * cos(between) + normalize(cross(V, axis)) * sin(between)) * access;
  }
  float ao = clamp(1.0 - (1.0 - clamp(visible / max(lengths, 1e-4), 0.0, 1.0)) * clamp(u_settings.y, 0.0, 2.0), 0.04, 1.0);
  fragColor = vec4(ao, octEncode(normalize(mix(normal, normalize(bent), clamp(weight / float(slices), 0.0, 1.0)))), 1.0);
}`;

  // Depth-aware blur, then occlusion of the ambient share of the light only.
  const DENOISE = (view: string): string => HEAD + view + OCT + `
uniform sampler2D u_ao;
uniform vec3 u_ambient;
uniform vec2 u_params; // blur, indirect strength
vec3 bounce(float ao, vec3 albedo) {
  vec3 a = 2.0404 * albedo - 0.3324, b = -4.7951 * albedo + 0.6417, c = 2.7552 * albedo + 0.6903;
  return clamp(((ao * a + b) * ao + c) * ao, vec3(0.04), vec3(1.0));
}
float viewZ(vec2 uv) { return postViewPosition(uv, texture(u_depthTexture, uv).r).z; }
void main() {
  vec4 color = texture(u_texture, v_uv);
  if (texture(u_depthTexture, v_uv).r >= 0.99999) { fragColor = color; return; }
  vec4 centre = texture(u_ao, v_uv);
  vec3 bentNormal = octDecode(centre.gb);
  float z = viewZ(v_uv), total = centre.r, weight = 1.0;
  vec2 bent = centre.gb;
  float blur = clamp(u_params.x, 0.0, 2.0);
  if (blur > 0.01) {
    vec2 texel = blur / vec2(textureSize(u_ao, 0));
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 uv = clamp(v_uv + vec2(float(x), float(y)) * texel, vec2(0.0), vec2(1.0));
      vec4 s = texture(u_ao, uv);
      float difference = abs(viewZ(uv) - z) / max(abs(z), 0.25);
      float k = exp(-0.5 * float(x * x + y * y)) * exp(-difference * 24.0) * pow(max(dot(octDecode(s.gb), bentNormal), 0.0), 4.0);
      total += s.r * k; bent += s.gb * k; weight += k;
    }
  }
  float ao = clamp(total / weight, 0.04, 1.0);
  vec3 direction = octDecode(bent / weight);
  vec3 ambient = min(color.rgb, max(u_ambient, vec3(0.0)));
  vec3 albedo = clamp(ambient * clamp(0.5 + 0.5 * direction, vec3(0.0), vec3(1.0)), vec3(0.0), vec3(0.95));
  float facing = clamp(bentNormal.z, 0.0, 1.0);
  float specular = clamp(pow(facing + ao, exp2(-17.0)) - 1.0 + ao, 0.0, 1.0);
  vec3 occluded = mix(ambient, ambient * bounce(ao, albedo), clamp(u_params.y, 0.0, 1.0));
  fragColor = vec4(max(color.rgb - ambient, vec3(0.0)) + occluded * min(1.0, specular / max(ao, 0.04)), color.a);
}`;

  // Linear march with binary refinement; a ray that misses keeps the lit picture.
  const REFLECT = (view: string): string => HEAD + view + NOISE + `
uniform sampler2D u_surface; // perceptual roughness of each pixel
uniform vec4 u_settings0; // max distance, thickness, roughness limit, intensity
uniform vec4 u_settings1; // max steps, binary steps, edge fade, has surface
vec3 project(vec3 p) {
  vec4 clip = u_projection * vec4(p, 1.0);
  return clip.w <= 0.0001 ? vec3(-1.0) : clip.xyz / clip.w * 0.5 + 0.5;
}
bool inside(vec3 s) { return all(greaterThanEqual(s, vec3(0.0))) && all(lessThanEqual(s, vec3(1.0))); }
// How far the ray point lies behind the surface seen at its pixel.
float behind(vec3 ray, vec3 s) {
  float depth = texture(u_depthTexture, s.xy).r;
  return depth >= 0.99999 ? -1.0 : postViewPosition(s.xy, depth).z - ray.z;
}
void main() {
  vec4 base = texture(u_texture, v_uv);
  fragColor = base;
  float depth = texture(u_depthTexture, v_uv).r;
  if (depth >= 0.99999) return;
  float rough = u_settings1.w > 0.5 ? texture(u_surface, v_uv).r : 0.2;
  float limit = u_settings0.z;
  if (rough >= limit) return;
  vec3 p = postViewPosition(v_uv, depth), n = postViewNormal(v_uv, p);
  vec3 V = u_projection[2][3] == 0.0 ? vec3(0.0, 0.0, -1.0) : normalize(p);
  vec3 R = normalize(reflect(V, n));
  if (R.z >= 0.45) return;
  float reach = clamp(u_settings0.x, 0.5, 256.0), thickness = max(u_settings0.y, 0.005);
  int steps = int(clamp(u_settings1.x, 4.0, 64.0)), refinements = int(clamp(u_settings1.y, 0.0, 12.0));
  float jitter = screenNoise(gl_FragCoord.xy);
  float angle = 0.22 * rough * rough * sqrt(jitter), phi = 6.2831853 * fract(jitter + 0.6180339);
  vec3 tangent = normalize(cross(R, abs(R.z) > 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0)));
  vec3 direction = normalize(R + angle * (cos(phi) * tangent + sin(phi) * cross(R, tangent)));
  vec3 start = p + n * 0.03;
  float stride = reach / float(steps), before = 0.0, found = -1.0;
  vec2 hit = vec2(0.0);
  bool front = true;
  for (int i = 0; i < steps; i++) {
    float t = stride * (float(i) + 0.5 + 0.5 * jitter);
    vec3 ray = start + direction * t, s = project(ray);
    if (!inside(s)) break;
    float d = behind(ray, s);
    if (d > 0.0 && front) {
      float low = before, high = t;
      vec3 at = s;
      for (int b = 0; b < refinements; b++) {
        float middle = 0.5 * (low + high);
        vec3 r = start + direction * middle, m = project(r);
        if (behind(r, m) >= 0.0) { high = middle; at = m; } else low = middle;
      }
      if (behind(start + direction * high, at) < thickness) { found = high; hit = at.xy; break; }
    }
    front = d <= 0.0;
    before = t;
  }
  if (found < 0.0) return;
  float edge = max(u_settings1.z, 0.01);
  float edgeWeight = smoothstep(0.0, edge, min(min(hit.x, 1.0 - hit.x), min(hit.y, 1.0 - hit.y)));
  float fresnel = 0.04 + 0.96 * pow(1.0 - clamp(dot(n, -V), 0.0, 1.0), 5.0);
  float confidence = clamp(edgeWeight * (1.0 - smoothstep(reach * 0.65, reach, found)) * fresnel *
    (1.0 - smoothstep(limit * 0.7, max(limit, 0.05), rough)) * smoothstep(0.45, 0.15, R.z), 0.0, 1.0);
  if (confidence <= 0.001) return;
  vec2 cone = clamp(rough * rough * limit * 22.0, 0.0, 12.0) / vec2(textureSize(u_texture, 0));
  vec3 sum = vec3(0.0);
  float weight = 0.0;
  for (int i = 0; i < 5; i++) {
    vec2 disk = i == 0 ? vec2(0.0) : vec2(i == 1 || i == 3 ? 0.7 : -0.7, i < 3 ? 0.7 : -0.7);
    vec3 c = max(texture(u_texture, clamp(hit + disk * cone, vec2(0.0), vec2(1.0))).rgb, vec3(0.0));
    float k = (i == 0 ? 2.0 : 1.0) / (1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722)));
    sum += c * k; weight += k;
  }
  fragColor = vec4(mix(base.rgb, sum / weight, clamp(confidence * u_settings0.w, 0.0, 0.95)), base.a);
}`;

  const GLARE = HEAD + `
uniform vec3 u_params; // strength, chromatic, horizontal stretch
vec3 highlight(vec2 offset) {
  vec3 safe = max(texture(u_texture, v_uv + offset).rgb, vec3(0.0));
  float luma = dot(safe, vec3(0.2126, 0.7152, 0.0722));
  float soft = clamp(luma - 0.5, 0.0, 1.0);
  return mix(vec3(luma), safe, clamp(u_params.y, 0.0, 1.0)) * max(luma - 1.0, soft * soft * 0.5) / max(luma, 1e-4);
}
void main() {
  vec4 color = texture(u_texture, v_uv);
  vec2 texel = 1.0 / vec2(textureSize(u_texture, 0));
  float width = clamp(u_params.z, 0.05, 16.0);
  vec3 glare = vec3(0.0);
  if (width <= 1.0) {
    vec2 s = texel * vec2(width, 1.0) * 3.0;
    glare = (highlight(s * vec2(1.0, 0.0)) + highlight(s * vec2(-1.0, 0.0)) + highlight(s * vec2(2.0, 0.0)) + highlight(s * vec2(-2.0, 0.0))) * 0.14 +
      (highlight(s) + highlight(s * vec2(-1.0, 1.0)) + highlight(s * vec2(1.0, -1.0)) + highlight(-s)) * 0.11;
  } else {
    // A stretched kernel reads every texel of its streak once, two per tap, so
    // a source of any width leaves an even band.
    int near = int(ceil(width * 1.5));
    for (int i = 0; i < near * 2; i++) {
      vec2 p = texel * vec2(float(i) * 2.0 + 1.5, 3.0);
      vec3 row = highlight(vec2(p.x, 0.0)) + highlight(vec2(-p.x, 0.0));
      if (i >= near) { glare += row * 0.07; continue; }
      glare += row * 0.21 + (highlight(p) + highlight(vec2(-p.x, p.y)) + highlight(vec2(p.x, -p.y)) + highlight(-p)) * 0.11;
    }
    glare /= float(near);
  }
  fragColor = vec4(color.rgb + glare * max(u_params.x, 0.0), color.a);
}`;

  // program compiles one fullscreen pass; null when the driver refuses it.
  function program(gl: any, name: string, source: string): any {
    const p = gl.createProgram();
    for (const [type, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, source]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      gl.attachShader(p, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.error("[gosx] screen-fx " + name + ": " + gl.getProgramInfoLog(p));
      gl.deleteProgram(p);
      return null;
    }
    return p;
  }

  // fullscreen draws one triangle with the textures bound in the order given.
  function fullscreen(gl: any, p: any, target: any, width: number, height: number, textures: [string, any][], uniforms: (at: (name: string) => any) => void): void {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.drawBuffers([target ? gl.COLOR_ATTACHMENT0 : gl.BACK]);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(p);
    textures.forEach(([name, texture], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(gl.getUniformLocation(p, name), unit);
    });
    uniforms((name: string) => gl.getUniformLocation(p, name));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    for (let unit = textures.length - 1; unit >= 0; unit--) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, null); }
  }

  const num = (value: any, fallback: number): number => {
    const n = Number(value);
    return value === null || value === undefined || value === "" || !Number.isFinite(n) ? fallback : n;
  };

  // The ambient light that occlusion may take away, as the mesh shaders see it.
  function ambientLight(environment: any): number[] {
    const env = environment || {}, color = w.__gosx_scene3d_api?.sceneColorRGBA;
    const rgb = typeof env.ambientColor === "string" && env.ambientColor && color ? color(env.ambientColor, [1, 1, 1, 1]) : [0.22, 0.25, 0.30];
    const linear = String(env.lightModel || "").trim().toLowerCase() === "physical";
    const scale = Math.max(0.05, num(env.ambientIntensity, 0.35) + num(env.envIntensity, 0.35) * 0.5);
    return [0, 1, 2].map((i) => (linear ? (rgb[i] <= 0.04045 ? rgb[i] / 12.92 : Math.pow((rgb[i] + 0.055) / 1.055, 2.4)) : rgb[i]) * scale);
  }

  function occlusion(state: any): any {
    const gl = state.gl;
    let integrate: any = null, denoise: any = null, texture: any = null, fbo: any = null, width = 0, height = 0;
    return {
      apply(effect: any, inputTex: any, targetFBO: any, outW: number, outH: number, depthTex: any, frame: any): boolean {
        integrate = integrate || program(gl, "gtao", INTEGRATE(state.viewGLSL));
        denoise = denoise || program(gl, "gtao-denoise", DENOISE(state.viewGLSL));
        if (!integrate || !denoise || !frame.projection) return false;
        const sw = state.width || outW, sh = state.height || outH;
        if (sw !== width || sh !== height) {
          width = sw; height = sh;
          gl.deleteTexture(texture);
          texture = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, sw, sh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
          fbo = fbo || gl.createFramebuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        }
        fullscreen(gl, integrate, { fbo }, sw, sh, [["u_depthTexture", depthTex]], (at) => {
          gl.uniformMatrix4fv(at("u_projection"), false, frame.projection);
          gl.uniform4f(at("u_settings"), num(effect.radius, 4), num(effect.intensity, 0.55), num(effect.bias, 0.01), num(effect.falloff, 1));
          gl.uniform2f(at("u_count"), num(effect.slices, 3), num(effect.steps, 6));
        });
        fullscreen(gl, denoise, targetFBO, outW, outH, [["u_texture", inputTex], ["u_depthTexture", depthTex], ["u_ao", texture]], (at) => {
          gl.uniformMatrix4fv(at("u_projection"), false, frame.projection);
          gl.uniform3fv(at("u_ambient"), ambientLight(frame.environment));
          gl.uniform2f(at("u_params"), num(effect.bilateralBlur, 1), num(effect.indirectStrength, 1));
        });
        return true;
      },
      dispose(): void {
        gl.deleteProgram(integrate); gl.deleteProgram(denoise); gl.deleteTexture(texture); gl.deleteFramebuffer(fbo);
        integrate = denoise = texture = fbo = null; width = height = 0;
      },
    };
  }

  api.webgl.ssao = api.webgl.gtao = occlusion;

  api.webgl.ssr = (state: any): any => {
    const gl = state.gl;
    let reflect: any = null;
    return {
      apply(effect: any, inputTex: any, targetFBO: any, outW: number, outH: number, depthTex: any, frame: any): boolean {
        reflect = reflect || program(gl, "ssr", REFLECT(state.viewGLSL));
        if (!reflect || !frame.projection) return false;
        const surface = api.surface ? api.surface(gl) : null;
        fullscreen(gl, reflect, targetFBO, outW, outH, [["u_texture", inputTex], ["u_depthTexture", depthTex], ["u_surface", surface]], (at) => {
          gl.uniformMatrix4fv(at("u_projection"), false, frame.projection);
          gl.uniform4f(at("u_settings0"), num(effect.maxDistance, 24), num(effect.thickness, 0.25), num(effect.roughnessLimit, 0.65), num(effect.intensity, 1));
          gl.uniform4f(at("u_settings1"), num(effect.maxSteps, 32), num(effect.binarySteps, 6), num(effect.edgeFade, 0.15), surface ? 1 : 0);
        });
        return true;
      },
      dispose(): void { gl.deleteProgram(reflect); reflect = null; },
    };
  };

  api.webgl.glare = (state: any): any => {
    const gl = state.gl;
    let glare: any = null;
    return {
      apply(effect: any, inputTex: any, targetFBO: any, outW: number, outH: number): boolean {
        glare = glare || program(gl, "glare", GLARE);
        if (!glare) return false;
        const optics = effect.glare;
        fullscreen(gl, glare, targetFBO, outW, outH, [["u_texture", inputTex]], (at) => {
          gl.uniform3f(at("u_params"), num(optics.glareStrength, 0.16), num(optics.chromaticGlare, 0), num(optics.anamorphicGlare, 1));
        });
        return true;
      },
      dispose(): void { gl.deleteProgram(glare); glare = null; },
    };
  };
})();

// The parts of screen-fx.ts that draw with the scene's own mesh programs, so that
// every material keeps its shader: the roughness of each surface for SSR, and
// weighted blended transparency (scene.WBOIT), the WebGL2 counterpart of
// wboit-wgpu.ts.
(() => {
  const w = window as any;
  const api = w.__gosx_scene3d_screen_fx_api;
  if (!api || api.oit) return;

  const TRANSPARENCY = 1, ROUGHNESS = 2;

  // source wraps a mesh fragment shader so that the uniform below chooses what
  // it writes: its own colour (0, the default), the two transparency sums, or
  // the surface roughness. Other shaders come back unchanged.
  api.source = (text: string): string => {
    const main = /\bvoid\s+main\s*\(\s*(?:void\s*)?\)/;
    const first = /(?:layout\s*\(\s*location\s*=\s*0\s*\)\s*)?\bout\s+(?:(?:highp|mediump|lowp)\s+)?vec4\s+(\w+)\s*;/.exec(text);
    if (!first || !main.test(text)) return text;
    const colour = first[1]!;
    let second = /layout\s*\(\s*location\s*=\s*1\s*\)\s*out\s+(?:\w+\s+)?vec4\s+(\w+)\s*;/.exec(text)?.[1];
    let declare = "";
    if (!second) { second = "gosxSecond"; declare = "layout(location=1) out highp vec4 gosxSecond;\n"; }
    // The PBR shader has a roughness to hand over; the others keep one in the middle.
    declare += "float gosxRoughness = 0.5;\n";
    return text
      .replace(first[0], "layout(location=0) out highp vec4 " + colour + ";\n" + declare)
      .replace(main, "void gosxShade()")
      .replace("roughness = clamp(roughness, 0.04, 1.0);", "$&\n    gosxRoughness = roughness;") + `
uniform highp vec3 gosxScreenPass;
void main() {
  gosxShade();
  if (gosxScreenPass.x == ${ROUGHNESS}.0) { ${colour} = vec4(gosxRoughness, 0.0, 0.0, 1.0); }
  if (gosxScreenPass.x == ${TRANSPARENCY}.0) {
    highp float a = clamp(${colour}.a, 0.0, 1.0);
    highp float z = clamp(gosxScreenPass.z * 0.01 / gl_FragCoord.w, 0.0, 1.0);
    highp float k = clamp(a * pow(min(1.0, a * 10.0) + 0.01, 3.0) * 1e4 * pow(max(0.05, 1.0 - z * 0.9), gosxScreenPass.y), 0.01, 3000.0);
    k = min(k, 16000.0 / max(a * max(${colour}.r, max(${colour}.g, ${colour}.b)), 1.0)); // the sum of four such layers fits a half float
    ${second} = vec4(a * k);
    ${colour} = vec4(${colour}.rgb * a * k, a);
  }
}
`;
  };

  const states = new WeakMap<object, any>();
  function stateFor(gl: any): any {
    let state = states.get(gl);
    if (!state) states.set(gl, state = { programs: new Set(), locations: new WeakMap() });
    return state;
  }

  api.track = (gl: any, program: any): void => { if (program) stateFor(gl).programs.add(program); };

  // setPass writes the mode into every mesh program that has finished linking; a
  // program still compiling draws nothing this frame.
  function setPass(gl: any, mode: number, power: number, scale: number): void {
    const state = stateFor(gl), parallel = gl.getExtension("KHR_parallel_shader_compile");
    const current = gl.getParameter(gl.CURRENT_PROGRAM);
    for (const program of state.programs) {
      if (!gl.isProgram(program)) { state.programs.delete(program); continue; }
      if (parallel && !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR)) continue;
      let location = state.locations.get(program);
      if (location === undefined) {
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) continue;
        state.locations.set(program, location = gl.getUniformLocation(program, "gosxScreenPass"));
      }
      if (!location) continue;
      gl.useProgram(program);
      gl.uniform3f(location, mode, power, scale);
    }
    gl.useProgram(current);
  }

  function texture(gl: any, internal: number, format: number, type: number, width: number, height: number): any {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, type, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return t;
  }

  const active = (effects: any[], kind: string): any => effects.find((e: any) => e && e.kind === kind && e.enabled !== false);
  const num = (value: any, fallback: number, low: number, high: number): number => {
    const n = Number(value);
    return value === undefined || value === null || value === "" || !Number.isFinite(n) ? fallback : Math.max(low, Math.min(high, n));
  };

  // surfaces draws the opaque meshes once more into a roughness picture for SSR,
  // as the WebGPU renderer's normal and roughness pass does.
  api.surfaces = (gl: any, effects: any[], width: number, height: number, draw: () => void): void => {
    if (!active(effects, "ssr")) return;
    const state = stateFor(gl), target = gl.getParameter(gl.FRAMEBUFFER_BINDING), program = gl.getParameter(gl.CURRENT_PROGRAM);
    if (!state.surface || state.width !== width || state.height !== height) {
      if (state.surface) { gl.deleteTexture(state.surface.color); gl.deleteRenderbuffer(state.surface.depth); gl.deleteFramebuffer(state.surface.fbo); }
      const color = texture(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, width, height), depth = gl.createRenderbuffer(), fbo = gl.createFramebuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
      state.surface = { color, depth, fbo };
      state.width = width; state.height = height;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, state.surface.fbo);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.depthMask(true);
    gl.clearBufferfv(gl.COLOR, 0, [1, 0, 0, 1]);
    gl.clearBufferfv(gl.DEPTH, 0, [1]);
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    setPass(gl, ROUGHNESS, 0, 0);
    draw();
    setPass(gl, 0, 0, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.useProgram(program);
  };
  api.surface = (gl: any): any => stateFor(gl).surface?.color || null;

  // release frees the pictures of a renderer that goes away.
  api.release = (gl: any): void => {
    const state = states.get(gl);
    if (!state) return;
    for (const own of [state.surface, state.oit]) {
      if (!own) continue;
      for (const t of [own.color, own.sum, own.weight]) if (t) gl.deleteTexture(t);
      if (own.depth) gl.deleteRenderbuffer(own.depth);
      gl.deleteFramebuffer(own.fbo);
      if (own.vao) gl.deleteVertexArray(own.vao);
    }
    if (state.resolve) gl.deleteProgram(state.resolve);
    state.surface = state.oit = state.resolve = undefined;
  };

  const RESOLVE = [
    "#version 300 es\nvoid main() { vec2 c = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(c * 2.0 - 1.0, 0.0, 1.0); }",
    `#version 300 es
precision highp float;
uniform highp sampler2D u_sum;
uniform highp sampler2D u_weight;
uniform float u_opacity;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 sum = texelFetch(u_sum, p, 0);
  float coverage = (1.0 - clamp(sum.a, 0.0, 1.0)) * u_opacity;
  fragColor = vec4(sum.rgb / max(texelFetch(u_weight, p, 0).r, 1e-5) * coverage, coverage);
}`];

  function resolveProgram(gl: any, state: any): any {
    if (state.resolve !== undefined) return state.resolve;
    const p = gl.createProgram();
    [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER].forEach((type: number, i: number) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, RESOLVE[i]);
      gl.compileShader(shader);
      gl.attachShader(p, shader);
      gl.deleteShader(shader);
    });
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.error("[gosx] screen-fx transparency: " + gl.getProgramInfoLog(p));
      gl.deleteProgram(p);
      return (state.resolve = null);
    }
    return (state.resolve = p);
  }

  // oit starts order-independent transparency on the scene target, whose depth
  // it shares. The caller draws the alpha meshes with blend(), then calls end(),
  // which returns the post chain without the effect it has drawn. Null keeps
  // the sorted blending.
  api.oit = (gl: any, effects: any[], target: any, width: number, height: number): any => {
    const effect = active(effects, "wboit");
    if (!effect || !target?.framebuffer) return null;
    const state = stateFor(gl);
    // A multisampled target keeps its depth in a renderbuffer, so the meshes test
    // against the resolved depth, as on WebGPU.
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.resolve ? target.resolve() : target.framebuffer);
    const depth = gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME);
    const resolve = gl.getExtension("EXT_color_buffer_float") && resolveProgram(gl, state);
    if (!resolve || !depth) {
      if (!state.warned) { state.warned = true; console.warn("[gosx] WBOIT needs float render targets; transparent surfaces are blended in sorted order"); }
      return null;
    }
    if (!state.oit || state.oit.width !== width || state.oit.height !== height) {
      if (state.oit) { gl.deleteTexture(state.oit.sum); gl.deleteTexture(state.oit.weight); gl.deleteFramebuffer(state.oit.fbo); gl.deleteVertexArray(state.oit.vao); }
      state.oit = { width, height, fbo: gl.createFramebuffer(), sum: texture(gl, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, width, height), weight: texture(gl, gl.R16F, gl.RED, gl.HALF_FLOAT, width, height), vao: gl.createVertexArray() };
    }
    const own = state.oit;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    const second = gl.getParameter(gl.DRAW_BUFFER1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, own.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, own.sum, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, own.weight, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 1]);
    gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0]);
    setPass(gl, TRANSPARENCY, num(effect.weightPower, 3, 0.5, 8), num(effect.depthScale, 1, 0.001, 1e6));
    api.stats.wboit = (api.stats.wboit || 0) + 1;
    return {
      // Colour adds up; the alpha of the first picture keeps what stays visible.
      blend(): void { gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA); },
      end(chain: any[]): any[] {
        setPass(gl, 0, 0, 0);
        const program = gl.getParameter(gl.CURRENT_PROGRAM), vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        gl.disable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.useProgram(resolve);
        [own.sum, own.weight].forEach((t: any, unit: number) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); });
        gl.uniform1i(gl.getUniformLocation(resolve, "u_sum"), 0);
        gl.uniform1i(gl.getUniformLocation(resolve, "u_weight"), 1);
        gl.uniform1f(gl.getUniformLocation(resolve, "u_opacity"), num(effect.opacity, 1, 0, 1));
        gl.bindVertexArray(own.vao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(vao);
        [1, 0].forEach((unit: number) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, null); });
        gl.enable(gl.DEPTH_TEST);
        if (second !== gl.NONE) gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
        gl.useProgram(program);
        return chain.filter((e: any) => !e || e.kind !== "wboit");
      },
    };
  };
})();

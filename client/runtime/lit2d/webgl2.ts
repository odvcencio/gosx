// Shared only for uploads whose byte view cannot back an aligned typed view.
let litUploadScratch = new Uint8Array(0);

function litCreateWebGL2(canvas: HTMLCanvasElement): LitDriver | null {
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: false, antialias: false, preserveDrawingBuffer: true });
  if (!gl) return null;
  const floatTargets = !!gl.getExtension("EXT_color_buffer_float");
  const halfTargets = floatTargets || !!gl.getExtension("EXT_color_buffer_half_float");
  const floatLinear = !!gl.getExtension("OES_texture_float_linear");
  const facts: LitFacts = { backend: "webgl2", floatTargets: halfTargets,
    maxTextureSize: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)), maxTextures: Number(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)), rg11b10Renderable: floatTargets };
  const programs = new Map<LitScreenMaterial, Map<boolean, WebGLProgram>>();
  const nearestSampler = gl.createSampler(), linearSampler = gl.createSampler();
  if (!nearestSampler || !linearSampler) { gl.deleteSampler(nearestSampler); gl.deleteSampler(linearSampler); throw new Error("lit2d: sampler allocation failed"); }
  for (const [sampler, filter] of [[nearestSampler, gl.NEAREST], [linearSampler, gl.LINEAR]] as const) {
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, filter); gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, filter);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
  const formats: Record<LitFormat, readonly [number, number, number]> = {
    rgba8unorm: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE], rg8unorm: [gl.RG8, gl.RG, gl.UNSIGNED_BYTE], r8unorm: [gl.R8, gl.RED, gl.UNSIGNED_BYTE],
    rgba16float: [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT], rg16float: [gl.RG16F, gl.RG, gl.HALF_FLOAT], r16float: [gl.R16F, gl.RED, gl.HALF_FLOAT],
    rgba32float: [gl.RGBA32F, gl.RGBA, gl.FLOAT], r32float: [gl.R32F, gl.RED, gl.FLOAT],
    depth24plus: [gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT], rg11b10ufloat: [gl.R11F_G11F_B10F, gl.RGB, gl.UNSIGNED_INT_10F_11F_11F_REV],
  };
  function uploadData(bytes: Uint8Array, type: number): ArrayBufferView {
    const width = type === gl!.FLOAT || type === gl!.UNSIGNED_INT_10F_11F_11F_REV ? 4 : type === gl!.HALF_FLOAT ? 2 : 1;
    let buffer = bytes.buffer, offset = bytes.byteOffset;
    if (width > 1 && offset % width !== 0) {
      if (litUploadScratch.byteLength < bytes.byteLength) litUploadScratch = new Uint8Array(bytes.byteLength);
      litUploadScratch.set(bytes);
      buffer = litUploadScratch.buffer; offset = 0;
    }
    if (type === gl!.FLOAT) return new Float32Array(buffer, offset, bytes.byteLength / 4);
    if (type === gl!.HALF_FLOAT) return new Uint16Array(buffer, offset, bytes.byteLength / 2);
    if (type === gl!.UNSIGNED_INT_10F_11F_11F_REV) return new Uint32Array(buffer, offset, bytes.byteLength / 4);
    return bytes;
  }
  function shader(type: number, source: string): WebGLShader {
    const shader = gl!.createShader(type);
    if (!shader) throw new Error("lit2d: shader allocation failed");
    gl!.shaderSource(shader, source); gl!.compileShader(shader);
    if (!gl!.getShaderParameter(shader, gl!.COMPILE_STATUS)) {
      const message = gl!.getShaderInfoLog(shader); gl!.deleteShader(shader);
      throw new Error("lit2d: " + message);
    }
    return shader;
  }
  function program(material: LitScreenMaterial, offscreen: boolean): WebGLProgram {
    let variants = programs.get(material);
    if (!variants) { variants = new Map(); programs.set(material, variants); }
    const cached = variants.get(offscreen); if (cached) return cached;
    // GL texelFetch/upload/readPixels address physical row 0 at the bottom.
    // Offscreen vertex inversion stores logical top row there. The unchanged
    // Selena vertex draws row 0 at the canvas's visible top on the final pass.
    const vertex = offscreen ? material.vertex.replace(/}\s*$/, "  gl_Position.y = -gl_Position.y;\n}\n") : material.vertex;
    const vs = shader(gl!.VERTEX_SHADER, vertex);
    let fs: WebGLShader;
    try { fs = shader(gl!.FRAGMENT_SHADER, material.fragment); }
    catch (error) { gl!.deleteShader(vs); throw error; }
    const result = gl!.createProgram();
    if (!result) { gl!.deleteShader(vs); gl!.deleteShader(fs); throw new Error("lit2d: program allocation failed"); }
    gl!.attachShader(result, vs); gl!.attachShader(result, fs); gl!.linkProgram(result);
    gl!.deleteShader(vs); gl!.deleteShader(fs);
    if (!gl!.getProgramParameter(result, gl!.LINK_STATUS)) {
      const message = gl!.getProgramInfoLog(result); gl!.deleteProgram(result); throw new Error("lit2d: " + message);
    }
    variants.set(offscreen, result); return result;
  }
  return {
    facts,
    createTarget(name, spec) {
      const texture = gl.createTexture(); if (!texture) throw new Error("lit2d: texture allocation failed");
      let framebuffer: WebGLFramebuffer | null = null;
      try {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texStorage2D(gl.TEXTURE_2D, 1, formats[spec.format][0], spec.width, spec.height);
        if (gl.getError() !== gl.NO_ERROR) throw new Error("lit2d: texture storage allocation failed for " + name);
        if (!spec.sampledOnly) {
          framebuffer = gl.createFramebuffer(); if (!framebuffer) throw new Error("lit2d: framebuffer allocation failed");
          gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
          const attachment = spec.format === "depth24plus" ? gl.DEPTH_ATTACHMENT : gl.COLOR_ATTACHMENT0;
          gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, texture, 0);
          if (spec.format === "depth24plus") { gl.drawBuffers([gl.NONE]); gl.readBuffer(gl.NONE); }
          if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error("lit2d: incomplete target " + name);
        }
        return { ...spec, name, bytes: spec.width * spec.height * LIT_FORMAT_BYTES[spec.format], glTexture: texture,
          ...(framebuffer ? { framebuffer } : {}), destroy() { gl.deleteTexture(texture); gl.deleteFramebuffer(framebuffer); } };
      } catch (error) { gl.deleteTexture(texture); gl.deleteFramebuffer(framebuffer); throw error; }
      finally { gl.bindFramebuffer(gl.FRAMEBUFFER, null); }
    },
    upload(target, bytes) {
      if (!target.glTexture || bytes.byteLength !== target.bytes || target.format === "depth24plus") throw new Error("lit2d: invalid upload");
      const [, format, type] = formats[target.format];
      gl.bindTexture(gl.TEXTURE_2D, target.glTexture);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      const data = uploadData(bytes, type);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, target.width, target.height, format, type, data);
    },
    uploadRect(target, bytes, x, y, width, height) {
      if (!target.glTexture || target.format === "depth24plus" || x < 0 || y < 0 || width < 1 || height < 1 || x + width > target.width || y + height > target.height
        || bytes.byteLength !== width * height * LIT_FORMAT_BYTES[target.format]) throw new Error("lit2d: invalid rectangle upload");
      const [, format, type] = formats[target.format];
      gl.bindTexture(gl.TEXTURE_2D, target.glTexture);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      const data = uploadData(bytes, type);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, width, height, format, type, data);
    },
    async run(material, target, inputs, uniforms = {}, depth) {
      litValidateScreen(material, facts);
      litValidatePass(target, inputs, depth);
      const state = material.layout.pipeline;
      if ((state?.depthTest || state?.depthWrite) && !depth) throw new Error("lit2d: screen pass requires a depth target");
      const p = program(material, !!target), width = target?.width ?? canvas.width, height = target?.height ?? canvas.height;
      gl.bindFramebuffer(gl.FRAMEBUFFER, target?.framebuffer ?? null);
      if (target) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth?.glTexture ?? null, 0);
      gl.viewport(0, 0, width, height); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.DITHER);
      gl.depthMask(!!state?.depthWrite);
      if (state?.depthTest) { gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); }
      else if (state?.depthWrite) { gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.ALWAYS); }
      else gl.disable(gl.DEPTH_TEST);
      // Preserve existing color for compositing. Newly allocated GL textures
      // are initialized to zero by WebGL; depth starts at the far plane.
      if (depth && !depth.depthInitialized) { gl.depthMask(true); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT); gl.depthMask(!!state?.depthWrite); depth.depthInitialized = true; }
      const blend = state?.blend ?? "alpha";
      if (blend === "opaque") gl.disable(gl.BLEND);
      else { gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.blendFuncSeparate(blend === "premultiplied" ? gl.ONE : gl.SRC_ALPHA, blend === "additive" ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA, gl.ONE, blend === "additive" ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA); }
      gl.useProgram(p);
      const bytes = litScreenUniforms(material.layout, uniforms, width, height), packed = new DataView(bytes);
      for (const field of material.layout.uniformBlock.fields) {
        const location = gl.getUniformLocation(p, field.name);
        if (location === null) continue;
        const components = field.type === "mat3" ? 9 : field.type === "mat4" ? 16 : Number(field.type.match(/[234]$/)?.[0] ?? 1);
        const values: number[] = [];
        const integer = field.type === "int" || field.type === "bool" || field.type.startsWith("ivec");
        const unsigned = field.type === "uint" || field.type.startsWith("uvec");
        for (let e = 0; e < (field.count || 1); e++) for (let c = 0; c < components; c++) {
          const at = field.offset + e * (field.stride || field.size) + (field.type === "mat3" ? Math.floor(c / 3) * 16 + c % 3 * 4 : c * 4);
          values.push(integer ? packed.getInt32(at, true) : unsigned ? packed.getUint32(at, true) : packed.getFloat32(at, true));
        }
        if (field.type === "mat3") gl.uniformMatrix3fv(location, false, values);
        else if (field.type === "mat4") gl.uniformMatrix4fv(location, false, values);
        else if (unsigned) [gl.uniform1uiv, gl.uniform2uiv, gl.uniform3uiv, gl.uniform4uiv][components - 1]!.call(gl, location, values);
        else if (integer) [gl.uniform1iv, gl.uniform2iv, gl.uniform3iv, gl.uniform4iv][components - 1]!.call(gl, location, values);
        else [gl.uniform1fv, gl.uniform2fv, gl.uniform3fv, gl.uniform4fv][components - 1]!.call(gl, location, values);
      }
      for (const binding of material.layout.textures) {
        const input = inputs[binding.name]; if (!input?.glTexture) throw new Error("lit2d: missing texture " + binding.name);
        if (binding.sampleMode !== "load" && input.format.endsWith("32float") && !floatLinear) throw new Error("lit2d: float32 texture filtering unavailable");
        gl.activeTexture(gl.TEXTURE0 + binding.gl.unit); gl.bindTexture(gl.TEXTURE_2D, input.glTexture);
        gl.bindSampler(binding.gl.unit, binding.sampleMode === "load" ? nearestSampler : linearSampler);
        gl.uniform1i(gl.getUniformLocation(p, binding.gl.uniform), binding.gl.unit);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const error = gl.getError(); if (error !== gl.NO_ERROR) throw new Error("lit2d: WebGL2 draw error " + error);
    },
    async capture(target) {
      if (target && (!target.framebuffer || target.format === "depth24plus")) throw new Error("lit2d: capture requires a color render target");
      const width = target?.width ?? canvas.width, height = target?.height ?? canvas.height;
      const float = !!target?.format.includes("float");
      const bytes = float ? new Float32Array(width * height * 4) : new Uint8Array(width * height * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target?.framebuffer ?? null); gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      gl.readPixels(0, 0, width, height, gl.RGBA, float ? gl.FLOAT : gl.UNSIGNED_BYTE, bytes);
      if (gl.getError() !== gl.NO_ERROR) throw new Error("lit2d: WebGL2 readback failed");
      if (target) return litPackReadback(target.format, bytes); // Offscreen storage is top first.
      const flipped = new Uint8Array(bytes.length), stride = width * 4;
      for (let y = 0; y < height; y++) flipped.set(bytes.subarray(y * stride, (y + 1) * stride), (height - y - 1) * stride);
      return flipped;
    },
    dispose() { for (const variants of programs.values()) for (const p of variants.values()) gl.deleteProgram(p); programs.clear(); gl.deleteSampler(nearestSampler); gl.deleteSampler(linearSampler); },
  };
}

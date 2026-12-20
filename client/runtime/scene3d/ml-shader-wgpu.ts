// A single three-layer evaluator for trained Scene3D material, lighting and
// reconstruction models. The Q8 path reads four signed bytes per word. It
// needs neither shader-f16 nor the packed integer dot product extension.
function mlShaderWGSL(
  dims: readonly number[],
  features: { shaderF16?: boolean; subgroups?: boolean } = {},
  includeDirectives = true,
): string {
  if (dims.length !== 4 || dims.some(d => !Number.isSafeInteger(d) || d < 1 || d > 64) || dims[3]! > 4) {
    throw new Error("neural-ml: invalid shader dimensions");
  }
  const f16 = features.shaderF16 === true;
  const subgroups = features.subgroups === true;
  const code = [
    ...(includeDirectives && f16 ? ["enable f16;"] : []),
    ...(includeDirectives && subgroups ? ["enable subgroups;"] : []),
    WGSL_GELU_TANH,
    "fn mlUnpack(word: u32) -> vec4f {",
    "    return vec4f(bitcast<vec4i>(vec4u(word) << vec4u(24, 16, 8, 0)) >> vec4u(24));",
    "}",
    "fn mlEvaluate(x: array<f32, " + dims[0] + ">, q8: bool) -> vec4f {",
    "    var prediction = vec4f(0.0);",
  ];
  let denseBase = 0, packedBase = 0;
  for (let layer = 1; layer <= 3; layer++) {
    const input = layer === 1 ? "x" : "h" + (layer - 1);
    const output = layer === 3 ? "prediction" : "h" + layer;
    const cols = dims[layer - 1]!, rows = dims[layer]!;
    const stride = 2 + Math.ceil(cols / 4);
    if (layer < 3) code.push("    var " + output + ": array<f32, " + rows + ">;");
    code.push(
      "    for (var o = 0u; o < " + rows + "u; o++) {",
      "        " + (f16 ? "var acc: f16 = f16(0.0);" : "var acc = 0.0;"),
      "        if (q8) {",
      "            let row = " + packedBase + "u + o * " + stride + "u;",
    );
    for (let c = 0; c < cols; c += 4) {
      if (f16) {
        code.push("            let q" + c + " = mlUnpack(mlpWeights[row + " + (2 + c / 4) + "u]);");
        for (let i = c; i < Math.min(c + 4, cols); i++) {
          const component = ["x", "y", "z", "w"][i - c]!;
          code.push("            acc += f16(q" + c + "." + component + ") * f16(" + input + "[" + i + "]); ");
        }
      } else {
        const v = [c, c + 1, c + 2, c + 3].map(i => i < cols ? input + "[" + i + "]" : "0.0");
        code.push("            acc += dot(mlUnpack(mlpWeights[row + " + (2 + c / 4) + "u]), vec4f(" + v.join(", ") + "));" );
      }
    }
    code.push(
      f16
        ? "            acc = acc * f16(bitcast<f32>(mlpWeights[row])) + f16(bitcast<f32>(mlpWeights[row + 1u]));"
        : "            acc = acc * bitcast<f32>(mlpWeights[row]) + bitcast<f32>(mlpWeights[row + 1u]);",
      "        } else {",
      f16
        ? "            acc = f16(bitcast<f32>(mlpWeights[" + (denseBase + rows * cols) + "u + o]));"
        : "            acc = bitcast<f32>(mlpWeights[" + (denseBase + rows * cols) + "u + o]);",
      "            let row = " + denseBase + "u + o * " + cols + "u;",
      f16
        ? "            for (var i = 0u; i < " + cols + "u; i++) { acc += f16(bitcast<f32>(mlpWeights[row + i])) * f16(" + input + "[i]); }"
        : "            for (var i = 0u; i < " + cols + "u; i++) { acc += bitcast<f32>(mlpWeights[row + i]) * " + input + "[i]; }",
      "        }",
    );
    if (subgroups) code.push("        let subgroupZero = subgroupAdd(0.0);");
    const activation = f16
      ? (layer === 3 ? "f32(acc)" : "gosxGeluTanh(f32(acc))")
      : (layer === 3 ? "acc" : "gosxGeluTanh(acc)");
    code.push("        " + output + "[o] = " + activation + (subgroups ? " + subgroupZero" : "") + ";", "    }");
    denseBase += rows * (cols + 1);
    packedBase += rows * stride;
  }
  code.push("    return prediction;", "}");
  return code.join("\n");
}

// A controller only uploads the weights it actually uses. Loading a trained
// model before the first dispatch skips both the default upload and allocation.
function createMLShaderWeights(device: any, label: string, dims: number[], kind: string, gain: number, invalidate: () => void) {
  const mll = (globalThis as any).__gosx_scene3d_neural_mll_api;
  let model: ParsedShaderMLP | undefined, buffer: any = null, size = 0, dirty = true;
  const current = (): ParsedShaderMLP => model ??= mll.buildDefaultShaderMLP(dims, kind, gain);
  function load(bytes: ArrayBuffer | ArrayBufferView): ParsedShaderMLP {
    const next: ParsedShaderMLP = mll.parseShaderMLL(bytes, dims);
    model = next;
    dirty = true;
    return next;
  }
  function gpu(): any {
    if (!dirty) return buffer;
    const weights = current(), data = weights.q8Weights ?? weights.packedWeights;
    if (!buffer || data.byteLength !== size) {
      const next = device.createBuffer({ label, size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      if (buffer) { invalidate(); buffer.destroy?.(); }
      size = data.byteLength;
      buffer = next;
    }
    device.queue.writeBuffer(buffer, 0, data);
    dirty = false;
    return buffer;
  }
  function stats() {
    const parsed = current();
    return { paramCount: parsed.paramCount, format: parsed.format, kind: parsed.config.kind,
      weightBytes: size, gpuFormat: parsed.q8Weights ? "q8" : "f32" };
  }
  return { gpu, load, current, stats, packed: () => current().q8Weights ? 1 : 0,
    dispose() { buffer?.destroy?.(); buffer = null; } };
}

// The caller owns the request lifetime. Aborting an obsolete scene also
// releases an in-flight response. A model may arrive without Content-Length.
async function loadMLShaderBytes(url: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<Uint8Array> {
  const max = 1024 * 1024;
  const response = await fetcher(url, { signal });
  if (!response.ok) throw new Error("neural-ml: fetch returned " + response.status);
  const size = Number(response.headers?.get("content-length"));
  if (size > max) {
    await response.body?.cancel();
    throw new Error("neural-ml: model exceeds 1 MiB");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength > max) throw new Error("neural-ml: model exceeds 1 MiB");
    return data;
  }
  const pieces: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > max) {
        await reader.cancel();
        throw new Error("neural-ml: model exceeds 1 MiB");
      }
      if (value.length) pieces.push(value);
    }
  } finally { reader.releaseLock(); }
  if (pieces.length === 1) return pieces[0]!;
  const result = new Uint8Array(length);
  let offset = 0;
  for (const piece of pieces) { result.set(piece, offset); offset += piece.length; }
  return result;
}
Object.assign((globalThis as any).__gosx_scene3d_neural_mll_api, { loadMLShaderBytes, mlShaderWGSL });

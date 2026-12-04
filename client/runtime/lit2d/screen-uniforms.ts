// Uses the same Selena std140 descriptor contract as Scene3D's
// 16a1-scene-webgpu-selena-uniforms.ts, with integer/bool packing for screen passes.
function litScreenUniforms(layout: LitScreenLayout, values: LitUniforms, width: number, height: number): ArrayBuffer {
  const bytes = new ArrayBuffer(Math.max(16, layout.uniformBlock.size)), data = new DataView(bytes);
  for (const field of layout.uniformBlock.fields) {
    const fallback = layout.uniformBlock.defaults?.find(item => item.name === field.name)?.values ?? [];
    const value = field.name === "screenSize" ? [width, height] : values[field.name] ?? fallback;
    const flat = typeof value === "number" ? [value] : value;
    const components = field.type === "mat3" ? 9 : field.type === "mat4" ? 16 : Number(field.type.match(/[234]$/)?.[0] ?? 1);
    for (let element = 0; element < (field.count || 1); element++) {
      for (let component = 0; component < components; component++) {
        const offset = field.offset + element * (field.stride || field.size) + (field.type === "mat3" ? Math.floor(component / 3) * 16 + component % 3 * 4 : component * 4);
        const v = flat[element * components + component] ?? 0;
        if (field.type === "int" || field.type.startsWith("ivec")) data.setInt32(offset, v, true);
        else if (field.type === "bool" || field.type === "uint" || field.type.startsWith("uvec")) data.setUint32(offset, v, true);
        else data.setFloat32(offset, v, true);
      }
    }
  }
  return bytes;
}

function litValidateScreen(material: LitScreenMaterial, facts: LitFacts): void {
  const layout = material.layout;
  if (layout.kind !== "screen") throw new Error("lit2d: expected a Selena screen material");
  if (layout.textures.length > facts.maxTextures) throw new Error("lit2d: material exceeds texture limit");
  if (layout.textures.some(t => t.dimension !== "2d")) throw new Error("lit2d: screen materials require 2D textures");
  if (layout.wgsl.group !== 0 || layout.textures.some(t => t.wgsl.group !== 0)) throw new Error("lit2d: screen bindings must use group 0");
}

function litValidatePass(target: LitTarget | null, inputs: Readonly<Record<string, LitTarget>>, depth?: LitTarget): void {
  if (target?.sampledOnly || target?.format === "depth24plus") throw new Error("lit2d: output is not a color target");
  if (Object.values(inputs).some(input => input === target || input === depth)) throw new Error("lit2d: pass cannot sample its output");
  if (depth && (!target || depth.format !== "depth24plus" || depth.width !== target.width || depth.height !== target.height)) throw new Error("lit2d: incompatible depth target");
}

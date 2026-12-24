// Virtual shadow maps in forward drawing. The forward bind groups have no room
// for new bindings, so while VSM is on the page pool takes the place of shadow
// slot 0 and the page tables follow the LTC table in its storage buffer.

// vsm-wgpu.ts writes the block and names its words.
var WGSL_VSM_FORWARD = [
  "fn gosxVSMWord(i: u32) -> u32 { return rectLTCTable[4096u + i / 4u][i % 4u]; }",
  // Lit share of a light at a point, or -1 where VSM does not cover the light.
  "fn gosxVSMShadow(light: u32, worldPos: vec3f) -> f32 {",
  "if (arrayLength(&rectLTCTable) <= 4096u || light >= 64u) { return -1.0; }",
  "if (gosxVSMWord(0u) != 0x56534d31u) { return -1.0; }",
  "let range = gosxVSMWord(8u + light); if (range == 0u) { return -1.0; }",
  "let axis = gosxVSMWord(1u); let poolPages = f32(gosxVSMWord(2u)); let texel = 1.0 / (poolPages * f32(gosxVSMWord(3u))); let mipCount = gosxVSMWord(4u);",
  "let first = (range & 0xffu) - 1u;",
  // Records run from the finest clipmap level outward.
  "for (var r = first; r < first + (range >> 8u); r++) {",
  "let at = 72u + r * 32u;",
  "var m: mat4x4f; for (var c = 0u; c < 4u; c++) { m[c] = bitcast<vec4f>(rectLTCTable[4096u + at / 4u + c]); }",
  "let clip = m * vec4f(worldPos, 1.0); if (clip.w <= 1e-5) { continue; }",
  "let ndc = clip.xyz / clip.w; let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);",
  "if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0)) || ndc.z < 0.0 || ndc.z > 1.0) { continue; }",
  "let page = uv * f32(axis); let cell = min(vec2u(page), vec2u(axis - 1u));",
  "let entry = gosxVSMWord(584u + r * mipCount * axis * axis + cell.y * axis + cell.x);",
  "if ((entry & 0xc0000000u) != 0x80000000u) { continue; }",
  "let origin = vec2f(f32(entry & 0xfffu), f32((entry >> 12u) & 0xfffu)) / poolPages;",
  "let centre = origin + fract(page) / poolPages; let low = origin + vec2f(0.5 * texel); let high = origin + vec2f(1.0 / poolPages - 0.5 * texel);",
  "let radius = 1.0 + bitcast<f32>(gosxVSMWord(at + 17u)) * 2.5; let receiver = ndc.z - bitcast<f32>(gosxVSMWord(at + 16u));",
  "var lit = 0.0;",
  "for (var tap = 0u; tap < 8u; tap++) { let angle = f32(tap) * 2.39996323; let offset = vec2f(cos(angle), sin(angle)) * sqrt((f32(tap) + 0.5) / 8.0);",
  "lit += textureSampleCompareLevel(shadowMap0, shadowSampler0, clamp(centre + offset * texel * radius, low, high), 0, receiver); }",
  "return lit * 0.125;",
  "}",
  "return 1.0;",
  "}",
].join("\n");

// What changes a caster's shadow without changing the mesh list: the terrain
// arriving, and an authored shape that moves every frame.
function wgpuShadowCasterStamp(drawState: any, device: any, bundle: any): string {
  let authored = 0;
  for (const object of [...bundle.meshObjects || [], ...bundle.instancedMeshes || []]) if (object?.castShadow) authored += wgpuShadowAuthoredStamp(bundle.materials?.[object.materialIndex | 0]);
  return (wgpuShadowGround(drawState, device, bundle)?.key || 0) + ":" + authored;
}

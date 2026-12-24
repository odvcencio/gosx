/** Wide-gamut HDR tone mapping helpers for WebGPU post-processing. */
export type OpticsToneMapper = "agx" | "pbr-neutral";
export type OpticsOutputGamut = "display-p3" | "srgb";

export interface OpticsTonemapOptions {
  mapper?: OpticsToneMapper;
  look?: "default" | "punchy" | "golden" | "noir";
  gamut?: OpticsOutputGamut;
  /** Write sRGB transfer-encoded values, for a canvas or a pass that expects them. */
  encode?: boolean;
  paperWhite?: number;
  edrHeadroom?: number;
  exposure?: number;
  glare?: boolean;
  glareStrength?: number;
  chromaticGlare?: number;
  anamorphicGlare?: number;
}

export const OPTICS_HDR_FORMAT = "rgba16float" as const;
export const OPTICS_DISPLAY_GAMUT = "display-p3" as const;

/** AgX inset/outset matrices, log range, contrast fit, and look transform. */
export const WGSL_AGX_TONEMAP = /* wgsl */ `
fn agxInset(color: vec3f) -> vec3f {
  return vec3f(
    dot(color, vec3f(0.85662715, 0.09512124, 0.04825161)),
    dot(color, vec3f(0.13731897, 0.76124199, 0.10143904)),
    dot(color, vec3f(0.11189821, 0.07679942, 0.81130237))
  );
}
fn agxOutset(color: vec3f) -> vec3f {
  return vec3f(
    dot(color, vec3f(1.12710058, -0.11060664, -0.01649394)),
    dot(color, vec3f(-0.14132976, 1.15782370, -0.01649394)),
    dot(color, vec3f(-0.14132976, -0.11060664, 1.25193641))
  );
}
fn opticsAgx(color: vec3f) -> vec3f {
  let inset = agxInset(max(color, vec3f(0.0)));
  let x = clamp((log2(max(inset, vec3f(1e-10))) + 12.47393) / 16.5, vec3f(0.0), vec3f(1.0));
  let x2 = x * x;
  let x4 = x2 * x2;
  let fitted = 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
  let luma = dot(fitted, vec3f(0.2126, 0.7152, 0.0722));
  let look = mix(vec3f(luma), fitted, 1.04);
  return clamp(pow(max(agxOutset(look), vec3f(0.0)), vec3f(2.2)), vec3f(0.0), vec3f(1.0));
}
`;

const agxLookWGSL = (name: string, body: string) => `fn ${name}(color:vec3f)->vec3f{let mapped=opticsAgx(color);let luma=dot(mapped,vec3f(0.2126,0.7152,0.0722));${body}}`;
const AGX_LOOK_TABLE: Record<string, [string, string]> = {
  punchy: ["opticsAgxPunchy", "return clamp(vec3f(luma)+(mapped-vec3f(luma))*1.2,vec3f(0.0),vec3f(1.0));"],
  golden: ["opticsAgxGolden", "return clamp(mapped+vec3f(luma*0.08,luma*0.03,-luma*0.06),vec3f(0.0),vec3f(1.0));"],
  noir: ["opticsAgxNoir", "let contrast=clamp((luma-0.18)*1.25+0.18,0.0,1.0);return vec3f(contrast);"],
};

/** Khronos glTF PBR Neutral hue-preserving highlight compression. */
export const WGSL_PBR_NEUTRAL_TONEMAP = /* wgsl */ `
fn opticsPbrNeutral(colorIn: vec3f) -> vec3f {
  var color = max(colorIn, vec3f(0.0));
  let minimum = min(color.r, min(color.g, color.b));
  color = color - vec3f(select(0.04, minimum - 6.25 * minimum * minimum, minimum < 0.08));
  let peak = max(color.r, max(color.g, color.b));
  if (peak < 0.76) { return max(color, vec3f(0.0)); }
  let shoulder = 0.24;
  let newPeak = 1.0 - shoulder * shoulder / (peak + shoulder - 0.76);
  let desaturation = 1.0 - 1.0 / (0.15 * (peak - newPeak) + 1.0);
  return clamp(mix(color * (newPeak / peak), vec3f(newPeak), desaturation), vec3f(0.0), vec3f(1.0));
}
`;

export const WGSL_OPTICS_GLARE = `
fn opticsSafeRadiance(color: vec3f) -> vec3f { return min(max(color, vec3f(0.0)), vec3f(65504.0)); }
fn opticsSoftKneeHighlight(color: vec3f, threshold: f32, chromatic: f32) -> vec3f {
  let safe = opticsSafeRadiance(color);
  let luma = dot(safe, vec3f(0.2126, 0.7152, 0.0722));
  let knee = max(threshold * 0.5, 1e-4);
  let soft = clamp((luma - threshold + knee) / (2.0 * knee), 0.0, 1.0);
  let spectral = mix(vec3f(luma), safe, clamp(chromatic, 0.0, 1.0));
  return spectral * max(luma - threshold, soft * soft * knee) / max(luma, 1e-4);
}
fn opticsGlareTap(uv: vec2f, offset: vec2f, threshold: f32, chromatic: f32) -> vec3f {
  return opticsSoftKneeHighlight(textureSampleLevel(inputTex, inputSamp, uv + offset, 0.0).rgb, threshold, chromatic);
}
fn opticsGlare(uv: vec2f, center: vec3f, texelSize: vec2f, strength: f32, chromatic: f32, anamorphic: f32, paperWhite: f32) -> vec3f {
  let threshold = max(paperWhite, 1e-4);
  let width = clamp(anamorphic, 0.05, 16.0);
  var glare = vec3f(0.0);
  if (width <= 1.0) {
    let spread = texelSize * vec2f(width, 1.0) * 3.0;
    glare = (opticsGlareTap(uv, spread * vec2f(1.0, 0.0), threshold, chromatic) + opticsGlareTap(uv, spread * vec2f(-1.0, 0.0), threshold, chromatic)
      + opticsGlareTap(uv, spread * vec2f(2.0, 0.0), threshold, chromatic) + opticsGlareTap(uv, spread * vec2f(-2.0, 0.0), threshold, chromatic)) * 0.14
      + (opticsGlareTap(uv, spread, threshold, chromatic) + opticsGlareTap(uv, spread * vec2f(-1.0, 1.0), threshold, chromatic)
      + opticsGlareTap(uv, spread * vec2f(1.0, -1.0), threshold, chromatic) + opticsGlareTap(uv, -spread, threshold, chromatic)) * 0.11;
  } else {
    // A stretched kernel reads every texel of its streak once, two per tap, so
    // a source of any width leaves an even band.
    let near = i32(ceil(width * 1.5));
    for (var i = 0; i < near * 2; i++) {
      let x = texelSize.x * (f32(i) * 2.0 + 1.5);
      let row = opticsGlareTap(uv, vec2f(x, 0.0), threshold, chromatic) + opticsGlareTap(uv, vec2f(-x, 0.0), threshold, chromatic);
      if (i >= near) { glare += row * 0.07; continue; }
      let y = texelSize.y * 3.0;
      glare += row * 0.21 + (opticsGlareTap(uv, vec2f(x, y), threshold, chromatic) + opticsGlareTap(uv, vec2f(-x, y), threshold, chromatic)
        + opticsGlareTap(uv, vec2f(x, -y), threshold, chromatic) + opticsGlareTap(uv, vec2f(-x, -y), threshold, chromatic)) * 0.11;
    }
    glare /= f32(near);
  }
  return opticsSafeRadiance(center + glare * max(strength, 0.0));
}
`;

const WGSL_OPTICS_HEADER = /* wgsl */ `
struct OpticsParams {
  exposure: f32, paperWhite: f32, edrHeadroom: f32, mapper: f32,
  glareStrength: f32, chromaticGlare: f32, anamorphicGlare: f32, glareEnabled: f32,
  // The flat background in linear light; the renderer clears it with alpha 0.
  background: vec4f,
};
@group(0) @binding(0) var inputTex: texture_2d<f32>;
@group(0) @binding(1) var inputSamp: sampler;
@group(0) @binding(2) var<uniform> optics: OpticsParams;
fn opticsLinearSrgbToP3(color: vec3f) -> vec3f {
  return vec3f(
    dot(color, vec3f(0.82259287, 0.17753395, 0.0)),
    dot(color, vec3f(0.03319951, 0.96678350, 0.0)),
    dot(color, vec3f(0.01708535, 0.07239572, 0.91030148))
  );
}
fn opticsEncodeSRGB(color: vec3f) -> vec3f {
  let c = max(color, vec3f(0.0));
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));
}
fn opticsExtendEdr(mapped: vec3f, scene: vec3f, headroomIn: f32) -> vec3f {
  let headroom = clamp(headroomIn, 1.0, 1024.0);
  let highlight = max(scene - vec3f(1.0), vec3f(0.0));
  let extension = highlight / (vec3f(1.0) + highlight) * (headroom - 1.0);
  return min(mapped + extension, vec3f(headroom));
}
`;

/** Builds a display-P3 / EDR-ready fragment shader; the target format is rgba16float. */
export function createOpticsTonemapWGSL(options: OpticsTonemapOptions = {}): string {
  const mapper = options.mapper === "pbr-neutral" ? "pbr-neutral" : "agx";
  const gamut = options.gamut === "srgb" ? "srgb" : "display-p3";
  const look = options.look && AGX_LOOK_TABLE[options.look];
  const mapperSource = mapper === "agx"
    ? (look ? `${WGSL_AGX_TONEMAP}\n${agxLookWGSL(look[0], look[1])}` : WGSL_AGX_TONEMAP)
    : WGSL_PBR_NEUTRAL_TONEMAP;
  const mapperCall = mapper === "agx" ? `${look ? look[0] : "opticsAgx"}(scene)` : "opticsPbrNeutral(scene)";
  const linear = gamut === "display-p3" ? "opticsLinearSrgbToP3(edr)" : "edr";
  const present = (value: string) => {
    const out = gamut === "display-p3" ? `opticsLinearSrgbToP3(${value})` : value;
    return options.encode ? `opticsEncodeSRGB(${out})` : out;
  };
  const output = options.encode ? `opticsEncodeSRGB(${linear})` : linear;
  const mapBackground = mapper === "agx" ? `${look ? look[0] : "opticsAgx"}(back)` : "opticsPbrNeutral(back)";
  return `${WGSL_OPTICS_HEADER}\n${mapperSource}\n${WGSL_OPTICS_GLARE}\n@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {\n  let texel = textureSampleLevel(inputTex, inputSamp, uv, 0.0);\n  let source = opticsSafeRadiance(texel.rgb);\n  let texelSize = vec2f(1.0) / vec2f(textureDimensions(inputTex));\n  let radiance = select(source, opticsGlare(uv, source, texelSize, optics.glareStrength, optics.chromaticGlare, optics.anamorphicGlare, optics.paperWhite), optics.glareEnabled > 0.5);\n  let scene = max(radiance * max(optics.exposure, 0.0) / max(optics.paperWhite, 1e-4), vec3f(0.0));\n  let mapped = ${mapperCall};\n  let edr = opticsExtendEdr(mapped, scene, optics.edrHeadroom);\n  // Where nothing covered the pixel, the authored background shows as authored.\n  let uncovered = 1.0 - clamp(texel.a, 0.0, 1.0);\n  let back = optics.background.rgb * max(optics.exposure, 0.0) / max(optics.paperWhite, 1e-4);\n  let correction = (${present("optics.background.rgb")} - ${present(`opticsExtendEdr(${mapBackground}, back, optics.edrHeadroom)`)}) * uncovered;\n  return vec4f(max(${output} + correction, vec3f(0.0)), clamp(texel.a, 0.0, 1.0) + optics.background.a * uncovered);\n}`;
}

const AGX_INSET: readonly (readonly number[])[] = [
  [0.85662715, 0.09512124, 0.04825161],
  [0.13731897, 0.76124199, 0.10143904],
  [0.11189821, 0.07679942, 0.81130237],
];
const AGX_OUTSET: readonly (readonly number[])[] = [
  [1.12710058, -0.11060664, -0.01649394],
  [-0.14132976, 1.15782370, -0.01649394],
  [-0.14132976, -0.11060664, 1.25193641],
];

function dot3(row: readonly number[], color: readonly number[]): number {
  return row[0] * color[0] + row[1] * color[1] + row[2] * color[2];
}

/** CPU reference implementation of the AgX inset/log/contrast/outset path. */
export function agxToneMap(color: readonly number[]): [number, number, number] {
  const safe = color.map((v) => Math.max(0, Number.isFinite(v) ? v : 0));
  const inset = AGX_INSET.map((row) => dot3(row, safe));
  const fitted = inset.map((value) => {
    const x = Math.max(0, Math.min(1, (Math.log2(Math.max(value, 1e-10)) + 12.47393) / 16.5));
    const x2 = x * x;
    const x4 = x2 * x2;
    return Math.max(0, Math.min(1, 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232));
  });
  const luma = dot3([0.2126, 0.7152, 0.0722], fitted);
  const look = fitted.map((value) => luma + (value - luma) * 1.04);
  return AGX_OUTSET.map((row) => Math.max(0, Math.min(1, Math.pow(Math.max(0, dot3(row, look)), 2.2)))) as [number, number, number];
}

/** CPU reference for the hue-preserving Khronos PBR Neutral shoulder. */
export function pbrNeutralToneMap(color: readonly number[]): [number, number, number] {
  const safe = color.map((value) => Math.max(0, Number.isFinite(value) ? value : 0));
  const minimum = Math.min(safe[0], safe[1], safe[2]);
  const offset = minimum < 0.08 ? minimum - 6.25 * minimum * minimum : 0.04;
  const lifted = safe.map((value) => value - offset);
  const peak = Math.max(lifted[0], lifted[1], lifted[2]);
  if (peak < 0.76) return lifted.map((value) => Math.max(0, value)) as [number, number, number];
  const shoulder = 0.24;
  const newPeak = 1 - shoulder * shoulder / (peak + shoulder - 0.76);
  const desaturation = 1 - 1 / (0.15 * (peak - newPeak) + 1);
  return lifted.map((value) => {
    const scaled = value * newPeak / peak;
    return Math.max(0, Math.min(1, scaled + (newPeak - scaled) * desaturation));
  }) as [number, number, number];
}

function applyAgxLook(color: [number, number, number], look: NonNullable<OpticsTonemapOptions["look"]>): [number, number, number] {
  if (look === "default") return color;
  const c01 = (v: number) => Math.max(0, Math.min(1, v));
  const l = dot3([0.2126, 0.7152, 0.0722], color);
  if (look === "noir") { const k = c01((l - 0.18) * 1.25 + 0.18); return [k, k, k]; }
  if (look === "golden") return [c01(color[0] + l * 0.08), c01(color[1] + l * 0.03), c01(color[2] - l * 0.06)];
  return color.map((v) => c01(l + (v - l) * 1.2)) as [number, number, number];
}

/** CPU linear-RGB reference, optionally converted to linear display-P3. */
export function toneMapOptics(color: readonly number[], options: OpticsTonemapOptions = {}): [number, number, number] {
  const paperWhite = options.paperWhite !== undefined && Number.isFinite(options.paperWhite) && options.paperWhite > 0 ? options.paperWhite : 1;
  const exposure = options.exposure !== undefined && Number.isFinite(options.exposure) ? Math.max(0, options.exposure) : 1;
  const scene = color.map((value) => Math.max(0, (Number.isFinite(value) ? value : 0) * exposure / paperWhite));
  const baseMapped = options.mapper === "pbr-neutral" ? pbrNeutralToneMap(scene) : agxToneMap(scene);
  const mapped = options.mapper === "pbr-neutral" ? baseMapped : applyAgxLook(baseMapped, options.look ?? "default");
  if (options.gamut === "srgb") return mapped;
  return [
    0.82259287 * mapped[0] + 0.17753395 * mapped[1],
    0.03319951 * mapped[0] + 0.9667835 * mapped[1],
    0.01708535 * mapped[0] + 0.07239572 * mapped[1] + 0.91030148 * mapped[2],
  ];
}

/** Float32 uniform block matching OpticsParams. */
export function opticsTonemapParams(options: OpticsTonemapOptions = {}): Float32Array {
  const positive = (value: number | undefined, fallback: number): number =>
    value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
  return new Float32Array([
    positive(options.exposure, 1),
    positive(options.paperWhite, 1),
    positive(options.edrHeadroom, 1),
    options.mapper === "pbr-neutral" ? 1 : 0,
    positive(options.glareStrength, options.glare ? 0.16 : 0),
    options.chromaticGlare !== undefined && Number.isFinite(options.chromaticGlare) ? Math.max(0, options.chromaticGlare) : 0,
    options.anamorphicGlare !== undefined && Number.isFinite(options.anamorphicGlare) ? Math.max(0.05, options.anamorphicGlare) : 1,
    options.glare ? 1 : 0,
  ]);
}

export const OPTICS_TONEMAP_WGSL = createOpticsTonemapWGSL();
export const OPTICS_PBR_NEUTRAL_WGSL = createOpticsTonemapWGSL({ mapper: "pbr-neutral" });
export const OPTICS_TONEMAP_AGX_WGSL = WGSL_AGX_TONEMAP;
export const OPTICS_TONEMAP_PBR_NEUTRAL_WGSL = WGSL_PBR_NEUTRAL_TONEMAP;
export const OPTICS_TONEMAP_GLARE_WGSL = WGSL_OPTICS_GLARE;
export const OPTICS_TONEMAP_DEFAULTS: Readonly<OpticsTonemapOptions> = Object.freeze({
  mapper: "agx",
  gamut: "display-p3",
  paperWhite: 1,
  edrHeadroom: 1,
  exposure: 1,
  glare: false,
});

export { AGX_INSET as OPTICS_AGX_INSET, AGX_OUTSET as OPTICS_AGX_OUTSET };
export const createOpticsTonemapShader = createOpticsTonemapWGSL;
export const opticsToneMap = toneMapOptics;
export const opticsToneMapAgx = agxToneMap;
export const opticsToneMapPbrNeutral = pbrNeutralToneMap;
export const opticsToneMapParams = opticsTonemapParams;
export const OPTICS_OUTPUT = Object.freeze({ format: OPTICS_HDR_FORMAT, gamut: OPTICS_DISPLAY_GAMUT });

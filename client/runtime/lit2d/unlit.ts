// The unlit frame graph (lit2d design, mode D): grade, snap and present with
// scroll classes. The G-buffer is not drawn here yet; the host fills `gAlbedo`
// and `gAux` (BUF sized, 1 px pad) and the three passes below turn them into
// `preSnap`, `final` and the canvas.
const LIT_PADDING = 1;
const LIT_OVERRIDE_MAX = 4096;
// Matches render/lit2d DefaultDepth().Tol.
const LIT_CLASS_TOLERANCE = 0.045;

// Array params are vec4 arrays: one value per element, in x. WGSL packs array<f32> and
// array<vec2> tighter than the descriptor's stride of 16 (Selena 0.6.2).
function litPad4(values: ArrayLike<number>, per = 1): number[] {
  const out: number[] = [];
  for (let i = 0; i < values.length; i += per) { for (let j = 0; j < per; j++) out.push(values[i + j] ?? 0); for (let j = per; j < 4; j++) out.push(0); }
  return out;
}

interface LitPaletteInput {
  size: number;
  atlas: Uint8Array;
  paletteRow: Uint8Array;
  thresholds: ArrayLike<number>;
  bayer: ArrayLike<number>;
  overrides?: readonly { rgb: number; color: number }[];
}
interface LitGradeOptions { contrast?: number; saturation?: number; tolerance?: number }
interface LitUnlitState {
  palette: { size: number; tilesPerRow: number; thresholds: number[]; bayer: number[]; overrideCount: number } | null;
  grade: { contrast: number; saturation: number; tolerance: number };
  frame: LitFrameView | null;
}
interface LitUnlitContext {
  driver: LitDriver; targets: LitTargets; config: LitConfig;
  material(name: string): LitScreenMaterial;
}

function litNewUnlit(): LitUnlitState {
  return { palette: null, grade: { contrast: 1, saturation: 1, tolerance: LIT_CLASS_TOLERANCE }, frame: null };
}

// ceil(sqrt(size)) tiles of size x size texels (render/palette AtlasSide).
function litAtlasSide(size: number): { side: number; tilesPerRow: number } {
  let tilesPerRow = 1;
  while (tilesPerRow * tilesPerRow < size) tilesPerRow++;
  return { side: tilesPerRow * size, tilesPerRow };
}

function litUnlitTargets(ctx: LitUnlitContext): void {
  const w = ctx.config.width, h = ctx.config.height, buf = { width: w + 2 * LIT_PADDING, height: h + 2 * LIT_PADDING, format: "rgba8unorm" } as const;
  for (const name of ["gAlbedo", "gAux", "preSnap", "final"]) ctx.targets.allocate(name, buf);
  ctx.targets.allocate("ui", { width: w, height: h, format: "rgba8unorm" });
}

function litUnlitSetPalette(ctx: LitUnlitContext, state: LitUnlitState, input: LitPaletteInput): void {
  const size = input.size;
  if (!Number.isSafeInteger(size) || size < 2 || size > 256) throw new RangeError("lit2d: invalid palette LUT size");
  const { side, tilesPerRow } = litAtlasSide(size);
  if (input.atlas.length !== side * side * 4) throw new RangeError("lit2d: palette atlas has the wrong length");
  if (input.paletteRow.length !== 1024) throw new RangeError("lit2d: palette row must be 256 RGBA texels");
  if (input.thresholds.length !== 16 || input.bayer.length !== 16) throw new RangeError("lit2d: snap tables must have 16 entries");
  const thresholds = Array.from(input.thresholds), bayer = Array.from(input.bayer);
  if (!thresholds.every(t => Number.isInteger(t) && t >= -1 && t <= 255) || !bayer.every(b => Number.isInteger(b) && b >= 0 && b < 16)) throw new RangeError("lit2d: invalid snap tables");
  const overrides = (input.overrides ?? []).map(o => ({ rgb: o.rgb, color: o.color })).sort((a, b) => a.rgb - b.rgb);
  if (overrides.length > Math.min(LIT_OVERRIDE_MAX, ctx.driver.facts.maxTextureSize)) throw new RangeError("lit2d: too many exact-colour overrides");
  for (const o of overrides) if (!Number.isInteger(o.rgb) || !Number.isInteger(o.color) || o.rgb < 0 || o.color < 0 || o.rgb > 0xffffff || o.color > 0xffffff) throw new RangeError("lit2d: invalid override colour");
  if (side > ctx.driver.facts.maxTextureSize) throw new Error("lit2d: palette atlas exceeds device texture limit");
  // Rows: inputs, then outputs, each texel (r, g, b, 255).
  const width = Math.max(1, overrides.length), table = new Uint8Array(width * 2 * 4);
  overrides.forEach((o, i) => {
    table.set([(o.rgb >>> 16) & 255, (o.rgb >>> 8) & 255, o.rgb & 255, 255], i * 4);
    table.set([(o.color >>> 16) & 255, (o.color >>> 8) & 255, o.color & 255, 255], (width + i) * 4);
  });
  const atlas = ctx.targets.allocate("lutAtlas", { width: side, height: side, format: "rgba8unorm", sampledOnly: true });
  const row = ctx.targets.allocate("paletteRow", { width: 256, height: 1, format: "rgba8unorm", sampledOnly: true });
  const exact = ctx.targets.allocate("snapOverrides", { width, height: 2, format: "rgba8unorm", sampledOnly: true });
  litUnlitTargets(ctx);
  ctx.driver.upload(atlas, input.atlas); ctx.driver.upload(row, input.paletteRow); ctx.driver.upload(exact, table);
  state.palette = { size, tilesPerRow, thresholds, bayer, overrideCount: overrides.length };
}

function litUnlitSetGrade(state: LitUnlitState, options: LitGradeOptions): void {
  const next = { ...state.grade };
  for (const key of ["contrast", "saturation", "tolerance"] as const) {
    const v = options[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new RangeError("lit2d: invalid grade " + key);
    next[key] = v;
  }
  state.grade = next;
}

// Run grade and snap for one frame: UI upload, then gAlbedo + gAux -> preSnap -> final.
async function litUnlitSubmit(ctx: LitUnlitContext, state: LitUnlitState, frame: LitFrameView): Promise<void> {
  const palette = state.palette;
  if (!palette) throw new Error("lit2d: palette not set");
  litUnlitTargets(ctx);
  const r = frame.uiRect;
  if (r.width > 0 && r.height > 0) {
    if (r.x + r.width > ctx.config.width || r.y + r.height > ctx.config.height) throw new RangeError("lit2d: UI rectangle outside the view");
    ctx.driver.uploadRect(ctx.targets.get("ui"), frame.ui, r.x, r.y, r.width, r.height);
  }
  const n = frame.classes.length, classZ: number[] = [], anchors: number[] = [];
  let world = frame.classes.findIndex(c => c.kind === 0);
  if (world < 0) world = 0;
  for (let i = 0; i < 8; i++) {
    const c = frame.classes[i];
    // Only parallax layers claim pixels by depth; the play plane is the default and the sky has its own rule.
    classZ.push(c && c.kind === 1 ? c.z : -10);
    anchors.push(c ? c.anchor[0] : 0, c ? c.anchor[1] : 0);
  }
  const t = ctx.targets;
  await ctx.driver.run(ctx.material("grade"), t.get("preSnap"), { albedo: t.get("gAlbedo"), aux: t.get("gAux") },
    { contrast: state.grade.contrast, saturation: state.grade.saturation, classZ: litPad4(classZ), classCount: n, worldClass: world, skyClass: frame.skyClass, tolerance: state.grade.tolerance });
  await ctx.driver.run(ctx.material("snap"), t.get("final"),
    { preSnap: t.get("preSnap"), lut: t.get("lutAtlas"), palette: t.get("paletteRow"), overrides: t.get("snapOverrides") },
    { overrideCount: palette.overrideCount, lutSize: palette.size, tilesPerRow: palette.tilesPerRow, thresholds: litPad4(palette.thresholds), bayer: litPad4(palette.bayer), anchors: litPad4(anchors, 2) });
  state.frame = frame;
}

// At an integer scale a shift is rounded to whole device pixels, so the image stays crisp.
function litPresentUniforms(frame: LitFrameView, view: readonly [number, number, number, number], background: readonly number[]): LitUniforms {
  const [sx, sy] = view, crisp = Number.isInteger(sx) && Number.isInteger(sy);
  const snap = (v: number, scale: number): number => crisp ? Math.round(v * scale) / scale : v;
  const shifts: number[] = [];
  for (let i = 0; i < 8; i++) {
    const c = frame.classes[i];
    shifts.push(c ? snap(c.remainder[0], sx) : 0, c ? snap(c.remainder[1], sy) : 0);
  }
  let world = frame.classes.findIndex(c => c.kind === 0);
  if (world < 0) world = 0;
  return { view, background, shake: [snap(frame.shake[0], sx), snap(frame.shake[1], sy)], shifts: litPad4(shifts, 2), classCount: frame.classes.length, worldClass: world };
}

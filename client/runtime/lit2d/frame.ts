// The part of wire format v1 that the unlit path needs: header counts, scroll
// classes, the shake and the UI rectangle. Keep in sync with wire.mts and
// render/lit2d/wire.go; lit2d.test.mts checks this reader against wire.mts on
// the Go fixtures. The full record validation lives in wire.mts and Go.
interface LitFrameClass {
  kind: number; z: number; anchor: readonly [number, number]; remainder: readonly [number, number];
}
interface LitFrameView {
  index: number; shake: readonly [number, number]; skyClass: number;
  spriteCount: number; lightCount: number;
  classes: readonly LitFrameClass[];
  uiRect: { x: number; y: number; width: number; height: number };
  ui: Uint8Array;
}

function litReadFrame(bytes: Uint8Array): LitFrameView {
  const bad = (): never => { throw new RangeError("lit2d: invalid frame"); };
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 128 || d.getUint32(0, true) !== 0x4644324c) return bad();
  if (d.getUint16(4, true) !== 1) throw new RangeError("lit2d: unsupported wire version");
  if (d.getUint16(6, true) !== 128 || d.getUint32(8, true) !== bytes.length) return bad();
  const sizes = [32, 48, 32, 16, 24, 32, 1];
  let total = 128 + 192;
  for (let i = 0; i < sizes.length; i++) total += d.getUint32(60 + i * 4, true) * sizes[i]!;
  const classCount = d.getUint8(53), skyClass = d.getUint8(54), spriteCount = d.getUint32(60, true), lightCount = d.getUint32(64, true), uiBytes = d.getUint32(60 + 6 * 4, true);
  if (total !== bytes.length || classCount < 1 || classCount > 8 || skyClass >= classCount) return bad();
  const uiRect = { x: d.getInt32(88, true), y: d.getInt32(92, true), width: d.getInt32(96, true), height: d.getInt32(100, true) };
  if (uiRect.x < 0 || uiRect.y < 0 || uiRect.width < 0 || uiRect.height < 0 || uiRect.width * uiRect.height * 4 !== uiBytes) return bad();
  const classes: LitFrameClass[] = [];
  for (let i = 0; i < classCount; i++) {
    const o = 128 + i * 24;
    classes.push({ kind: d.getUint8(o + 10), z: d.getFloat32(o + 20, true), anchor: [d.getUint8(o + 8), d.getUint8(o + 9)],
      remainder: [d.getFloat32(o + 12, true), d.getFloat32(o + 16, true)] });
  }
  return { index: d.getUint32(12, true), shake: [d.getFloat32(44, true), d.getFloat32(48, true)], skyClass, spriteCount, lightCount, classes, uiRect,
    ui: bytes.subarray(bytes.length - uiBytes) };
}

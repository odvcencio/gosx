// Data for the skinned, splat and streamed-world fixtures. Everything here is
// a pure function of the workload, so each engine gets the same bytes.
type Quat = [number, number, number, number];
type Joint = { name: string; parent: number; offset: number[]; tip: number[]; radius: number };

// A walking figure about one unit tall. Offsets are from the parent joint.
const side = (s: number, name: string): Joint[] => [
  { name: name + 'Clavicle', parent: 2, offset: [s * .03, .09, 0], tip: [s * .09, 0, 0], radius: .03 },
  { name: name + 'UpperArm', parent: 5 + (s > 0 ? 0 : 7), offset: [s * .09, 0, 0], tip: [0, -.15, 0], radius: .032 },
  { name: name + 'Forearm', parent: 6 + (s > 0 ? 0 : 7), offset: [0, -.15, 0], tip: [0, -.14, 0], radius: .026 },
  { name: name + 'Hand', parent: 7 + (s > 0 ? 0 : 7), offset: [0, -.14, 0], tip: [0, -.07, 0], radius: .024 },
  { name: name + 'Thigh', parent: 0, offset: [s * .055, -.02, 0], tip: [0, -.22, 0], radius: .048 },
  { name: name + 'Shin', parent: 9 + (s > 0 ? 0 : 7), offset: [0, -.22, 0], tip: [0, -.21, 0], radius: .036 },
  { name: name + 'Foot', parent: 10 + (s > 0 ? 0 : 7), offset: [0, -.21, 0], tip: [0, -.01, .1], radius: .028 },
];
export const joints: Joint[] = [
  { name: 'hips', parent: -1, offset: [0, .02, 0], tip: [0, .1, 0], radius: .075 },
  { name: 'spine', parent: 0, offset: [0, .1, 0], tip: [0, .12, 0], radius: .07 },
  { name: 'chest', parent: 1, offset: [0, .12, 0], tip: [0, .12, 0], radius: .085 },
  { name: 'neck', parent: 2, offset: [0, .12, 0], tip: [0, .05, 0], radius: .03 },
  { name: 'head', parent: 3, offset: [0, .05, 0], tip: [0, .12, 0], radius: .055 },
  ...side(1, 'left'), ...side(-1, 'right'),
];
// The figures face away from the camera axis so that the stride is visible.
export const rigYaw = .95;
export const rigRotation: Quat = [0, Math.sin(rigYaw / 2), 0, Math.cos(rigYaw / 2)];

const rings = 6, sides = 8;

export function makeRigMesh() {
  const world: number[][] = [];
  const positions: number[] = [], normals: number[] = [], weights: number[] = [], skin: number[] = [], indices: number[] = [];
  joints.forEach((joint, index) => {
    const at = joint.offset.map((v, i) => v + (world[joint.parent]?.[i] ?? 0));
    world.push(at);
    const length = Math.hypot(...joint.tip), axis = joint.tip.map(v => v / length);
    // Two unit vectors across the bone.
    const pick = Math.abs(axis[1]) > .9 ? [1, 0, 0] : [0, 1, 0];
    let u = [axis[1] * pick[2] - axis[2] * pick[1], axis[2] * pick[0] - axis[0] * pick[2], axis[0] * pick[1] - axis[1] * pick[0]];
    const scale = Math.hypot(...u);
    u = u.map(v => v / scale);
    const v = [axis[1] * u[2] - axis[2] * u[1], axis[2] * u[0] - axis[0] * u[2], axis[0] * u[1] - axis[1] * u[0]];
    const base = positions.length / 3;
    function vertex(t: number, radial: number[], normal: number[]) {
      for (let k = 0; k < 3; k++) positions.push(at[k] + joint.tip[k] * t + radial[k]);
      normals.push(...normal);
      // The first quarter of each bone bends with its parent.
      const parent = joint.parent < 0 ? 0 : .5 * Math.max(0, 1 - t / .25);
      skin.push(index, Math.max(0, joint.parent), 0, 0);
      weights.push(1 - parent, parent, 0, 0);
    }
    for (let ring = 0; ring < rings; ring++) for (let s = 0; s < sides; s++) {
      const angle = 2 * Math.PI * s / sides, t = ring / (rings - 1), taper = 1 - .25 * t;
      const normal = u.map((x, k) => Math.cos(angle) * x + Math.sin(angle) * v[k]);
      vertex(t, normal.map(n => n * joint.radius * taper), normal);
    }
    vertex(0, [0, 0, 0], axis.map(x => -x));
    vertex(1, [0, 0, 0], axis);
    const start = base + rings * sides, end = start + 1;
    for (let s = 0; s < sides; s++) {
      const next = (s + 1) % sides;
      for (let ring = 0; ring < rings - 1; ring++) {
        const a = base + ring * sides + s, b = base + ring * sides + next, c = a + sides, d = b + sides;
        indices.push(a, b, c, b, d, c);
      }
      indices.push(start, base + next, base + s, end, base + (rings - 1) * sides + s, base + (rings - 1) * sides + next);
    }
  });
  const inverseBinds = new Float32Array(joints.length * 16);
  world.forEach((at, i) => inverseBinds.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -at[0], -at[1], -at[2], 1], i * 16));
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), joints: new Uint16Array(skin),
    weights: new Float32Array(weights), indices: new Uint32Array(indices), inverseBinds };
}

// Local rotation of every joint of every figure. An engine writes these to its
// own bones; the hierarchy, the skinning matrices and the upload are its work.
export function updateRigs(count: number, frame: number, out: Float32Array) {
  if (!(out instanceof Float32Array) || out.length !== count * joints.length * 4) throw new RangeError('wrong joint rotation buffer size');
  let o = 0;
  const x = (angle: number) => { out[o] = Math.sin(angle / 2); out[o + 1] = out[o + 2] = 0; out[o + 3] = Math.cos(angle / 2); o += 4; };
  const y = (angle: number) => { out[o] = out[o + 2] = 0; out[o + 1] = Math.sin(angle / 2); out[o + 3] = Math.cos(angle / 2); o += 4; };
  for (let i = 0; i < count; i++) {
    const phase = frame * .14 + i * .37, swing = Math.sin(phase);
    y(.12 * swing); x(.06); y(-.22 * swing); x(-.03); x(.05 * Math.sin(2 * phase));
    for (const s of [1, -1]) {
      y(0);
      x(s * .65 * swing);
      x(-.35 - .25 * (1 - s * swing) / 2);
      x(-.1);
      x(-s * .6 * swing);
      x(.1 + .75 * Math.max(0, s * Math.cos(phase)));
      x(.15 * s * swing);
    }
  }
  return out;
}

export function liveRig(count: number) {
  const rotations = new Float32Array(count * joints.length * 4);
  const update = (frame: number) => updateRigs(count, frame, rotations);
  update(0);
  return { joints, rotation: rigRotation, mesh: makeRigMesh(), rotations, update };
}

// Streamed world: a strip of terrain tiles that follows the camera. Which tiles
// are resident depends only on the frame, so no engine can fall behind quietly.
export const tileSize = 16, tileSegments = 48;
const columns = 13, rowsBehind = 1, rowsAhead = 11, pool = 8, heightScale = 1 / 4096, step = tileSize / tileSegments;
export const residentTiles = columns * (rowsBehind + rowsAhead);
export const worldPitch = -.4;
export type Tile = { key: string; x: number; z: number; color: number; positions: Float32Array; normals: Float32Array };

export function worldCamera(frame: number) {
  return { x: 0, y: 20, z: -frame, pitch: worldPitch };
}

function height(x: number, z: number) {
  const k = 2 * Math.PI / (pool * tileSize);
  return 2.2 * Math.sin(3 * k * x) * Math.cos(2 * k * z) + 1.1 * Math.sin(7 * k * z + 5 * k * x) + .35 * Math.sin(19 * k * x) * Math.sin(17 * k * z);
}

// One period of the terrain, quantized as a tile server would send it: per
// vertex a height and a normal in 16-bit integers.
export function makeTilePayloads() {
  const n = tileSegments + 1, all = new Int16Array(pool * pool * n * n * 4);
  let o = 0;
  for (let tz = 0; tz < pool; tz++) for (let tx = 0; tx < pool; tx++) {
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = tx * tileSize + i * step, z = tz * tileSize + j * step;
      const dx = height(x + .05, z) - height(x - .05, z), dz = height(x, z + .05) - height(x, z - .05);
      const length = Math.hypot(dx, .1, dz);
      all[o++] = Math.round(height(x, z) / heightScale);
      all[o++] = Math.round(-dx / length * 32767);
      all[o++] = Math.round(.1 / length * 32767);
      all[o++] = Math.round(-dz / length * 32767);
    }
  }
  return all;
}

export function makeTileIndices() {
  const n = tileSegments + 1, out = new Uint32Array(tileSegments * tileSegments * 6);
  let o = 0;
  for (let j = 0; j < tileSegments; j++) for (let i = 0; i < tileSegments; i++) {
    const a = j * n + i;
    out[o++] = a; out[o++] = a + n; out[o++] = a + 1;
    out[o++] = a + 1; out[o++] = a + n; out[o++] = a + n + 1;
  }
  return out;
}

export function wantedTiles(frame: number): Array<[number, number]> {
  const row = Math.floor(worldCamera(frame).z / tileSize), out: Array<[number, number]> = [];
  for (let dz = -rowsAhead + 1; dz <= rowsBehind; dz++) {
    for (let x = -(columns >> 1); x <= columns >> 1; x++) out.push([x, row + dz]);
  }
  return out;
}

const tileColors = [0x3f7d4e, 0x5b8f3c, 0x8a8f45, 0x4a6f63, 0x7a6b48];

export function liveWorld() {
  const payloads = makeTilePayloads(), indices = makeTileIndices(), resident = new Set<string>();
  const n = tileSegments + 1, stride = n * n * 4;
  const wrap = (v: number) => ((v % pool) + pool) % pool;
  function decode(tx: number, tz: number): Tile {
    const positions = new Float32Array(n * n * 3), normals = new Float32Array(n * n * 3);
    let from = (wrap(tz) * pool + wrap(tx)) * stride, to = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++, from += 4, to += 3) {
      positions[to] = i * step;
      positions[to + 1] = payloads[from] * heightScale;
      positions[to + 2] = j * step;
      for (let k = 0; k < 3; k++) normals[to + k] = payloads[from + 1 + k] / 32767;
    }
    return { key: tx + ':' + tz, x: tx * tileSize, z: tz * tileSize, color: tileColors[wrap(tx * 2 + tz * 3) % tileColors.length], positions, normals };
  }
  // Calls remove and add for each tile that changed and reports whether any did.
  function sync(frame: number, add: (tile: Tile) => void, remove: (key: string) => void) {
    const wanted = new Map(wantedTiles(frame).map(([x, z]) => [x + ':' + z, [x, z]]));
    let changed = false;
    for (const key of resident) if (!wanted.has(key)) { resident.delete(key); remove(key); changed = true; }
    for (const [key, [x, z]] of wanted) if (!resident.has(key)) { resident.add(key); add(decode(x, z)); changed = true; }
    return changed;
  }
  return { indices, resident, sync, camera: worldCamera };
}

// Splat clouds are served as a file, because every engine has its own loader.
export const splatFile = '/fixture/splats.ply';
export function splatCamera(frame: number) {
  const angle = frame / 120;
  return { x: 18 * Math.sin(angle), y: 0, z: 18 * Math.cos(angle), yaw: angle };
}

export function makeSplatPLY(count: number): Uint8Array {
  if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('splat count must be a positive integer');
  const names = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const header = new TextEncoder().encode(`ply\nformat binary_little_endian 1.0\nelement vertex ${count}\n` +
    names.map(name => `property float ${name}\n`).join('') + 'end_header\n');
  const out = new Uint8Array(header.length + count * names.length * 4), view = new DataView(out.buffer);
  out.set(header);
  let state = 0x2545f491, o = header.length;
  const random = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
  const put = (...values: number[]) => { for (const value of values) { view.setFloat32(o, value, true); o += 4; } };
  // A trefoil tube: it overlaps itself from every side, so order matters. The
  // splat size falls with the count to keep the overdraw alike.
  const size = Math.log(.028 * Math.sqrt(1e6 / count));
  for (let i = 0; i < count; i++) {
    const t = random() * 2 * Math.PI, a = random() * 2 * Math.PI, r = 1.05 * Math.sqrt(.55 + .45 * random());
    const ring = 3.1 + 1.5 * Math.cos(3 * t);
    const cx = ring * Math.cos(2 * t), cy = ring * Math.sin(2 * t), cz = 1.9 * Math.sin(3 * t);
    const flat = Math.cos(a) * r;
    put(cx + flat * Math.cos(2 * t), cy + flat * Math.sin(2 * t), cz + Math.sin(a) * r);
    for (let k = 0; k < 3; k++) put((.5 + .42 * Math.sin(t * 3 + a + k * 2.1) - .5) / .28209479177387814);
    put(1.4 + random());
    put(size + .5 * random(), size + .5 * random(), size - .8);
    const q = [random() - .5, random() - .5, random() - .5, random() - .5], length = Math.hypot(...q) || 1;
    put(...q.map(v => v / length));
  }
  return out;
}

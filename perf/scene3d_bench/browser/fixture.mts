import { liveRig, liveWorld, makeRigMesh, makeSplatPLY, makeTilePayloads, residentTiles, updateRigs, joints } from './scenes.mts';

export const workloads = [
  { id: 'cold-start-first-frame', kind: 'cold', count: 1, lightCount: 0, shadowCount: 0 },
  { id: '1k-unique-meshes', kind: 'unique', count: 1_000, lightCount: 0, shadowCount: 0 },
  { id: '10k-unique-meshes', kind: 'unique', count: 10_000, lightCount: 0, shadowCount: 0 },
  { id: '100k-instances', kind: 'instances', count: 100_000, lightCount: 0, shadowCount: 0 },
  { id: '1m-instances', kind: 'instances', count: 1_000_000, lightCount: 0, shadowCount: 0 },
  { id: '10k-animated-agents', kind: 'agents', count: 10_000, lightCount: 0, shadowCount: 0 },
  { id: '10k-animated-objects', kind: 'animated', count: 10_000, lightCount: 0, shadowCount: 0 },
  { id: 'dense-pbr', kind: 'pbr', count: 2_500, lightCount: 0, shadowCount: 0 },
  { id: '1k-lights', kind: 'lights', count: 256, lightCount: 1_000, shadowCount: 0 },
  { id: '100-shadow-lights', kind: 'shadow', count: 256, lightCount: 100, shadowCount: 100 },
  { id: 'fast-camera', kind: 'camera', count: 1_000, lightCount: 0, shadowCount: 0 },
  { id: '500-skinned-rigs', kind: 'skinned', count: 500, lightCount: 0, shadowCount: 0 },
  { id: 'post-bloom-aces', kind: 'post', count: 420, lightCount: 0, shadowCount: 0, effects: ['bloom', 'tonemap'] },
  { id: 'post-ssao-bloom-aces', kind: 'post', count: 420, lightCount: 0, shadowCount: 0, effects: ['ssao', 'bloom', 'tonemap'] },
  { id: '100k-splats', kind: 'splats', count: 100_000, lightCount: 0, shadowCount: 0 },
  { id: '1m-splats', kind: 'splats', count: 1_000_000, lightCount: 0, shadowCount: 0 },
  { id: 'streamed-world', kind: 'stream', count: residentTiles, lightCount: 0, shadowCount: 0 },
];

const palette = [0xff4d4d, 0xffb84d, 0xffed4d, 0x65e572, 0x4dd9e8, 0x4d78ff, 0xb34dff, 0xff4dc4];

export function specFor(id, width = 1280, height = 720, backend = 'webgpu') {
  const preset = workloads.find((item) => item.id === id);
  if (!preset) throw new RangeError(`unknown workload: ${id}`);
  validateDimensions(width, height);
  if (backend !== 'webgpu' && backend !== 'webgl2') throw new RangeError('backend must be webgpu or webgl2');
  return { ...preset, width, height, backend };
}

function validateDimensions(width, height) {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError('width and height must be positive safe integers');
  }
}

export function makeFixture(spec) {
  if (!spec || !Number.isSafeInteger(spec.count) || spec.count < 0 ||
      !Number.isSafeInteger(spec.lightCount) || spec.lightCount < 0) {
    throw new RangeError('count and lightCount must be nonnegative safe integers');
  }
  validateDimensions(spec.width, spec.height);
  const { count, lightCount } = spec;
  const positions = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const colors = new Uint32Array(count);
  const columns = Math.ceil(Math.sqrt(count * spec.width / spec.height));
  const rows = count ? Math.ceil(count / columns) : 0;
  const visibleHeight = 2 * 18 * Math.tan(25 * Math.PI / 180);
  const visibleWidth = visibleHeight * spec.width / spec.height;
  const cellWidth = count ? visibleWidth * 0.8 / columns : 0;
  const cellHeight = count ? visibleHeight * 0.8 / rows : 0;
  for (let i = 0; i < count; i++) {
    const col = i % columns;
    const row = Math.floor(i / columns);
    const z = ((i * 37) % 101) / 100 - 0.5;
    const depthScale = (18 - z) / 18;
    positions[i * 3] = ((col + 0.5) / columns - 0.5) * visibleWidth * 0.8 * depthScale;
    positions[i * 3 + 1] = (0.5 - (row + 0.5) / rows) * visibleHeight * 0.8 * depthScale;
    positions[i * 3 + 2] = z;
    sizes[i] = Math.min(cellWidth, cellHeight) * 0.75 * depthScale;
    colors[i] = spec.kind === 'instances' || spec.kind === 'agents' ? palette[0] : palette[i % palette.length];
  }
  const lights = new Float32Array(lightCount * 3);
  for (let i = 0; i < lightCount; i++) {
    const angle = i * 2.399963229728653;
    const radius = 1.5 + 3 * Math.sqrt((i + 0.5) / Math.max(lightCount, 1));
    lights[i * 3] = Math.cos(angle) * radius;
    lights[i * 3 + 1] = Math.sin(angle) * radius;
    lights[i * 3 + 2] = 1.5;
  }
  return { positions, lights, sizes, colors };
}

export { palette };

// One head, torso and four rigid limbs per agent. Every adapter receives the
// same column-major transforms at the same 60 Hz clock, including pose cost.
export const partsPerAgent = 6;
export function updateAgents(fixture, frame, out) {
  const { positions, sizes } = fixture;
  if (!(out instanceof Float32Array) || out.length !== sizes.length * partsPerAgent * 16) {
    throw new RangeError('wrong agent matrix buffer size');
  }
  let offset = 0;
  function box(x, y, z, w, h, d, sin, cos) {
    out[offset] = w * cos;
    out[offset + 1] = w * sin;
    out[offset + 4] = -h * sin;
    out[offset + 5] = h * cos;
    out[offset + 10] = d;
    out[offset + 12] = x;
    out[offset + 13] = y;
    out[offset + 14] = z;
    out[offset + 15] = 1;
    offset += 16;
  }
  for (let i = 0; i < sizes.length; i++) {
    const h = sizes[i] * 1.17;
    const x = positions[3*i], z = positions[3*i+2];
    const phase = frame * .16 + i * .31;
    const swing = Math.sin(phase);
    const y = positions[3*i+1] + h * .04 * (1 - Math.abs(swing));
    const sin = swing * .53;
    box(x, y + .39*h, z, .19*h, .19*h, .19*h, 0, 1);
    box(x, y + .1*h, z, .26*h, .36*h, .17*h, 0, 1);
    for (let side = -1; side <= 1; side += 2) {
      const a = .38 * side - .58 * sin;
      const c = Math.sqrt(1 - a * a);
      // Rotate about shoulders and hips, keeping the upper endpoints fixed.
      box(x + h * (side*.15 + .17*a), y + h*(.24 - .17*c), z, .075*h, .34*h, .09*h, a, c);
      const leg = .1 * side + sin;
      const down = Math.sqrt(1 - leg * leg);
      box(x + h * (side*.07 + .2*leg), y - h*(.08 + .2*down), z + side*.035*h,
        .105*h, .4*h, .13*h, leg, down);
    }
  }
  return out;
}

// The post-effect scene is unlit so that every engine feeds the same linear
// colours into its chain. Every ninth box is bright enough to bloom.
export const postScene = { wall: 0x68788c, wallZ: -.9, wallSize: [40, 24, .2], glow: 3, isBright: i => i % 9 === 4,
  bloom: { threshold: 1, strength: .4, radius: .5 }, ssao: { radius: .6, intensity: 1 } };

// Engine bundles leave out the code of scenes that they do not draw.
export const sceneKind = spec => ['skinned', 'post', 'splats', 'stream'].includes(spec.kind) ? spec.kind : 'base';
export const captureFrames = spec => ['animated', 'agents', 'camera', 'skinned', 'splats', 'stream'].includes(spec.kind) ? [0, 15, 30] : [0];

// How close an engine's picture must be to the GoSX picture. Bloom, occlusion,
// tone curves and splat filters are each engine's own, so those scenes have a
// wider limit. Coverage counts pixels unlike the corner, which says nothing
// about a scene whose wall fills the view.
const exact = { name: 'exact', mae: 1.5, ssim: .98, coverage: .005, temporal: 2 };
export const visualLimits = spec => ({
  post: { name: 'similar', mae: 16, ssim: .75, coverage: 1, temporal: 2 },
  splats: { name: 'similar', mae: 12, ssim: .8, coverage: .05, temporal: 6 },
}[spec.kind] ?? exact);

// Everything that decides what a workload draws, for the fixture hash.
export function fixtureArrays(spec) {
  const arrays = Object.values(makeFixture(spec));
  if (spec.kind === 'skinned') arrays.push(...Object.values(makeRigMesh()),
    updateRigs(spec.count, 15, new Float32Array(spec.count * joints.length * 4)));
  if (spec.kind === 'splats') arrays.push(makeSplatPLY(spec.count));
  if (spec.kind === 'stream') arrays.push(makeTilePayloads());
  return arrays;
}

export function liveFixture(spec) {
  const fixture = makeFixture(spec);
  if (spec.kind === 'skinned') fixture.rig = liveRig(spec.count);
  if (spec.kind === 'stream') fixture.world = liveWorld();
  if (spec.kind === 'agents') {
    const count = spec.count * partsPerAgent;
    const transforms = new Float32Array(count * 16);
    const update = frame => updateAgents(fixture, frame, transforms);
    fixture.pose = { count, transforms, update };
    update(0);
  }
  return fixture;
}

export const workloads = [
  { id: 'cold-start-first-frame', kind: 'cold', count: 1, lightCount: 0, shadowCount: 0 },
  { id: '1k-unique-meshes', kind: 'unique', count: 1_000, lightCount: 0, shadowCount: 0 },
  { id: '10k-unique-meshes', kind: 'unique', count: 10_000, lightCount: 0, shadowCount: 0 },
  { id: '100k-instances', kind: 'instances', count: 100_000, lightCount: 0, shadowCount: 0 },
  { id: '1m-instances', kind: 'instances', count: 1_000_000, lightCount: 0, shadowCount: 0 },
  { id: '10k-animated-objects', kind: 'animated', count: 10_000, lightCount: 0, shadowCount: 0 },
  { id: 'dense-pbr', kind: 'pbr', count: 2_500, lightCount: 0, shadowCount: 0 },
  { id: '1k-lights', kind: 'lights', count: 256, lightCount: 1_000, shadowCount: 0 },
  { id: '100-shadow-lights', kind: 'shadow', count: 256, lightCount: 100, shadowCount: 100 },
  { id: 'fast-camera', kind: 'camera', count: 1_000, lightCount: 0, shadowCount: 0 },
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
    colors[i] = spec.kind === 'instances' ? palette[0] : palette[i % palette.length];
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

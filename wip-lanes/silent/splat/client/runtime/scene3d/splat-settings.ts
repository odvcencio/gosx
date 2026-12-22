// The look settings of scene.SplatIR. They are applied to the parsed cloud, and
// the parent's matrix to the camera, so neither renderer has a setting to drop.
import type { ParsedSplatCloud } from './splat-ply.ts';
import type { SplatCameraUniforms } from './splat-gl.ts';
import type { SplatNodeSnapshot } from './splat-runtime.ts';

const warned = new Set<string>();

/** Writes a warning to the console once. */
export function warnSplatOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn('[gosx] ' + message);
}

function tintOf(value: string | undefined): number[] | null {
  const parse = (globalThis as any).window?.__gosx_scene3d_api?.sceneColorRGBA;
  if (!value?.trim() || !parse) return null;
  const unknown = [-1, 0, 0, 0];
  const rgba = parse(value, unknown);
  if (rgba[0] >= 0) return rgba;
  warnSplatOnce(`splat tint ${JSON.stringify(value)} is not a colour`);
  return null;
}

/**
 * Returns the cloud with the node's clip box, opacity, tint, point size and SH
 * degree applied. The cloud is in the splat's own space. The input is shared
 * with other nodes, so changed arrays are copies. A page of a streamed cloud
 * keeps the SH layout that its renderer allocated.
 */
export function applySplatSettings(cloud: ParsedSplatCloud, node: SplatNodeSnapshot, page = false): ParsedSplatCloud {
  const result = { ...cloud };
  const tint = tintOf(node.tint);
  const opacity = Math.max(0, node.opacity ?? 1) * (tint?.[3] ?? 1);
  if (opacity !== 1) result.opacities = cloud.opacities.map(value => Math.min(1, value * opacity));
  const size = Math.max(0, node.pointScale ?? 1);
  if (size !== 1) result.scales = cloud.scales.map(value => value * size);

  if (node.shDegree) {
    const degree = Math.max(0, node.shDegree);
    if (degree === 0 && page) result.shRest = cloud.shRest && new Float32Array(cloud.shRest.length);
    else result.shBands = Math.min(cloud.shBands, degree);
  }
  if (tint) {
    result.colors = cloud.colors.map((value, i) => value * tint[i % 3]!);
    if (result.shRest) {
      // Coefficients are stored channel by channel, point after point.
      const channel = result.shRest.length / cloud.count / 3;
      result.shRest = result.shRest.map((value, i) => value * tint[Math.floor(i / channel) % 3]!);
    }
  }

  const { clipMin, clipMax } = node;
  if (!clipMin && !clipMax) return result;
  const outside: number[] = [], lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < cloud.count; i++) {
    const point = cloud.positions.subarray(i * 3, i * 3 + 3);
    if (point.some((value, k) => value < (clipMin?.[k] ?? -Infinity) || value > (clipMax?.[k] ?? Infinity))) outside.push(i);
    else point.forEach((value, k) => { lo[k] = Math.min(lo[k]!, value); hi[k] = Math.max(hi[k]!, value); });
  }
  if (!outside.length) return result;
  // Hidden points also move into the box of the kept ones: a deformation cage
  // is fitted around every position.
  const centre = lo.map((value, k) => Number.isFinite(value) ? (value + hi[k]!) / 2 : 0) as [number, number, number];
  result.positions = cloud.positions.slice();
  result.scales = result.scales.slice();
  result.opacities = result.opacities.slice();
  for (const i of outside) {
    result.positions.set(centre, i * 3);
    result.scales.fill(0, i * 3, i * 3 + 3);
    result.opacities[i] = 0;
  }
  result.center = centre;
  result.radius = Math.hypot(...lo.map((value, k) => Number.isFinite(value) ? (hi[k]! - value) / 2 : 0));
  return result;
}

function multiply4(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out = new Array<number>(16).fill(0);
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++)
    for (let k = 0; k < 4; k++) out[col * 4 + row]! += a[k * 4 + row]! * b[col * 4 + k]!;
  return out;
}

/** The camera as a splat under a parent node sees it. */
export function parentedCamera(camera: SplatCameraUniforms, parent?: ArrayLike<number>): SplatCameraUniforms {
  return parent ? { ...camera, view: multiply4(camera.view, parent), viewProj: multiply4(camera.viewProj, parent) } : camera;
}

/** The camera position in the space the view matrix starts from, also when that space is scaled. */
export function splatEye(view: ArrayLike<number>): [number, number, number] {
  const [a, b, c, , d, e, f, , g, h, i, , x, y, z] = Array.from(view) as number[];
  const A = e! * i! - f! * h!, B = f! * g! - d! * i!, C = d! * h! - e! * g!;
  const det = a! * A + b! * B + c! * C || 1;
  return [
    -(A * x! + B * y! + C * z!) / det,
    -((c! * h! - b! * i!) * x! + (a! * i! - c! * g!) * y! + (b! * g! - a! * h!) * z!) / det,
    -((b! * f! - c! * e!) * x! + (c! * d! - a! * f!) * y! + (a! * e! - b! * d!) * z!) / det,
  ];
}

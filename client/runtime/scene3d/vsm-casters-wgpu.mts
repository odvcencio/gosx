// What a frame must draw again in the virtual shadow maps.
//
// A page is kept until something in it changes. A caster that moves changes the
// pages under the box where it was and under the one where it is, and no other.
// A page also draws only the casters whose box reaches it.

export interface ShadowBox { min: [number, number, number]; max: [number, number, number] }
interface Bounds { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }
type Numbers = ArrayLike<number>;

// The renderer's records of a frame. Only the names that are read here.
interface Mesh { [key: string]: any }
interface Bundle { meshObjects?: Mesh[]; instancedMeshes?: Mesh[]; materials?: Mesh[]; worldMeshPositions?: Numbers; worldMeshUVs?: Numbers }

export interface CasterSource {
  bundle: Bundle;
  // Every page is drawn again anyway, so there is no need to look for changes.
  redrawn?: boolean;
  // The bodies that a simulation draws in place of their meshes.
  simulated?: { has(id: unknown): boolean } | null;
  // The renderer's textures: a cut-out shows its holes once its own has arrived.
  textures?: Map<unknown, unknown> | null;
  // The boxes of what has no mesh here and may change in every frame.
  restless?: Array<Bounds | null>;
  // The copies of a huge mesh, seven numbers for each, and the box of one of them.
  copies?: { places: Numbers; box(places: Numbers, copy: number): Bounds } | null;
  // The world box of an instanced mesh, or null.
  instancedBounds(mesh: Mesh): Bounds | null;
}
interface Frame extends CasterSource { pictures: number; addresses: Map<string, number> }

interface Caster {
  hash: number;
  // Around all that it draws. Null if that isn't known, and then it may be anywhere.
  box: ShadowBox | null;
  // The matrices of an instanced mesh, or its packed stream.
  rows?: Float32Array | Uint32Array;
}
// The boxes in which a caster has changed. Null stands for anywhere.
type Changes = Array<ShadowBox | null>;

// So many instances or copies are looked at one by one. With more, all of them count as moved.
const FEW = 256;
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const bits = new DataView(new ArrayBuffer(8));
const START = 2166136261;
function hashWord(hash: number, word: number): number {
  return Math.imul((hash << 13 | hash >>> 19) ^ word, 16777619) >>> 0; // turned as in sceneShadowHashNumber
}
function hashNumber(hash: number, value: number): number {
  bits.setFloat64(0, value === 0 ? 0 : value, true);
  return hashWord(hashWord(hash, bits.getUint32(0, true)), bits.getUint32(4, true));
}
function hashText(hash: number, value: string): number {
  hash = hashWord(hash, value.length);
  for (let i = 0; i < value.length; i++) hash = hashWord(hash, value.charCodeAt(i));
  return hash;
}
function hashValue(hash: number, value: unknown): number {
  if (typeof value === "number") return hashNumber(hashWord(hash, 1), value);
  if (value === undefined || value === null) return hashWord(hash, 2);
  return hashText(hashWord(hash, 3), String(value));
}
export function hashNumbers(hash: number, values: Numbers | null | undefined): number {
  const count = values?.length || 0;
  hash = hashWord(hash, count);
  if (ArrayBuffer.isView(values) && (values as Float32Array).BYTES_PER_ELEMENT === 4) {
    const words = new Uint32Array(values.buffer, values.byteOffset, count);
    for (let i = 0; i < count; i++) hash = hashWord(hash, words[i]!);
  } else for (let i = 0; i < count; i++) hash = hashNumber(hash, values![i]!);
  return hash;
}

// Of numbers that never change once they are there.
const heldHashes = new WeakMap<object, number>();
function hashHeld(values: Numbers): number {
  let hash = heldHashes.get(values);
  if (hash === undefined) heldHashes.set(values, hash = hashNumbers(START, values));
  return hash;
}

// As the renderer decides it when it draws a shadow map.
function casts(mesh: Mesh | null | undefined): boolean {
  return Boolean(mesh?.castShadow && !(mesh.shadowCulled ?? mesh.viewCulled));
}

function boxOf(bounds: any): ShadowBox | null {
  if (!bounds) return null;
  const box: ShadowBox = bounds.min && bounds.max ? { min: [...bounds.min] as any, max: [...bounds.max] as any }
    : { min: [bounds.minX, bounds.minY, bounds.minZ], max: [bounds.maxX, bounds.maxY, bounds.maxZ] };
  return [...box.min, ...box.max].every(Number.isFinite) ? box : null;
}

// Widens a box by another that a matrix of a stream has placed.
function addPlaced(into: ShadowBox, box: ShadowBox, m: Numbers, at = 0): void {
  for (let row = 0; row < 3; row++) {
    let low = m[at + 12 + row]!, high = low;
    for (let column = 0; column < 3; column++) {
      const by = m[at + column * 4 + row]!, a = by * box.min[column]!, b = by * box.max[column]!;
      low += Math.min(a, b);
      high += Math.max(a, b);
    }
    into.min[row] = Math.min(into.min[row]!, low);
    into.max[row] = Math.max(into.max[row]!, high);
  }
}
const nothing = (): ShadowBox => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });

// The vertices of a skinned mesh by joint: a vertex lies between the places where its joints would put it, so the boxes of
// all joints hold it in every pose. off is how far the weights are from a sum of one.
interface Bones { positions: unknown; count: number; revision: unknown; boxes: Array<ShadowBox | null>; off: number }
const bonesOf = new WeakMap<object, Bones>();
function bones(vertices: Mesh, count: number): Bones {
  const held = bonesOf.get(vertices);
  if (held && isHeld(vertices) && held.positions === vertices.positions && held.count === count && held.revision === vertices.revision) return held;
  const { positions, joints, weights } = vertices, boxes: Array<ShadowBox | null> = [];
  let off = 0;
  for (let v = 0; v < count; v++) {
    let sum = 0;
    for (let i = v * 4; i < v * 4 + 4; i++) {
      const weight = Number(weights[i]);
      sum += weight;
      if (weight === 0) continue;
      const box = boxes[joints[i]] ||= nothing();
      for (let axis = 0; axis < 3; axis++) {
        const p = positions[v * 3 + axis];
        box.min[axis] = Math.min(box.min[axis]!, p);
        box.max[axis] = Math.max(box.max[axis]!, p);
      }
    }
    off = Math.max(off, Math.abs(sum - 1));
    if (!(off < 0.01)) { off = Infinity; break; }
  }
  const made = { positions: vertices.positions, count, revision: vertices.revision, boxes, off };
  bonesOf.set(vertices, made);
  return made;
}

const placed = new Float64Array(16);
function skinnedBox(mesh: Mesh): ShadowBox | null {
  const { vertices, skin, vertexCount } = mesh, poses = skin?.jointMatrices, model = mesh.modelMatrix || IDENTITY;
  if (mesh.computedMorph || !(vertexCount > 0) || !poses || !(vertices?.positions?.length >= vertexCount * 3) || !(vertices.joints?.length >= vertexCount * 4) || !(vertices.weights?.length >= vertexCount * 4)) return null;
  const { boxes, off } = bones(vertices, vertexCount), out = nothing();
  if (!(off < 1) || boxes.length * 16 > poses.length) return null;
  for (let joint = 0; joint < boxes.length; joint++) {
    if (!boxes[joint]) continue;
    for (let i = 0; i < 16; i++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += model[k * 4 + (i & 3)] * poses[joint * 16 + (i & 12) + k];
      placed[i] = sum;
    }
    addPlaced(out, boxes[joint]!, placed);
  }
  // A sum of weights that isn't one moves a vertex towards the origin, or away from it.
  const slack = (off + 1e-6) * Math.max(...out.min.map(Math.abs), ...out.max.map(Math.abs));
  for (let axis = 0; axis < 3; axis++) { out.min[axis]! -= slack; out.max[axis]! += slack; }
  return boxOf(out);
}

// Where casters are in a light's map, as least x and y and greatest x and y of each. A page then only compares four numbers.
const WHOLE = [-1, -1, 1, 1];
function placesIn(casters: Array<Caster | null>, m: Numbers): Float64Array {
  const places = new Float64Array(casters.length * 4);
  casters.forEach((caster, i) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, behind = 0;
    for (let corner = 0; caster?.box && corner < 8; corner++) {
      const { min, max } = caster.box, x = (corner & 1 ? max : min)[0], y = (corner & 2 ? max : min)[1], z = (corner & 4 ? max : min)[2];
      const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!, u = (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w, v = (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w;
      if (!(w > 0)) { behind++; continue; }
      minX = Math.min(minX, u); maxX = Math.max(maxX, u);
      minY = Math.min(minY, v); maxY = Math.max(maxY, v);
    }
    // It may be anywhere, or it reaches behind the light.
    if (caster && (!caster.box || behind && behind < 8)) { minX = minY = -Infinity; maxX = maxY = Infinity; }
    places.set([minX, minY, maxX, maxY], i * 4);
  });
  return places;
}

export class ShadowCasters {
  #known = [new Map<unknown, Caster>(), new Map<unknown, Caster>()];
  #meshes: Array<Caster | null> = [];
  #instanced: Array<Caster | null> = [];
  #restless: Changes = [];
  #copies: Copies | null = null;
  #compared = false;
  // An embedded picture's address can have millions of letters. Each is read once.
  #addresses = new Map<string, number>();
  // By the matrix of the light.
  #places = new Map<Numbers, Float64Array[]>();

  // Reads the casters of a frame. Returns the boxes of the world in which something has changed since the last one, or null
  // if that may be anywhere, as in the first frame.
  update(source: CasterSource): ShadowBox[] | null {
    const known = this.#known, now = [new Map<unknown, Caster>(), new Map<unknown, Caster>()], changes: Changes = [];
    if (this.#addresses.size > 1000) this.#addresses.clear();
    const frame = { ...source, pictures: picturesOf(source.textures), addresses: this.#addresses };
    const read = (kind: number, describe: typeof describeMesh) => (mesh: Mesh) => {
      if (!casts(mesh)) return null;
      let key = mesh.id;
      for (let i = 2; now[kind]!.has(key); i++) key = mesh.id + "#" + i;
      const caster = describe(mesh, frame, known[kind]!.get(key), changes);
      if (caster) now[kind]!.set(key, caster);
      return caster;
    };
    const { meshObjects = [], instancedMeshes = [] } = source.bundle;
    this.#meshes = meshObjects.map(read(0, describeMesh));
    this.#instanced = instancedMeshes.map(read(1, describeInstances));
    this.#known = now;
    const last = this.#restless, { copies = null } = source, placed = this.#copies;
    this.#restless = (source.restless || []).map(boxOf);
    // A list never changes. Whoever moves a copy makes a new one.
    this.#copies = copies && (placed?.list === copies.places ? placed : { list: copies.places, places: Float64Array.from(copies.places) });
    this.#places.clear();
    const compared = this.#compared;
    this.#compared = !source.redrawn;
    if (!compared || source.redrawn) return null;
    known.forEach((casters, kind) => { for (const [key, old] of casters) if (!now[kind]!.has(key)) changes.push(old.box); });
    changes.push(...last, ...this.#restless, ...movedCopies(placed, this.#copies, copies?.box));
    return changes.includes(null) ? null : changes as ShadowBox[];
  }

  // The bundle with only the casters that may touch a page of a light's map: least x and y and greatest x and y, where the
  // map goes from -1 to 1. Each keeps its place in its list.
  near<B extends Bundle>(bundle: B, light: Numbers, page: Numbers = WHOLE): B {
    let places = this.#places.get(light);
    if (!places) this.#places.set(light, places = [placesIn(this.#meshes, light), placesIn(this.#instanced, light)]);
    // An eighth of a texel, for what the graphics card rounds.
    const hair = (page[2]! - page[0]!) / 1024, minX = page[0]! - hair, minY = page[1]! - hair, maxX = page[2]! + hair, maxY = page[3]! + hair;
    const keep = (meshes: Mesh[] | undefined, at: Float64Array) => meshes?.map((mesh, i) =>
      at[i * 4]! > maxX || at[i * 4 + 1]! > maxY || at[i * 4 + 2]! < minX || at[i * 4 + 3]! < minY ? null : mesh);
    return { ...bundle, meshObjects: keep(bundle.meshObjects, places[0]!), instancedMeshes: keep(bundle.instancedMeshes, places[1]!) };
  }
}

interface Copies { list: Numbers; places: Float64Array }
function movedCopies(old: Copies | null, now: Copies | null, box?: (places: Numbers, copy: number) => Bounds): Changes {
  if (old === now) return [];
  if (!old || !now) return [null];
  const changes: Changes = [], both = [old.places, now.places], count = Math.max(old.places.length, now.places.length);
  for (let i = 0; i < count; i++) {
    if (Object.is(old.places[i], now.places[i])) continue;
    if (changes.length >= 2 * FEW) return [null];
    const copy = Math.floor(i / 7);
    for (const places of both) if (copy * 7 + 7 <= places.length) changes.push(boxOf(box!(places, copy)));
    i = copy * 7 + 6;
  }
  return changes;
}

const numbers = new WeakMap<object, number>();
let numbered = 0;
function numberOf(thing: object): number {
  if (!numbers.has(thing)) numbers.set(thing, ++numbered);
  return numbers.get(thing)!;
}

// A number for the pictures of all textures that have arrived. A sharper one that takes the place of another has a view of its own.
function picturesOf(textures: CasterSource["textures"]): number {
  let hash = START;
  textures?.forEach((texture) => {
    const { loaded, view = texture } = (texture || {}) as Mesh;
    if (loaded) hash = hashWord(hash, numberOf(view));
  });
  return hash;
}

// What a material changes about a shadow: the holes that it cuts.
const cuts = (material: Mesh | undefined) => Number(material?.alphaCutoff) > 0;
function hashMaterial(hash: number, material: Mesh | undefined, { pictures, addresses }: Frame): number {
  if (!cuts(material)) return hash;
  hash = hashNumbers(hash, [Number(material!.alphaCutoff), Number(material!.opacity ?? 1), pictures]);
  const address = String(material!.textureDescriptors?.baseColor?.uri || material!.texture);
  if (!addresses.has(address)) addresses.set(address, hashText(START, address));
  return hashWord(hash, addresses.get(address)!);
}

// The lists of a mesh's vertices that show in its shadow.
const shadowed = (vertices: Mesh | undefined, material: Mesh | undefined): Numbers[] =>
  [vertices?.positions, vertices?.indices, cuts(material) && vertices?.uvs].filter(Boolean);
const isHeld = (vertices: Mesh | undefined) => vertices?.immutable === true && vertices.dynamic !== true;

// Whether the scene's own code places the vertices of a mesh. A whole shader may be in either field.
function placesVertices(material: Mesh | undefined): boolean {
  return Boolean(material?.customVertexWGSL || material?.shaderBackend === "selena" && material.customFragmentWGSL && !material.shaderLayout?.surface);
}

function describeMesh(mesh: Mesh, source: Frame, old: Caster | undefined, changes: Changes): Caster | null {
  const { bundle } = source, { vertices, vertexOffset, vertexCount, bounds } = mesh, material = bundle.materials?.[mesh.materialIndex | 0];
  const simulated = Boolean(source.simulated?.has(mesh.id)), reshaped = placesVertices(material);
  const made = (hash: number): Caster => {
    const box = simulated || mesh.computedMorph || reshaped ? null : mesh.skin ? skinnedBox(mesh) : boxOf(bounds);
    if (old) changes.push(old.box);
    changes.push(box);
    return { hash, box };
  };
  // It moves in every frame.
  if (source.redrawn || simulated || mesh.isDynamic || mesh.dynamic || mesh.skin || mesh.computedMorph || mesh._crowdBatch || mesh._crowdSkin) return made(0);
  let hash = hashWord(hashMaterial(hashNumber(START, vertexCount), material, source), Number(reshaped));
  if (bounds?.min) hash = hashNumbers(hashNumbers(hash, bounds.min), bounds.max);
  else if (bounds) for (const side of SIDES) hash = hashNumber(hash, bounds[side]);
  if (!mesh.directVertices && bundle.worldMeshPositions) {
    hash = hashWord(hash, hashNumbers(START, slice(bundle.worldMeshPositions, vertexOffset * 3, vertexCount * 3)));
    if (cuts(material) && bundle.worldMeshUVs) hash = hashWord(hash, hashNumbers(START, slice(bundle.worldMeshUVs, vertexOffset * 2, vertexCount * 2)));
  }
  // A mesh that stands still stops being written to the shared stream. Its own copy holds the same positions.
  else if (mesh._worldBakedMatrix && vertices?.positions) {
    hash = hashWord(hash, hashHeld(vertices.positions));
    if (cuts(material) && vertices.uvs) hash = hashWord(hash, hashHeld(vertices.uvs));
  } else {
    hash = hashNumbers(hashValue(hashValue(hash, mesh.geometryRevision), vertexOffset), mesh.modelMatrix);
    if (isHeld(vertices)) for (const values of shadowed(vertices, material)) hash = hashWord(hash, numberOf(values));
  }
  return old?.hash === hash ? old : made(hash);
}

function slice(values: Numbers, from: number, count: number): Numbers {
  return ArrayBuffer.isView(values) ? (values as Float32Array).subarray(from, from + count) : Array.prototype.slice.call(values, from, from + count);
}

const SIDES = ["minX", "minY", "minZ", "maxX", "maxY", "maxZ"];
const SHAPE = ["kind", "size", "width", "height", "depth", "radius", "radiusTop", "radiusBottom", "tube", "segments", "radialSegments", "tubularSegments", "geometryRevision"];

function describeInstances(mesh: Mesh, source: Frame, old: Caster | undefined, changes: Changes): Caster | null {
  const packed = mesh._quantizedTRS && !mesh.parentNode ? mesh._quantizedTRS.words as Uint32Array : null;
  const count = Math.max(0, Math.floor(Number(mesh.instanceCount ?? mesh.count) || 0)), live: Numbers | null | undefined = packed || mesh._cachedTransforms || mesh.transforms;
  if (!count || !live || !packed && live.length < count * 16) return null;
  const material = source.bundle.materials?.[mesh.materialIndex | 0], reshaped = Boolean(material?.customVertexWGSL);
  let hash = hashNumber(hashMaterial(START, material, source), count);
  for (const name of SHAPE) hash = hashValue(hash, mesh[name]);
  const { vertices } = mesh;
  hash = hashValue(hashValue(hash, vertices?.count), vertices?.revision);
  for (const values of shadowed(vertices, material)) hash = hashWord(hash, isHeld(vertices) ? hashHeld(values) : hashNumbers(START, values));
  // The words of a packed stream are places in a cell, which moves with the instances.
  if (packed) hash = hashNumbers(hashNumbers(hash, mesh._quantizedTRS.origin), mesh._quantizedTRS.step);
  const length = packed ? packed.length : count * 16, same = old?.hash === hash && old.rows!.length === length;
  const moved = same ? movedRows(old.rows!, live) : null;
  if (moved?.length === 0) return old!;
  const box = reshaped ? null : boxOf(source.instancedBounds(mesh));
  const one = moved && !packed && box && moved.length <= FEW ? boxOf(source.instancedBounds(single(mesh))) : null;
  if (one) for (const row of moved!) for (const rows of [old!.rows!, live]) {
    const at = nothing();
    addPlaced(at, one, rows, row * 16);
    // An instance whose matrix isn't finite draws nothing.
    if (boxOf(at)) changes.push(at);
  } else {
    if (old) changes.push(old.box);
    changes.push(box);
  }
  if (moved && !packed) for (const row of moved) for (let i = row * 16; i < row * 16 + 16; i++) old!.rows![i] = live[i]!;
  return { hash, box, rows: moved && !packed ? old!.rows! : packed ? packed.slice() : Float32Array.from(slice(live, 0, length)) };
}

// The instances whose matrices differ. A packed stream counts in runs of the same length.
function movedRows(old: Float32Array | Uint32Array, live: Numbers): number[] {
  const rows: number[] = [], now = live.constructor === old.constructor ? live as typeof old : (old.constructor as Float32ArrayConstructor).from(slice(live, 0, old.length));
  // Word for word, which is quicker than number for number.
  const before = new Uint32Array(old.buffer, old.byteOffset, old.length), after = new Uint32Array(now.buffer, now.byteOffset, old.length);
  for (let i = 0; i < before.length; i++) {
    if (before[i] === after[i]) continue;
    rows.push(i >> 4);
    i |= 15;
  }
  return rows;
}

// The mesh with one instance, which stands at the origin.
function single(mesh: Mesh): Mesh {
  const own = (value: unknown) => ({ value, configurable: true, writable: true, enumerable: true });
  return Object.create(mesh, { transforms: own(IDENTITY), _cachedTransforms: own(IDENTITY), _quantizedTRS: own(null), count: own(1), instanceCount: own(1) });
}

// The box that a light's map covers. All of its pages change with it, so it stays while the scene fits in and fills most of
// it. A side that a moving caster pushes outwards gives way by more than it must. If others have come or gone, as when a
// model has loaded, the map is made as sharp as it can be.
export function steadyBounds(last: Bounds | null | undefined, now: Bounds, others = false): Bounds {
  if (!last) return now;
  const span = (box: Bounds) => Math.max(box.maxX - box.minX, box.maxY - box.minY, box.maxZ - box.minZ);
  const spare = others ? 0 : span(now) / 16, out = { ...last };
  let fits = true;
  for (const axis of ["X", "Y", "Z"] as const) {
    if (!(now[`min${axis}`] >= last[`min${axis}`])) { out[`min${axis}`] = now[`min${axis}`] - spare; fits = false; }
    if (!(now[`max${axis}`] <= last[`max${axis}`])) { out[`max${axis}`] = now[`max${axis}`] + spare; fits = false; }
  }
  // If the scene has shrunk or jumped, the box would hold too much beside it.
  return span(out) > (others ? 1.1 : 1.5) * span(now) ? now : fits ? last : out;
}

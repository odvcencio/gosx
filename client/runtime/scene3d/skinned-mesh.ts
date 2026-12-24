// Where the vertices of a skinned mesh are now. The shaders move them on the
// graphics card, so picking, overlays and wireframes work it out again here.
interface SceneSkinnedMesh { vertices: any; skin: any; bounds?: any; modelMatrix?: ArrayLike<number>; resourceOwner?: object }
interface SceneBox { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }
// The parts of a character share a skin, so each part has a buffer of its own.
const sceneSkinnedPoses = new WeakMap<object, Float32Array>();
const sceneSkinnedReaches = new WeakMap<object, { positions: any; revision: any; boxes: Map<number, SceneBox> }>();

function sceneGrowBox(box: SceneBox | undefined, by: SceneBox): SceneBox {
  if (!box) return { ...by };
  box.minX = Math.min(box.minX, by.minX); box.minY = Math.min(box.minY, by.minY); box.minZ = Math.min(box.minZ, by.minZ);
  box.maxX = Math.max(box.maxX, by.maxX); box.maxY = Math.max(box.maxY, by.maxY); box.maxZ = Math.max(box.maxZ, by.maxZ);
  return box;
}

function sceneSkinnedPositions(mesh: SceneSkinnedMesh): ArrayLike<number> {
  const { positions, joints, weights, count } = mesh.vertices, matrices = mesh.skin.jointMatrices, owner = mesh.resourceOwner || mesh;
  if (!joints || !weights || !matrices) return positions;
  let out = sceneSkinnedPoses.get(owner);
  if (out?.length !== count * 3) sceneSkinnedPoses.set(owner, out = new Float32Array(count * 3));
  else out.fill(0);
  for (let i = 0; i < count * 4; i++) {
    const weight = weights[i], m = joints[i] * 16, to = (i >> 2) * 3;
    if (!weight || m + 16 > matrices.length) continue;
    const x = positions[to], y = positions[to + 1], z = positions[to + 2];
    for (let axis = 0; axis < 3; axis++) out[to + axis] += weight * (matrices[m + axis] * x + matrices[m + axis + 4] * y + matrices[m + axis + 8] * z + matrices[m + axis + 12]);
  }
  return out;
}

// sceneSkinnedBounds holds every vertex of the current pose, without a walk
// over the vertices: each lies among the places where its joints move it, so
// the moved boxes of the vertices that each joint pulls hold them all.
function sceneSkinnedBounds(mesh: SceneSkinnedMesh): SceneBox | null {
  const { positions, joints, weights, count, revision } = mesh.vertices, matrices = mesh.skin.jointMatrices;
  if (!joints || !weights || !matrices) return mesh.bounds;
  let reach = sceneSkinnedReaches.get(mesh.vertices);
  if (!reach || reach.positions !== positions || reach.revision !== revision) {
    sceneSkinnedReaches.set(mesh.vertices, reach = { positions, revision, boxes: new Map() });
    for (let i = 0; i < count * 4; i++) {
      if (!weights[i]) continue;
      const at = (i >> 2) * 3, x = positions[at], y = positions[at + 1], z = positions[at + 2];
      reach.boxes.set(joints[i], sceneGrowBox(reach.boxes.get(joints[i]), { minX: x, minY: y, minZ: z, maxX: x, maxY: y, maxZ: z }));
    }
  }
  let all: SceneBox | undefined;
  for (const [joint, box] of reach.boxes) {
    // The engine's own joint matrices are a Float32Array, which shares its memory with subarray.
    const moved = sceneTransformMeshBounds(box, (matrices.subarray || Array.prototype.slice).call(matrices, joint * 16, joint * 16 + 16));
    if (moved) all = sceneGrowBox(all, moved);
  }
  return all ? sceneTransformMeshBounds(all, mesh.modelMatrix) : null;
}

if (typeof window !== "undefined" && window.__gosx_scene3d_api) window.__gosx_scene3d_api.sceneSkinnedMesh = { positions: sceneSkinnedPositions, bounds: sceneSkinnedBounds };

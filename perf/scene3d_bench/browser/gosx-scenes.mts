// Skinned, post-effect, splat and streamed scenes for GoSX.
import { postScene } from './fixture.mts';
import { splatCamera, splatFile } from './scenes.mts';

// Feature files that a mounted page would load for each scene.
export const gosxFeatures = {
  skinned: () => ['animation'],
  post: backend => ['postfx-' + (backend === 'webgpu' ? 'webgpu' : 'webgl')],
  splats: () => ['splat'],
  stream: () => [],
};

export async function build({ target, device, spec, fixture, api, camera, viewport, hex, boxGeometry }) {
  const objects = [];
  let bundle, effects = [], splats = [], revision = 1;
  const rebuild = (still = true) => {
    bundle = api.createSceneRenderBundle(spec.width, spec.height, '#101820', camera, objects, [], [], [], [], {}, 0,
      [], [], [], [], effects, 0, false, { retainedGeometry: true }, null, null, splats);
    if (still) bundle.staticMeshRevision = revision;
  };
  const draw = index => target.render(bundle, viewport, { sceneTime: index / 60, nowMS: index * 1000 / 60, active: true });
  const base = { backend: target.kind === 'webgpu' ? 'webgpu' : 'webgl2', device,
    stats() { return target.getStats?.() ?? target.diagnostics?.() ?? null; },
    dispose() { target.dispose?.(); } };
  const object = (id, vertices, rgb, extra) => api.normalizeSceneObject({ id, kind: 'mesh', materialKind: 'standard', unlit: true,
    color: hex(rgb), vertices, size: 1, x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0,
    static: true, castShadow: false, receiveShadow: false, pickable: false, ...extra }, objects.length, null);
  const blank = (count, normals) => ({ uvs: new Float32Array(count * 2),
    tangents: Float32Array.from({ length: count * 4 }, (_, i) => +(i % 4 === 0 || i % 4 === 3)), normals });

  if (BENCH_KIND === 'skinned') {
    const { rig } = fixture, data = rig.mesh, animation = globalThis.__gosx_scene3d_animation_api, count = data.positions.length / 3;
    if (!animation) throw new Error('GoSX animation file is not loaded');
    const vertices = { count, immutable: true, revision: 0, positions: data.positions, ...blank(count, data.normals),
      joints: Float32Array.from(data.joints), weights: data.weights, indices: data.indices };
    const nodes = rig.joints.map((joint, i) => ({ translation: joint.offset, rotation: [0, 0, 0, 1], scale: [1, 1, 1],
      children: rig.joints.flatMap((other, j) => other.parent === i ? [j] : []) }));
    const [, qy, , qw] = rig.rotation, cos = 1 - 2 * qy * qy, sin = 2 * qy * qw;
    const figures = [];
    for (let i = 0; i < spec.count; i++) {
      const [x, y, z] = fixture.positions.subarray(i * 3, i * 3 + 3), s = fixture.sizes[i];
      const skin = { joints: rig.joints.map((_, j) => j), inverseBindMatrices: data.inverseBinds };
      const root = new Float32Array([s * cos, 0, -s * sin, 0, 0, s, 0, 0, s * sin, 0, s * cos, 0, x, y, z, 1]);
      // One pose per figure, as a mounted model keeps it: node to rotation.
      const pose = new Map(rig.joints.map((joint, j) => [j, { translation: joint.offset,
        rotation: rig.rotations.subarray((i * rig.joints.length + j) * 4, (i * rig.joints.length + j) * 4 + 4) }]));
      objects.push(object('figure-' + i, vertices, fixture.colors[i], { skin, static: false }));
      figures.push({ skin: objects[i].skin, root, pose });
    }
    const roots = [0];
    const animate = index => {
      rig.update(index);
      for (const { skin, root, pose } of figures) {
        skin.jointMatrices = animation.computeJointMatrices(skin, animation.buildNodeTransforms(nodes, pose, root, roots));
      }
    };
    animate(0);
    return { ...base, frame(index) { animate(index); rebuild(false); return draw(index); } };
  }

  if (BENCH_KIND === 'post') {
    const add = (id, rgb, boost, position, scale) => objects.push(object(id, boxGeometry, rgb, {
      x: position[0], y: position[1], z: position[2], scaleX: scale[0], scaleY: scale[1], scaleZ: scale[2],
      ...(boost > 1 ? { emissive: boost - 1 } : {}) }));
    add('wall', postScene.wall, 1, [0, 0, postScene.wallZ], postScene.wallSize);
    for (let i = 0; i < spec.count; i++) {
      add('box-' + i, fixture.colors[i], postScene.isBright(i) ? postScene.glow : 1, fixture.positions.subarray(i * 3, i * 3 + 3), Array(3).fill(fixture.sizes[i]));
    }
    const { bloom, ssao } = postScene, on = new Set(spec.effects);
    const chain = {
      ssao: { kind: 'ssao', radius: ssao.radius, intensity: ssao.intensity },
      bloom: { kind: 'bloom', mode: 'mip', threshold: bloom.threshold, intensity: bloom.strength, radius: bloom.radius },
      tonemap: { kind: 'toneMapping', mode: 'aces', exposure: 1 },
    };
    const apply = () => {
      // Without the curve the chain still needs its output step.
      effects = ['ssao', 'bloom'].filter(name => on.has(name)).map(name => chain[name]);
      effects.push(on.has('tonemap') ? chain.tonemap : { ...chain.tonemap, mode: 'linear' });
      rebuild();
    };
    apply();
    return { ...base, frame: draw, setEffect(name, enabled) { if (enabled) on.add(name); else on.delete(name); apply(); } };
  }

  if (BENCH_KIND === 'splats') {
    splats = [{ id: 'cloud', src: splatFile }];
    const frame = index => {
      const at = splatCamera(index);
      Object.assign(camera, { x: at.x, y: at.y, z: at.z, rotationY: at.yaw });
      rebuild();
      return draw(index);
    };
    // The file loads after the first frame that names it.
    const status = () => globalThis.__gosx_scene3d_splat_api?.getStatus('bench');
    const deadline = performance.now() + 120000;
    do {
      await frame(0);
      await new Promise(resolve => setTimeout(resolve, 16));
      if (performance.now() > deadline) throw new Error('GoSX splats did not load: ' + JSON.stringify(status()));
    } while (status()?.totalSplats !== spec.count);
    return { ...base, frame };
  }

  if (BENCH_KIND === 'stream') {
    const { world } = fixture, tiles = new Map();
    let filler;
    return { ...base, frame(index) {
      const changed = world.sync(index, tile => {
        const count = tile.positions.length / 3;
        filler ||= blank(count, null);
        tiles.set(tile.key, object(tile.key, { count, immutable: true, revision: 0, positions: tile.positions, normals: tile.normals,
          uvs: filler.uvs, tangents: filler.tangents, indices: world.indices }, tile.color, { x: tile.x, z: tile.z }));
      }, key => tiles.delete(key));
      if (changed) {
        objects.splice(0, objects.length, ...tiles.values());
        revision++;
      }
      const at = world.camera(index);
      Object.assign(camera, { x: at.x, y: at.y, z: at.z, rotationX: at.pitch });
      rebuild();
      return draw(index);
    } };
  }
  throw new Error('unsupported: no GoSX scene for ' + spec.kind);
}

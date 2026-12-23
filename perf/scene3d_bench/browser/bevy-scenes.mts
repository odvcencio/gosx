// Skinned, post-effect and streamed scenes for Bevy.
import { postScene } from './fixture.mts';

// Why a scene cannot run, or an empty string.
export function missing(spec) {
  if (spec.kind === 'splats') return 'Bevy has no Gaussian splat renderer';
  if (spec.effects?.includes('ssao')) return 'Bevy ambient occlusion does not run on WebGPU in a browser';
  return '';
}

export async function build({ app, spec, fixture, base }) {
  if (typeof app.add_rigs !== 'function') throw new Error('unsupported: rebuild the Bevy adapter for the ' + spec.kind + ' scene');
  // The first update creates the camera.
  app.frame(0);

  if (BENCH_KIND === 'skinned') {
    const { rig } = fixture, { mesh, joints } = rig;
    app.add_rigs(mesh.positions, mesh.normals, mesh.joints, mesh.weights, mesh.indices, mesh.inverseBinds,
      Int32Array.from(joints, joint => joint.parent), Float32Array.from(joints.flatMap(joint => joint.offset)), Float32Array.from(rig.rotation));
    return { ...base, frame(index) { app.frame_rigs(index, rig.update(index)); } };
  }

  if (BENCH_KIND === 'post') {
    const on = new Set(spec.effects);
    // Each engine scales its own blur levels, so the strengths are chosen to
    // give the same glow. They do not change the work.
    const apply = () => app.set_effects(on.has('bloom'), on.has('tonemap'), postScene.bloom.threshold, postScene.bloom.strength * .75, Math.log2(1 / .6));
    app.add_box(postScene.wall, 1, Float32Array.of(0, 0, postScene.wallZ), Float32Array.from(postScene.wallSize));
    for (let i = 0; i < spec.count; i++) {
      app.add_box(fixture.colors[i], postScene.isBright(i) ? postScene.glow : 1, fixture.positions.subarray(i * 3, i * 3 + 3), new Float32Array(3).fill(fixture.sizes[i]));
    }
    apply();
    return { ...base, frame(index) { app.frame(index); },
      setEffect(name, enabled) { if (enabled) on.add(name); else on.delete(name); apply(); } };
  }

  if (BENCH_KIND === 'stream') {
    const { world } = fixture;
    app.begin_world(world.indices);
    return { ...base, frame(index) {
      world.sync(index, tile => app.add_tile(tile.key, tile.x, tile.z, tile.color, tile.positions, tile.normals), key => app.remove_tile(key));
      const at = world.camera(index);
      app.frame_from(index, at.x, at.y, at.z, at.pitch);
    } };
  }
  throw new Error('unsupported: no Bevy scene for ' + spec.kind);
}

// Skinned, post-effect, splat and streamed scenes for Three.js.
import * as THREE from 'three';
import { postScene } from './fixture.mts';
import { splatCamera, splatFile } from './scenes.mts';

export async function build({ renderer, scene, camera, spec, fixture, device, materialFor }) {
  const gpu = spec.backend === 'webgpu';
  const base = { backend: spec.backend, device };
  const step = () => {
    // WebGPURenderer counts frames in its own requestAnimationFrame loop, and
    // updates bones and effect passes once per count. Count every frame here,
    // or an uncapped run would skip that work.
    renderer._nodes?.nodeFrame.update();
  };
  const render = () => { step(); renderer.render(scene, camera); };
  camera.position.set(0, 0, 18);

  if (BENCH_KIND === 'skinned') {
    const { rig } = fixture, data = rig.mesh;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
    geometry.setAttribute('skinIndex', new THREE.BufferAttribute(data.joints, 4));
    geometry.setAttribute('skinWeight', new THREE.BufferAttribute(data.weights, 4));
    geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
    const inverses = rig.joints.map((_, i) => new THREE.Matrix4().fromArray(data.inverseBinds, i * 16));
    const materials = new Map(), bones = [];
    for (let i = 0; i < spec.count; i++) {
      const rgb = fixture.colors[i];
      if (!materials.has(rgb)) materials.set(rgb, materialFor(rgb));
      const mesh = new THREE.SkinnedMesh(geometry, materials.get(rgb)), own = rig.joints.map(() => new THREE.Bone());
      rig.joints.forEach((joint, j) => {
        own[j].position.fromArray(joint.offset);
        (joint.parent < 0 ? mesh : own[joint.parent]).add(own[j]);
      });
      mesh.position.fromArray(fixture.positions, i * 3);
      mesh.quaternion.fromArray(rig.rotation);
      mesh.scale.setScalar(fixture.sizes[i]);
      mesh.bind(new THREE.Skeleton(own, inverses), new THREE.Matrix4());
      scene.add(mesh);
      bones.push(...own);
    }
    return { ...base, frame(index) {
      const rotations = rig.update(index);
      for (let i = 0; i < bones.length; i++) bones[i].quaternion.fromArray(rotations, i * 4);
      render();
    }, dispose() { renderer.dispose(); } };
  }

  if (BENCH_KIND === 'post') {
    const box = new THREE.BoxGeometry(1, 1, 1);
    const add = (rgb, boost, position, scale) => {
      const material = materialFor(rgb);
      material.color.multiplyScalar(boost);
      const mesh = new THREE.Mesh(box, material);
      mesh.position.set(...position);
      mesh.scale.set(...scale);
      scene.add(mesh);
    };
    add(postScene.wall, 1, [0, 0, postScene.wallZ], postScene.wallSize);
    for (let i = 0; i < spec.count; i++) {
      add(fixture.colors[i], postScene.isBright(i) ? postScene.glow : 1, fixture.positions.subarray(i * 3, i * 3 + 3), Array(3).fill(fixture.sizes[i]));
    }
    // Each engine scales its own blur levels, so the strengths are chosen to
    // give the same glow. They do not change the work.
    const on = new Set(spec.effects), { bloom: b, ssao: a } = postScene;
    if (gpu) {
      const { RenderPipeline } = await import('three/webgpu');
      const { pass, mrt, output, normalView, vec4 } = await import('three/tsl');
      const { bloom } = await import('three/addons/tsl/display/BloomNode.js');
      const { ssao } = await import('three/addons/tsl/display/SSAONode.js');
      let pipeline;
      const connect = () => {
        pipeline?.dispose();
        const scenePass = pass(scene, camera, { samples: 0 });
        if (on.has('ssao')) scenePass.setMRT(mrt({ output, normal: normalView }));
        let color = scenePass.getTextureNode('output');
        if (on.has('ssao')) {
          const occlusion = ssao(scenePass.getTextureNode('depth'), scenePass.getTextureNode('normal'), camera);
          occlusion.radius.value = a.radius;
          occlusion.intensity.value = a.intensity;
          occlusion.resolutionScale = 1;
          color = vec4(color.rgb.mul(occlusion.r), 1);
        }
        if (on.has('bloom')) color = color.add(bloom(color, b.strength * 1.7, b.radius, b.threshold));
        renderer.toneMapping = on.has('tonemap') ? THREE.ACESFilmicToneMapping : THREE.NoToneMapping;
        pipeline = new RenderPipeline(renderer, color);
      };
      connect();
      return { ...base, frame() { step(); pipeline.render(); },
        setEffect(name, enabled) { if (enabled) on.add(name); else on.delete(name); connect(); },
        dispose() { pipeline.dispose(); renderer.dispose(); } };
    }
    const { EffectComposer } = await import('three/addons/postprocessing/EffectComposer.js');
    const { RenderPass } = await import('three/addons/postprocessing/RenderPass.js');
    const { SSAOPass } = await import('three/addons/postprocessing/SSAOPass.js');
    const { UnrealBloomPass } = await import('three/addons/postprocessing/UnrealBloomPass.js');
    const { OutputPass } = await import('three/addons/postprocessing/OutputPass.js');
    const composer = new EffectComposer(renderer), passes = {};
    composer.addPass(new RenderPass(scene, camera));
    if (on.has('ssao')) {
      passes.ssao = new SSAOPass(scene, camera, spec.width, spec.height, 16);
      Object.assign(passes.ssao, { kernelRadius: a.radius, minDistance: .00002, maxDistance: .004 });
      composer.addPass(passes.ssao);
    }
    passes.bloom = new UnrealBloomPass(new THREE.Vector2(spec.width, spec.height), b.strength * .7, b.radius, b.threshold);
    composer.addPass(passes.bloom);
    composer.addPass(new OutputPass());
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    return { ...base, frame() { composer.render(1 / 60); },
      setEffect(name, enabled) {
        if (name === 'tonemap') renderer.toneMapping = enabled ? THREE.ACESFilmicToneMapping : THREE.NoToneMapping;
        else passes[name].enabled = enabled;
      }, dispose() { composer.dispose(); renderer.dispose(); } };
  }

  if (BENCH_KIND === 'splats') {
    const { GaussianSplat } = await import('three/addons/objects/GaussianSplat.js');
    const { GaussianSplatPLYLoader } = await import('three/addons/loaders/GaussianSplatPLYLoader.js');
    scene.add(new GaussianSplat(await new GaussianSplatPLYLoader().loadAsync(splatFile)));
    return { ...base, frame(index) {
      const at = splatCamera(index);
      camera.position.set(at.x, at.y, at.z);
      camera.lookAt(0, 0, 0);
      render();
    }, dispose() { renderer.dispose(); } };
  }

  if (BENCH_KIND === 'stream') {
    const { world } = fixture, tiles = new Map(), materials = new Map();
    const index = new THREE.BufferAttribute(world.indices, 1);
    camera.rotation.order = 'YXZ';
    return { ...base, frame(frame) {
      world.sync(frame, tile => {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(tile.positions, 3));
        geometry.setAttribute('normal', new THREE.BufferAttribute(tile.normals, 3));
        geometry.setIndex(index);
        if (!materials.has(tile.color)) materials.set(tile.color, materialFor(tile.color));
        const mesh = new THREE.Mesh(geometry, materials.get(tile.color));
        mesh.position.set(tile.x, 0, tile.z);
        scene.add(mesh);
        tiles.set(tile.key, mesh);
      }, key => {
        const mesh = tiles.get(key);
        scene.remove(mesh);
        // The index is shared, so it must survive the tile that is dropped.
        mesh.geometry.setIndex(null);
        mesh.geometry.dispose();
        tiles.delete(key);
      });
      const at = world.camera(frame);
      camera.position.set(at.x, at.y, at.z);
      camera.rotation.set(at.pitch, 0, 0);
      render();
    }, dispose() { renderer.dispose(); } };
  }
  throw new Error('unsupported: no Three.js scene for ' + spec.kind);
}

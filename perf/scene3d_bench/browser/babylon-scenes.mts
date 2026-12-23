// Skinned, post-effect, splat and streamed scenes for Babylon.js.
import { Mesh } from '@babylonjs/core/Meshes/mesh.js';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData.js';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder.js';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import { Material } from '@babylonjs/core/Materials/material.js';
import { Color3 } from '@babylonjs/core/Maths/math.color.js';
import { postScene } from './fixture.mts';
import { splatCamera, splatFile } from './scenes.mts';

export async function build({ engine, scene, camera, spec, fixture, materialFor }) {
  const base = { backend: spec.backend, device: spec.backend === 'webgpu' ? engine._device : null,
    dispose() { scene.dispose(); engine.dispose(); } };
  const render = () => {
    engine.beginFrame();
    try { scene.render(); } finally { engine.endFrame(); }
  };
  const meshFrom = (name, arrays) => {
    const data = new VertexData(), mesh = new Mesh(name, scene);
    Object.assign(data, arrays);
    data.applyToMesh(mesh);
    // The shared triangles are counterclockwise; Babylon.js expects clockwise.
    mesh.sideOrientation = Material.CounterClockWiseSideOrientation;
    return mesh;
  };

  if (BENCH_KIND === 'skinned') {
    const { Skeleton } = await import('@babylonjs/core/Bones/skeleton.js');
    const { Bone } = await import('@babylonjs/core/Bones/bone.js');
    const { rig } = fixture, data = rig.mesh, bones = [], one = Vector3.One();
    const source = meshFrom('figure', { positions: data.positions, normals: data.normals, indices: data.indices,
      matricesIndices: Float32Array.from(data.joints), matricesWeights: data.weights });
    // Babylon.js derives the inverse bind matrices from the bones' rest pose.
    for (let i = 0; i < spec.count; i++) {
      const mesh = i ? source.clone('figure' + i) : source, skeleton = new Skeleton('rig' + i, 'rig' + i, scene), own = [];
      for (const joint of rig.joints) {
        own.push(new Bone(joint.name, skeleton, own[joint.parent] ?? null, Matrix.Translation(...joint.offset)));
      }
      mesh.skeleton = skeleton;
      mesh.position = Vector3.FromArray(fixture.positions, i * 3);
      mesh.rotationQuaternion = Quaternion.FromArray(rig.rotation);
      mesh.scaling.setAll(fixture.sizes[i]);
      mesh.material = materialFor(fixture.colors[i]);
      own.forEach((bone, j) => bones.push({ bone, scale: one, offset: Vector3.FromArray(rig.joints[j].offset), rotation: new Quaternion() }));
    }
    return { ...base, frame(index) {
      const rotations = rig.update(index);
      for (let i = 0; i < bones.length; i++) {
        const { bone, rotation } = bones[i];
        Quaternion.FromArrayToRef(rotations, i * 4, rotation);
        bone.rotationQuaternion = rotation;
      }
      render();
    } };
  }

  if (BENCH_KIND === 'post') {
    const { PBRMaterial } = await import('@babylonjs/core/Materials/PBR/pbrMaterial.js');
    const { ImageProcessingConfiguration } = await import('@babylonjs/core/Materials/imageProcessingConfiguration.js');
    await import('@babylonjs/core/PostProcesses/RenderPipeline/postProcessRenderPipelineManagerSceneComponent.js');
    const { DefaultRenderingPipeline } = await import('@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/defaultRenderingPipeline.js');
    const add = (rgb, boost, position, scale) => {
      const mesh = MeshBuilder.CreateBox('box', { size: 1 }, scene), material = new PBRMaterial('hdr', scene);
      material.unlit = true;
      material.albedoColor = Color3.FromInts((rgb >>> 16) & 255, (rgb >>> 8) & 255, rgb & 255).toLinearSpace().scale(boost);
      mesh.material = material;
      mesh.position.set(...position);
      mesh.scaling.set(...scale);
    };
    add(postScene.wall, 1, [0, 0, postScene.wallZ], postScene.wallSize);
    for (let i = 0; i < spec.count; i++) {
      add(fixture.colors[i], postScene.isBright(i) ? postScene.glow : 1, fixture.positions.subarray(i * 3, i * 3 + 3), Array(3).fill(fixture.sizes[i]));
    }
    let occlusion;
    if (spec.effects.includes('ssao')) {
      const { SSAO2RenderingPipeline } = await import('@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/ssao2RenderingPipeline.js');
      const { Constants } = await import('@babylonjs/core/Engines/constants.js');
      if (spec.backend === 'webgpu') await import('@babylonjs/core/Engines/WebGPU/Extensions/engine.multiRender.js');
      occlusion = new SSAO2RenderingPipeline('ssao', scene, { ssaoRatio: 1, blurRatio: 1 }, [camera], false, Constants.TEXTURETYPE_HALF_FLOAT);
      Object.assign(occlusion, { radius: postScene.ssao.radius, totalStrength: postScene.ssao.intensity, samples: 16, maxZ: 200, minZAspect: .5 });
    }
    const chain = new DefaultRenderingPipeline('post', true, scene, [camera]);
    chain.samples = 1;
    chain.fxaaEnabled = false;
    chain.bloomEnabled = true;
    chain.bloomThreshold = postScene.bloom.threshold;
    // Each engine scales its own blur levels, so the strengths are chosen to
    // give the same glow. They do not change the work.
    chain.bloomWeight = postScene.bloom.strength * 1.8;
    chain.bloomScale = .5;
    chain.bloomKernel = 64;
    chain.imageProcessing.toneMappingEnabled = true;
    chain.imageProcessing.toneMappingType = ImageProcessingConfiguration.TONEMAPPING_ACES;
    // Same curve as Three.js, which builds this exposure into its own.
    chain.imageProcessing.exposure = 1 / .6;
    return { ...base, frame: render, setEffect(name, enabled) {
      if (name === 'bloom') chain.bloomEnabled = enabled;
      if (name === 'tonemap') chain.imageProcessing.toneMappingEnabled = enabled;
      if (name === 'ssao') occlusion.totalStrength = enabled ? postScene.ssao.intensity : 0;
    } };
  }

  if (BENCH_KIND === 'splats') {
    const { GaussianSplattingMesh } = await import('@babylonjs/core/Meshes/GaussianSplatting/gaussianSplattingMesh.js');
    const cloud = new GaussianSplattingMesh('cloud', null, scene, false);
    // The other engines sort on the GPU when they have WebGPU.
    if (spec.backend === 'webgpu') cloud.useGpuSort = true;
    const data = await (await fetch(splatFile)).arrayBuffer();
    await cloud.updateDataAsync(await GaussianSplattingMesh.ConvertPLYToSplatAsync(data));
    if (cloud.splatCount !== spec.count) throw new Error('Babylon.js loaded ' + cloud.splatCount + ' splats');
    return { ...base, frame(index) {
      const at = splatCamera(index);
      camera.position.set(at.x, at.y, at.z);
      camera.setTarget(Vector3.Zero());
      render();
    } };
  }

  if (BENCH_KIND === 'stream') {
    const { world } = fixture, tiles = new Map();
    return { ...base, frame(frame) {
      world.sync(frame, tile => {
        const mesh = meshFrom(tile.key, { positions: tile.positions, normals: tile.normals, indices: world.indices });
        mesh.position.set(tile.x, 0, tile.z);
        mesh.material = materialFor(tile.color);
        tiles.set(tile.key, mesh);
      }, key => {
        tiles.get(key).dispose();
        tiles.delete(key);
      });
      const at = world.camera(frame);
      camera.position.set(at.x, at.y, at.z);
      camera.setTarget(new Vector3(at.x, at.y + Math.sin(at.pitch), at.z - Math.cos(at.pitch)));
      render();
    } };
  }
  throw new Error('unsupported: no Babylon.js scene for ' + spec.kind);
}

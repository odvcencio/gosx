// Skinned, post-effect, splat and streamed scenes for PlayCanvas.
import * as pc from 'playcanvas';
import { postScene } from './fixture.mts';
import { splatCamera, splatFile } from './scenes.mts';

export async function build({ app, camera, device, spec, fixture, backend }) {
  const base = { backend, device: backend === 'webgpu' ? device.wgpu : null, dispose() { app.destroy(); } };
  const render = () => { app.update(1 / 60); app.render(); };
  app.autoRender = false;
  camera.setPosition(0, 0, 18);
  const materials = new Map();
  const materialFor = (rgb, boost = 1) => {
    const key = rgb + ':' + boost;
    if (!materials.has(key)) {
      const material = new pc.StandardMaterial();
      material.useLighting = material.useSkybox = false;
      material.diffuse = new pc.Color(0, 0, 0);
      material.emissive = new pc.Color((rgb >> 16 & 255) / 255, (rgb >> 8 & 255) / 255, (rgb & 255) / 255);
      material.emissiveIntensity = boost;
      material.update();
      materials.set(key, material);
    }
    return materials.get(key);
  };
  const place = (mesh, rgb) => {
    const entity = new pc.Entity();
    entity.addComponent('render', { meshInstances: [new pc.MeshInstance(mesh, materialFor(rgb))] });
    app.root.addChild(entity);
    return entity;
  };

  if (BENCH_KIND === 'skinned') {
    const { rig } = fixture, data = rig.mesh, bones = [];
    const mesh = new pc.Mesh(device);
    mesh.setPositions(data.positions);
    mesh.setNormals(data.normals);
    mesh.setVertexStream(pc.SEMANTIC_BLENDINDICES, Uint8Array.from(data.joints), 4, undefined, pc.TYPE_UINT8, false);
    mesh.setVertexStream(pc.SEMANTIC_BLENDWEIGHT, data.weights, 4);
    mesh.setIndices(data.indices);
    mesh.update();
    const skin = new pc.Skin(device, rig.joints.map((_, i) => new pc.Mat4().set(data.inverseBinds.subarray(i * 16, i * 16 + 16))), rig.joints.map(j => j.name));
    mesh.skin = skin;
    for (let i = 0; i < spec.count; i++) {
      const entity = place(mesh, fixture.colors[i]), own = rig.joints.map(joint => new pc.GraphNode(joint.name));
      rig.joints.forEach((joint, j) => {
        own[j].setLocalPosition(...joint.offset);
        (joint.parent < 0 ? entity : own[joint.parent]).addChild(own[j]);
      });
      entity.setLocalPosition(...fixture.positions.subarray(i * 3, i * 3 + 3));
      entity.setLocalRotation(...rig.rotation);
      entity.setLocalScale(...Array(3).fill(fixture.sizes[i]));
      const instance = new pc.SkinInstance(skin);
      instance.bones = own;
      instance.rootBone = own[0];
      entity.render.meshInstances[0].skinInstance = instance;
      bones.push(...own);
    }
    return { ...base, frame(index) {
      const r = rig.update(index);
      for (let i = 0, k = 0; i < bones.length; i++, k += 4) bones[i].setLocalRotation(r[k], r[k + 1], r[k + 2], r[k + 3]);
      render();
    } };
  }

  if (BENCH_KIND === 'post') {
    const box = pc.Mesh.fromGeometry(device, new pc.BoxGeometry());
    const add = (rgb, boost, position, scale) => {
      const entity = place(box, rgb);
      entity.render.meshInstances[0].material = materialFor(rgb, boost);
      entity.setLocalPosition(...position);
      entity.setLocalScale(...scale);
    };
    add(postScene.wall, 1, [0, 0, postScene.wallZ], postScene.wallSize);
    for (let i = 0; i < spec.count; i++) {
      add(fixture.colors[i], postScene.isBright(i) ? postScene.glow : 1, fixture.positions.subarray(i * 3, i * 3 + 3), Array(3).fill(fixture.sizes[i]));
    }
    const frame = new pc.CameraFrame(app, camera.camera);
    frame.rendering.renderFormats = [pc.PIXELFORMAT_RGBA16F];
    frame.rendering.samples = 1;
    // Each engine scales its own blur levels, so the strengths are chosen to
    // give the same glow. They do not change the work.
    const settings = {
      tonemap: on => { frame.rendering.toneMapping = on ? pc.TONEMAP_ACES : pc.TONEMAP_LINEAR; },
      bloom: on => { frame.bloom.intensity = on ? postScene.bloom.strength * .78 : 0; },
      ssao: on => { frame.ssao.type = on ? pc.SSAOTYPE_COMBINE : pc.SSAOTYPE_NONE; },
    };
    frame.bloom.threshold = postScene.bloom.threshold;
    frame.bloom.blurLevel = 5;
    Object.assign(frame.ssao, { radius: postScene.ssao.radius, intensity: postScene.ssao.intensity, samples: 16, scale: 1 });
    for (const name of spec.effects) settings[name](true);
    frame.update();
    return { ...base, frame: render, setEffect(name, on) { settings[name](on); frame.update(); },
      dispose() { frame.destroy(); app.destroy(); } };
  }

  if (BENCH_KIND === 'splats') {
    const asset = new pc.Asset('cloud', 'gsplat', { url: splatFile });
    await new Promise((resolve, reject) => {
      asset.once('load', resolve);
      asset.once('error', message => reject(new Error(String(message))));
      app.assets.add(asset);
      app.assets.load(asset);
    });
    const entity = new pc.Entity();
    entity.addComponent('gsplat', { asset });
    app.root.addChild(entity);
    return { ...base, frame(index) {
      const at = splatCamera(index);
      camera.setPosition(at.x, at.y, at.z);
      camera.lookAt(0, 0, 0);
      render();
    } };
  }

  if (BENCH_KIND === 'stream') {
    const { world } = fixture, tiles = new Map();
    return { ...base, frame(frame) {
      world.sync(frame, tile => {
        const mesh = new pc.Mesh(device);
        mesh.setPositions(tile.positions);
        mesh.setNormals(tile.normals);
        mesh.setIndices(world.indices);
        mesh.update();
        const entity = place(mesh, tile.color);
        entity.setLocalPosition(tile.x, 0, tile.z);
        tiles.set(tile.key, entity);
      }, key => {
        // Destroying the entity releases its mesh, whose last user it was.
        tiles.get(key).destroy();
        tiles.delete(key);
      });
      const at = world.camera(frame);
      camera.setPosition(at.x, at.y, at.z);
      camera.setEulerAngles(at.pitch * 180 / Math.PI, 0, 0);
      render();
    } };
  }
  throw new Error('unsupported: no PlayCanvas scene for ' + spec.kind);
}

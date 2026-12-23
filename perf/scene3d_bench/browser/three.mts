import * as THREE from 'three';

const unsupported = (reason) => new Error(`unsupported: ${reason}`);

export async function create(canvas, spec, fixture) {
  if (!['webgpu', 'webgl2'].includes(spec?.backend)) throw unsupported('unknown backend');
  if (spec.kind === 'shadow' && spec.shadowCount > 0) {
    throw unsupported('omnidirectional shadow maps are not implemented');
  }
  if (!fixture?.positions || !fixture?.colors || !fixture?.sizes ||
      fixture.positions.length < spec.count * 3 || fixture.colors.length < spec.count ||
      fixture.sizes.length < spec.count) throw unsupported('invalid fixture');
  if (spec.lightCount > 0 && (!fixture.lights || fixture.lights.length < spec.lightCount * 3)) {
    throw unsupported('point-light positions unavailable');
  }

  let renderer;
  if (spec.backend === 'webgpu' || BENCH_KIND === 'splats') {
    const { WebGPURenderer } = await import('three/webgpu');
    renderer = new WebGPURenderer({ canvas, antialias: false, forceWebGL: spec.backend !== 'webgpu' });
    await renderer.init();
    if (spec.backend === 'webgpu' && !renderer.backend?.isWebGPUBackend) {
      renderer.dispose();
      throw unsupported('WebGPU backend was not selected');
    }
  } else {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false });
    if (!renderer.capabilities.isWebGL2) {
      renderer.dispose();
      throw unsupported('WebGL2 backend unavailable');
    }
  }

  renderer.setPixelRatio(1);
  renderer.setSize(spec.width, spec.height, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.toneMappingExposure = 1;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color().setRGB(16 / 255, 24 / 255, 32 / 255, THREE.SRGBColorSpace);
  const camera = new THREE.PerspectiveCamera(50, spec.width / spec.height, 0.1, 200);
  const root = new THREE.Group();
  scene.add(root);
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const lit = ['pbr', 'lights', 'shadow'].includes(spec.kind);
  const materialFor = (rgb) => {
    const color = new THREE.Color().setRGB(((rgb >>> 16) & 255) / 255, ((rgb >>> 8) & 255) / 255, (rgb & 255) / 255, THREE.SRGBColorSpace);
    return lit
      ? new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.1 })
      : new THREE.MeshBasicMaterial({ color });
  };
  if (BENCH_KIND !== 'base') {
    const { build } = await import('./three-scenes.mts');
    return build({ renderer, scene, camera, spec, fixture, materialFor, device: spec.backend === 'webgpu' ? renderer.backend.device : null });
  }
  if (lit) {
    scene.add(new THREE.AmbientLight(0xffffff, 0.3));
    const directional = new THREE.DirectionalLight(0xffffff, 1.2);
    directional.position.set(3, 5, 4);
    scene.add(directional);
    for (let n = 0; n < spec.lightCount; n++) {
      const light = new THREE.PointLight(0xffffff, 2, 6);
      light.position.fromArray(fixture.lights, n * 3);
      scene.add(light);
    }
  }

  let instanced = null;
  const meshes = [];
  if (fixture.pose) {
    instanced = new THREE.InstancedMesh(geometry, materialFor(fixture.colors[0]), fixture.pose.count);
    instanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    instanced.instanceMatrix.array = fixture.pose.transforms;
    root.add(instanced);
  } else if (spec.kind === 'instances') {
    if (spec.count > 0) {
      instanced = new THREE.InstancedMesh(geometry, materialFor(fixture.colors[0]), spec.count);
      const transform = new THREE.Object3D();
      for (let i = 0; i < spec.count; i++) {
        transform.position.set(fixture.positions[i * 3], fixture.positions[i * 3 + 1], fixture.positions[i * 3 + 2]);
        transform.scale.setScalar(fixture.sizes[i]);
        transform.updateMatrix();
        instanced.setMatrixAt(i, transform.matrix);
      }
      root.add(instanced);
    }
  } else {
    for (let i = 0; i < spec.count; i++) {
      const mesh = new THREE.Mesh(spec.kind === 'unique' ? geometry.clone() : geometry, materialFor(fixture.colors[i]));
      mesh.position.set(fixture.positions[i * 3], fixture.positions[i * 3 + 1], fixture.positions[i * 3 + 2]);
      mesh.scale.setScalar(fixture.sizes[i]);
      root.add(mesh);
      meshes.push(mesh);
    }
  }

  const device = spec.backend === 'webgpu' ? renderer.backend.device : null;
  if (spec.backend === 'webgpu' && !device) {
    renderer.dispose();
    throw unsupported('WebGPU device unavailable');
  }
  return {
    backend: spec.backend,
    device,
    frame(index) {
      if (fixture.pose) {
        fixture.pose.update(index);
        instanced.instanceMatrix.needsUpdate = true;
      }
      if (spec.kind === 'animated') {
        for (let i = 0; i < meshes.length; i++) {
          meshes[i].position.y = fixture.positions[i * 3 + 1] + 0.1 * Math.sin(index / 30 + i * 0.31);
        }
      }
      camera.position.set(spec.kind === 'camera' ? Math.sin(index / 60) * 3 : 0, 0, 18);
      camera.lookAt(camera.position.x, 0, 0);
      renderer.render(scene, camera);
    },
    dispose() {
      instanced?.dispose();
      geometry.dispose();
      scene.traverse((object) => {
        if (object.geometry && object.geometry !== geometry) object.geometry.dispose();
        if (object.material) object.material.dispose();
      });
      renderer.dispose();
    },
  };
}

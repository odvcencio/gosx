
function unsupported(reason) {
  throw new Error(`unsupported: ${reason}`);
}

function boxGeometry() {
  const faces = [
    [[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1],[0,0,1]],
    [[1,-1,-1],[-1,-1,-1],[-1,1,-1],[1,1,-1],[0,0,-1]],
    [[-1,-1,-1],[-1,-1,1],[-1,1,1],[-1,1,-1],[-1,0,0]],
    [[1,-1,1],[1,-1,-1],[1,1,-1],[1,1,1],[1,0,0]],
    [[-1,1,1],[1,1,1],[1,1,-1],[-1,1,-1],[0,1,0]],
    [[-1,-1,-1],[1,-1,-1],[1,-1,1],[-1,-1,1],[0,-1,0]],
  ];
  const p = [], n = [], uv = [], tangent = [];
  for (const [a,b,c,d,norm] of faces) {
    for (const v of [a,b,c,a,c,d]) { p.push(v[0] * 0.5, v[1] * 0.5, v[2] * 0.5); n.push(...norm); uv.push(0,0); tangent.push(1,0,0,1); }
  }
  return { count: 36, immutable: true, revision: 0, positions: new Float32Array(p), normals: new Float32Array(n), uvs: new Float32Array(uv), tangents: new Float32Array(tangent) };
}



export async function create(canvas, spec, fixture) {
  const root = globalThis;
  const api = root.__gosx_scene3d_api;
  if (!api) unsupported('GoSX Scene3D API is not loaded');
  if (spec.kind === 'shadow' && spec.shadowCount > 0) unsupported('omnidirectional 256px shadow maps are unavailable through the scene API');
  const isGPU = spec.backend === 'webgpu';
  let device = null;
  if (isGPU) {
    if (typeof root.__gosx_scene3d_webgpu_probe_ready !== 'function' || !(await root.__gosx_scene3d_webgpu_probe_ready())) unsupported('WebGPU device probe failed');
    const probe = root.__gosx_scene3d_webgpu_probe();
    device = probe && probe.device;
    if (!device || !(device instanceof root.GPUDevice)) unsupported('WebGPU probe did not return a GPUDevice');
    const backend = api.sceneBackendRegistry.select({ webgpu:true, preferWebGPU:true, webgl:false });
    const target = backend && backend.create(canvas, { background:'#101820', antialias:false, msaa:false }, { tier:'full' });
    if (!target || target.kind !== 'webgpu') unsupported('WebGPU renderer unavailable');
    return makeScene(target, device, spec, fixture, api);
  }
  if (spec.backend !== 'webgl2') unsupported(`unknown backend ${spec.backend}`);
  const gl = canvas.getContext('webgl2', { antialias:false });
  if (!gl) unsupported('WebGL2 context unavailable');
  const backend = api.sceneBackendRegistry.select({ webgl:true, webgl2:true, webgpu:false });
  const target = backend && backend.create(canvas, { background:'#101820', antialias:false, msaa:false }, { tier:'full' });
  if (!target || !['webgl','webgl2'].includes(target.kind)) unsupported('WebGL2 renderer unavailable');
  return makeScene(target, null, spec, fixture, api);
}

async function makeScene(target, device, spec, fixture, api) {
  const { positions, colors, sizes } = fixture;
  const pbr = ['pbr','lights','shadow'].includes(spec.kind);
  const instanced = spec.kind === 'instances';
  const shared = boxGeometry();
  const objects = [];
  const objectsCount = spec.count;
  if (positions.length !== 3 * objectsCount || colors.length !== objectsCount || sizes.length !== objectsCount) throw new Error("Invalid fixture");
  const hex = (v) => `#${(v >>> 0).toString(16).padStart(6,'0').slice(-6)}`;
  const camera = {x:0,y:0,z:18,rotationX:0,rotationY:0,fov:50,near:.1,far:200};
  const viewport = {cssWidth:spec.width,cssHeight:spec.height,width:spec.width,height:spec.height};
  if (BENCH_KIND !== 'base') {
    const { build } = await import('./gosx-scenes.mts');
    return build({ target, device, spec, fixture, api, camera, viewport, hex, boxGeometry: shared });
  }
  let instanceEntry = null;
  if (fixture.pose) {
    instanceEntry = api.normalizeSceneInstancedMeshEntry({
      id: 'bench-agents', kind: 'box', count: fixture.pose.count, transforms: fixture.pose.transforms,
      transformRevision: 1, materialKind: 'standard', color: hex(colors[0]), size: 1, unlit: true, pickable: false,
    }, 0, null);
  } else if (instanced) {
    const transforms = new Float32Array(objectsCount * 16);
    for (let i=0;i<objectsCount;i++) {
      const k=i*16;
      transforms[k]=transforms[k+5]=transforms[k+10]=sizes[i];
      transforms[k+12]=positions[i*3];
      transforms[k+13]=positions[i*3+1];
      transforms[k+14]=positions[i*3+2];
      transforms[k+15]=1;
    }
    instanceEntry = api.normalizeSceneInstancedMeshEntry({ id:'bench-boxes', kind:'box', count:objectsCount, transforms, transformRevision:spec.mutableInstances ? 0 : 1,
      materialKind:'standard', color:hex(colors[0]), size:1, unlit:true, static:true, pickable:false },0,null);
  } else {
    for (let i=0;i<objectsCount;i++) {
      const color = hex(colors[i]);
      const verts = spec.kind === 'unique' ? { ...shared, positions: shared.positions.slice(), normals: shared.normals.slice(), uvs: shared.uvs.slice(), tangents: shared.tangents.slice() } : shared;
      objects.push(api.normalizeSceneObject({ id:`bench-${i}`, kind:'mesh', materialKind:'standard', unlit:!pbr, color, roughness:.55, metalness:.1,
        vertices:verts, x:positions[i*3], y:positions[i*3+1], z:positions[i*3+2], size:1, scaleX:sizes[i], scaleY:sizes[i], scaleZ:sizes[i],
        rotationX:0,rotationY:0,rotationZ:0,spinX:0,spinY:0,spinZ:0,static:spec.kind!=="animated",castShadow:spec.kind==='shadow',receiveShadow:spec.kind==='shadow',pickable:false },i,null));
    }
  }
  const lights = pbr ? [{id:'ambient',kind:'ambient',color:'#ffffff',intensity:.3}, {id:'sun',kind:'directional',directionX:-3,directionY:-5,directionZ:-4,color:'#ffffff',intensity:1.2,castShadow:spec.kind==='shadow'}] : [];
  if (pbr && spec.kind === 'lights') {
    const lp = fixture.lights;
    if (!lp || lp.length < spec.lightCount*3) unsupported('point light positions unavailable');
    for (let i=0;i<spec.lightCount;i++) lights.push({id:`point-${i}`,kind:'point',x:lp[i*3],y:lp[i*3+1],z:lp[i*3+2],color:'#ffffff',range:6,intensity:2,castShadow:false});
  }
  const rebuild = () => {
    const bundle = api.createSceneRenderBundle(spec.width,spec.height,'#101820',camera,objects,[],[],[],lights,{},0,[],instanceEntry ? [instanceEntry] : [],[],[],[],0,false,{retainedGeometry:true});
    bundle.lights = lights;
    // Only these retained fixtures keep object data fixed for the whole trial.
    if (!spec.mutableMeshes && ['unique','cold','pbr','lights'].includes(spec.kind)) bundle.staticMeshRevision = 1;
    return bundle;
  };
  let bundle = rebuild();
  return {
    backend: target.kind === 'webgpu' ? 'webgpu' : 'webgl2', device,
    frame(index) {
      if (fixture.pose) {
        fixture.pose.update(index);
        bundle.instancedMeshes[0].transformRevision++;
      }
      if (spec.kind === 'camera') camera.x = Math.sin(index/60)*3;
      if (spec.kind === 'animated') for (let i=0;i<objectsCount;i++) objects[i].y = positions[i*3+1] + .1*Math.sin(index/30+i*.31);
      if (spec.kind === 'animated' || (spec.kind === 'camera' &&
          (spec.mutableMeshes || !api.sceneTryRetainedCamera?.(bundle, camera)))) bundle = rebuild();
      return target.render(bundle, viewport, {sceneTime:index/60,nowMS:index*1000/60,active:true});
    },
    stats() { return target.getStats?.() ?? target.diagnostics?.() ?? null; },
    dispose() { if (typeof target.dispose === 'function') target.dispose(); }
  };
}

import {
    Application,
    Color,
    Entity,
    createGraphicsDevice,
    StandardMaterial,
    VertexBuffer, VertexFormat, BUFFER_STATIC, BUFFER_DYNAMIC, Mesh, BoxGeometry
} from 'playcanvas';

export async function create(canvas, spec, fixture) {
    if (spec.kind === 'shadow' && spec.shadowCount > 0) {
        throw new Error('unsupported: PlayCanvas omnidirectional shadow maps are not configured');
    }

    const device = await createGraphicsDevice(canvas, {
        deviceTypes: [spec.backend === 'webgpu' ? 'webgpu' : 'webgl2'],
        antialias: false
    });
    const isWebGPU = device.isWebGPU === true;
    const actualBackend = isWebGPU ? 'webgpu' : device.gl instanceof WebGL2RenderingContext ? 'webgl2' : 'none';
    if (actualBackend !== spec.backend) {
        device.destroy();
        throw new Error(`unsupported: requested ${spec.backend}, selected ${actualBackend}`);
    }
    if (spec.backend === 'webgpu' && !device.wgpu) {
        device.destroy();
        throw new Error('unsupported: selected device does not expose a WebGPU GPUDevice');
    }

    const app = new Application(canvas, { graphicsDevice: device });
    app.scene.ambientLight = new Color(0.3, 0.3, 0.3);


    const camera = new Entity('camera');
    camera.addComponent('camera', {
        clearColor: new Color(16 / 255, 24 / 255, 32 / 255),
        fov: 50,
        nearClip: 0.1,
        farClip: 200
    });
    app.root.addChild(camera);
    if (BENCH_KIND !== 'base') {
        const { build } = await import('./playcanvas-scenes.mts');
        return build({ app, camera, device, spec, fixture, backend: actualBackend });
    }

    const lit = ['pbr', 'lights', 'shadow'].includes(spec.kind);
    const material = new StandardMaterial();
    material.useLighting = lit;
    material.diffuseMap = null;
    material.metalness = lit ? 0.1 : 0;
    material.useMetalness = true;
    material.gloss = lit ? 0.45 : 0;
    material.update();

    const objects = [];
    const count = fixture.pose || spec.kind === 'instances' ? 1 : spec.count;
    let instances;
    const palette = new Map();
    for (let i = 0; i < count; i++) {
        const entity = new Entity(`box-${i}`);
        const color = fixture.colors[i];
        const tint = new Color(((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255);
        if (!palette.has(color)) {
            const m = material.clone();
            m.useLighting = lit;
            if (lit) m.diffuse = tint;
            else {
                m.diffuse = new Color(0, 0, 0);
                m.emissive = tint;
                m.useSkybox = false;
            }
            m.update();
            palette.set(color, m);
        }
        const objectMaterial = palette.get(color);
        entity.addComponent('render', { type: 'box', material: objectMaterial });
        const draw = entity.render.meshInstances[0];
        if (spec.kind === 'unique') draw.mesh = Mesh.fromGeometry(device, new BoxGeometry());
        const x = fixture.positions[i * 3];
        const y = fixture.positions[i * 3 + 1];
        const z = fixture.positions[i * 3 + 2];
        const size = fixture.sizes[i];
        if (fixture.pose) {
            instances = new VertexBuffer(device, VertexFormat.getDefaultInstancingFormat(device),
                fixture.pose.count, { usage: BUFFER_DYNAMIC, data: fixture.pose.transforms.buffer });
            draw.setInstancing(instances);
        } else if (spec.kind === 'instances') {
            const matrices = new Float32Array(spec.count * 16);
            for(let n=0;n<spec.count;n++) {
                const k = n * 16;
                matrices[k] = matrices[k+5] = matrices[k+10] = fixture.sizes[n];
                matrices[k+12] = fixture.positions[n*3];
                matrices[k+13] = fixture.positions[n*3+1];
                matrices[k+14] = fixture.positions[n*3+2];
                matrices[k+15] = 1;
            }
            instances = new VertexBuffer(device, VertexFormat.getDefaultInstancingFormat(device),
                spec.count, { usage: BUFFER_STATIC, data: matrices.buffer });
            draw.setInstancing(instances);
        } else {
            entity.setLocalScale(size, size, size);
            entity.setPosition(x, y, z);
        }
        app.root.addChild(entity);
        objects.push({ entity, x, y, z, material: objectMaterial, index: i });
    }

    if (lit) {
        const directional = new Entity('directional');
        directional.addComponent('light', { type: 'directional', color: new Color(1, 1, 1), intensity: 1.2 });
        directional.setEulerAngles(35, 30, 0);
        app.root.addChild(directional);
        for (let i = 0; i < spec.lightCount; i++) {
            const lights = fixture.lights;
            if (!lights || lights.length < (i + 1) * 3) {
                app.destroy();
                throw new Error('unsupported: fixture point-light positions unavailable');
            }
            const point = new Entity(`point-${i}`);
            point.addComponent('light', { type: 'omni', color: new Color(1, 1, 1), range: 6, intensity: 2 });
            point.setPosition(lights[i * 3], lights[i * 3 + 1], lights[i * 3 + 2]);
            app.root.addChild(point);
        }
    }

    // The harness drives time and presentation. Avoid a second RAF loop.
    app.autoRender = false;
    const gpuDevice = isWebGPU ? device.wgpu : null;
    return {
        backend: actualBackend,
        device: gpuDevice,
        frame(index) {
            if (fixture.pose) {
                instances.setData(fixture.pose.update(index).buffer);
            }
            camera.setPosition(spec.kind === 'camera' ? Math.sin(index / 60) * 3 : 0, 0, 18);
            if (spec.kind === 'animated') for (const object of objects) {
                object.entity.setPosition(object.x, object.y + 0.1 * Math.sin(index / 30 + object.index * 0.31), object.z);
            }
            app.update(1 / 60);
            app.render();
        },
        dispose() {
            instances?.destroy();
            app.destroy();
        }
    };
}

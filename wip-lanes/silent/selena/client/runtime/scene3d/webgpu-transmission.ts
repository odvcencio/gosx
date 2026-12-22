// Screen-space volume transmission. The opaque frame is copied into a distinct
// texture before glass draws, so it never samples its own render attachment.
const WGSL_TRANSMISSION_SCREEN_BINDINGS = `@group(0) @binding(15) var transmissionScene: texture_2d<f32>;
@group(0) @binding(16) var transmissionSampler: sampler;
@group(0) @binding(17) var<uniform> transmissionCapture: vec4f;
`;
const WGSL_TRANSMISSION = `
${WGSL_TRANSMISSION_SCREEN_BINDINGS}fn transmissionEnvironment(ray: vec3f, roughness: f32) -> vec3f {
    let d = rotateEnvY(ray, env.envRotation);
    if (env.hasIBL != 0u) {
        return textureSampleLevel(iblRadiance, iblSampler, d, 0, roughness * f32(max(env.radianceMipLevels, 1u) - 1u)).rgb * env.envIntensity;
    }
    if (env.hasEnvMap != 0u) {
        return textureSampleLevel(envMapTex, envMapSampler, envEquirectUV(d), roughness * env.envMapMaxLod).rgb * env.envIntensity;
    }
    let hemi = clamp(ray.y * 0.5 + 0.5, 0.0, 1.0);
    return env.ambientColor * env.ambientIntensity + env.skyColor * env.skyIntensity * hemi + env.groundColor * env.groundIntensity * (1.0 - hemi);
}
fn volumeThickness(uv: vec2f) -> f32 {
    var thickness = material.volume.x;
    if (material.hasThicknessMap == 2u) { thickness *= gosxLobeMap(8, uv).g; }
    else if (material.hasThicknessMap != 0u) { thickness *= clamp(textureSample(thicknessTex, thicknessSamp, uv).g, 0.0, 1.0); }
    return thickness;
}
fn volumeThicknessScale(m: mat4x4f) -> f32 {
    let sx = length(m[0].xyz);
    let sy = length(m[1].xyz);
    let sz = length(m[2].xyz);
    if (sx + sy + sz < 0.00001) { return 1.0; }
    return max(pow(max(sx * sy * sz, 1e-12), 1.0 / 3.0), 0.0001);
}
fn volumeSampleRefracted(P: vec3f, ray: vec3f, roughness: f32, pathLength: f32) -> vec3f {
    if (dot(ray, ray) < 0.0001) { return vec3f(0.0); }
    let light = transmissionEnvironment(ray, roughness);
    if (transmissionCapture.y > 0.5) {
        let exit = frame.projMatrix * frame.viewMatrix * vec4f(P + ray * pathLength, 1.0);
        if (exit.w > 0.0 && exit.z >= 0.0) {
            let uv = exit.xy / exit.w * vec2f(0.5, -0.5) + vec2f(0.5);
            let edge = min(min(uv.x, uv.y), min(1.0 - uv.x, 1.0 - uv.y));
            let scene = textureSampleLevel(transmissionScene, transmissionSampler, clamp(uv, vec2f(0.0), vec2f(1.0)), roughness * transmissionCapture.x).rgb;
            return mix(light, scene, smoothstep(0.0, 0.025, edge));
        }
    }
    return light;
}
fn volumeTransmission(P: vec3f, N: vec3f, V: vec3f, roughness: f32, pathLength: f32) -> vec3f {
    let ior = material.volume.y;
    if (ior == 0.0) { return vec3f(0.0); }
    let ray = refract(-V, N, 1.0 / ior);
    var light = volumeSampleRefracted(P, ray, roughness, pathLength);
    let disp = max(material.dispersion, 0.0);
    if (disp > 0.0001) {
        let halfSpread = (ior - 1.0) * 0.025 * disp;
        let rayR = refract(-V, N, 1.0 / max(1.0, ior - halfSpread));
        let rayB = refract(-V, N, 1.0 / (ior + halfSpread));
        light.r = volumeSampleRefracted(P, rayR, roughness, pathLength).r;
        light.b = volumeSampleRefracted(P, rayB, roughness, pathLength).b;
    }
    if (pathLength > 0.0 && material.volume.z > 0.0) {
        light *= pow(material.attenuationColor, vec3f(pathLength * material.volume.z));
    }
    return light;
}
`;
const WGSL_TRANSMISSION_NO_SCREEN_FALLBACK = "fn volumeSampleRefracted(P: vec3f, ray: vec3f, roughness: f32, pathLength: f32) -> vec3f {\nif (dot(ray, ray) < 0.0001) { return vec3f(0.0); }\nreturn transmissionEnvironment(ray, roughness);\n}";
function wgpuPBRWithoutScreenTransmission(src: string): string {
    return src.replace(WGSL_TRANSMISSION_SCREEN_BINDINGS, "").replace(/fn volumeSampleRefracted\([\s\S]*?(?=\nfn volumeTransmission\()/, WGSL_TRANSMISSION_NO_SCREEN_FALLBACK);
}
function wgpuCreateTransmissionResources(device: any) {
    var sampler = device.createSampler({ minFilter: "linear", magFilter: "linear", mipmapFilter: "linear" });
    var uniform = device.createBuffer({ label: "gosx-transmission-capture", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    var texture: any = null, view: any = null, views: any[] = [], bindings: any[] = [], copyBinding: any = null, sourceView: any = null, uData = new Float32Array(4), fbWritten = false;
    var width = 0, height = 0, levels = 0, format = "", pipeline: any = null;
    var module = device.createShaderModule({ label: "gosx-transmission-copy", code: WGSL_POST_VERTEX + "\n" + WGSL_POST_BLIT_FRAGMENT });
    var layout = wgpuBGL(device, "", [[{ texture: {} }], [_s]]);
    function bind(input: any) {
        return device.createBindGroup({ layout: layout, entries: [{ binding: 0, resource: input }, { binding: 1, resource: sampler }] });
    }
    function release() {
        if (texture) texture.destroy();
        texture = null; view = null; views = []; bindings = []; copyBinding = null; sourceView = null;
    }
    return {
        sampler: sampler, uniform: uniform,
        /** @param {*} w @param {*} h @param {*} fmt @param {*} settings */
        prepare: function(w: any, h: any, fmt: any, settings: any) {
            var count = Math.min(settings.levels, 1 + Math.floor(Math.log2(Math.max(w, h))));
            if (!settings.screen) { release(); return null; }
            if (!texture || w !== width || h !== height || fmt !== format || count !== levels) {
                release(); width = w; height = h; levels = count;
                if (!pipeline || fmt !== format) {
                    pipeline = wgpuCreateValidatedPipeline(device, "render", { label: "gosx-transmission-mips", layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                        vertex: { module: module, entryPoint: "vertexMain" }, fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: fmt }] }, primitive: { topology: "triangle-strip" } });
                }
                format = fmt;
                texture = device.createTexture({ label: "gosx-transmission-opaque", size: [w, h], format: fmt, mipLevelCount: levels,
                    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
                view = texture.createView();
                for (var i = 0; i < levels; i++) {
                    views.push(texture.createView({ baseMipLevel: i, mipLevelCount: 1 }));
                    if (i > 0) bindings.push(bind(views[i - 1]));
                }
            }
            uData[0] = levels - 1; uData[1] = 1; uData[2] = 0; uData[3] = 0; fbWritten = false; device.queue.writeBuffer(uniform, 0, uData); return view;
        },
        capture: function(encoder: any, input: any) {
            if (!texture || !input) return;
            if (sourceView !== input) { sourceView = input; copyBinding = bind(input); }
            for (var i = 0; i < levels; i++) {
                var pass = encoder.beginRenderPass({ label: "gosx-transmission-mip-" + i,
                    colorAttachments: [{ view: views[i], loadOp: "clear", storeOp: "store" }] });
                pass.setPipeline(wgpuRequirePipeline(pipeline)); pass.setBindGroup(0, i === 0 ? copyBinding : bindings[i - 1]); pass.draw(4); pass.end();
            }
        },
        fallback: function() { if (fbWritten) return; uData.fill(0); fbWritten = true; device.queue.writeBuffer(uniform, 0, uData); },
        dispose: function() { release(); uniform.destroy(); },
    };
}

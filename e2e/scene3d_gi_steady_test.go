//go:build e2e

package e2e

import (
	"fmt"
	"testing"

	"m31labs.dev/gosx/scene"
)

// bouncedLight runs the global illumination of a floor, a wall and a small
// bright panel on the real GPU and reads what the light probes hold after every
// frame. For a while nothing in view changes, then a sun comes up. With
// elsewhere, a faint lamp far outside moves in every frame, so the scene never
// counts as still.
//
// flash is the largest change from one still frame to the next, in multiples of
// the usual light in that direction of that probe, and lit how many directions
// it looked at. followed is the share of the sun's light that half of the probe
// directions have after three frames, and sunlit how many of them get any.
// broken counts the directions whose light is not a finite number at the end.
const bouncedLight = `(async (elsewhere, sun, still = 64) => {
	const device = await (await navigator.gpu.requestAdapter()).requestDevice();
	const quad = (materialIndex, a, b, c, d) => [{ v0: a, v1: b, v2: c, materialIndex }, { v0: a, v1: c, v2: d, materialIndex }];
	const scene = {
		materials: [{ color: [0.8, 0.8, 0.8], roughness: 1 }, { color: [1, 1, 1], roughness: 1, emissive: 12 }],
		triangles: [
			...quad(0, [-9, -2.5, 9], [9, -2.5, 9], [9, -2.5, -4], [-9, -2.5, -4]),
			...quad(0, [-9, -2.5, -4], [9, -2.5, -4], [9, 4, -4], [-9, 4, -4]),
			...quad(1, [0.8, 0.8, -3.9], [1.2, 0.8, -3.9], [1.2, 1.2, -3.9], [0.8, 1.2, -3.9]),
		],
		environment: { ambientColor: "#ffffff", ambientIntensity: 0.02 },
	};
	const module = device.createShaderModule({ code: ` + "`" + `
		@group(0) @binding(0) var atlas: texture_2d<f32>;
		@group(0) @binding(1) var<storage, read_write> light: array<f32>;
		@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
			let size = textureDimensions(atlas);
			if (any(id.xy >= size)) { return; }
			light[id.x + id.y * size.x] = dot(textureLoad(atlas, id.xy, 0).rgb, vec3f(0.2126, 0.7152, 0.0722));
		}` + "`" + ` });
	const pipeline = device.createComputePipeline({ layout: "auto", compute: { module } });
	const frames = still + 32, width = 320, height = 80, size = width * height * 4, held = [];
	const light = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
	for (let i = 0; i < frames; i++) {
		const lights = [{ kind: "point", position: [0, -500, elsewhere ? i : 0], range: 1, intensity: 0.01 }];
		if (i >= still) lights.push({ kind: "directional", direction: [0.2, -1, -0.4], intensity: sun });
		const encoder = device.createCommandEncoder();
		const drawn = window.__gosx_scene3d_gi_wgpu_api.renderGIFrame({ device, encoder, width: 16, height: 16, config: { enabled: true, mode: "ddgi" }, bundle: scene, lights });
		if (!drawn.rendered) throw new Error("global illumination did not run: " + drawn.reason);
		const pass = encoder.beginComputePass();
		pass.setPipeline(pipeline);
		pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
			{ binding: 0, resource: drawn.irradianceAtlasView }, { binding: 1, resource: { buffer: light } }] }));
		pass.dispatchWorkgroups(width / 8, height / 8);
		pass.end();
		const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
		encoder.copyBufferToBuffer(light, 0, read, 0, size);
		device.queue.submit([encoder.finish()]);
		await read.mapAsync(GPUMapMode.READ);
		held.push(new Float32Array(read.getMappedRange().slice(0)));
		read.destroy();
	}
	device.destroy();
	const mean = (texel, from, to) => { let sum = 0; for (let i = from; i < to; i++) sum += held[i][texel]; return sum / (to - from); };
	let flash = 0, lit = 0;
	const followed = [];
	for (let texel = 0; texel < width * height; texel++) {
		const usual = mean(texel, 16, still), after = mean(texel, frames - 8, frames);
		if (usual > 0.01) {
			lit++;
			for (let i = 17; i < still; i++) flash = Math.max(flash, Math.abs(held[i][texel] - held[i - 1][texel]) / (usual + 0.02));
		}
		if (after - usual > 0.1) followed.push((held[still + 2][texel] - usual) / (after - usual));
	}
	return { broken: held[frames - 1].filter((light) => !Number.isFinite(light)).length, flash, lit, followed: followed.sort((a, b) => a - b)[followed.length >> 1], sunlit: followed.length };
})`

// A probe sees a small bright panel with one ray in some frames and with none
// in the others. That must not flash, and a light that comes on must still show
// at once.
func TestWebGPUBouncedLightIsSteady(t *testing.T) {
	studio := openSettingStudio(t, "webgpu")
	studio.mount(t, streamScene(func(e *scene.Environment) { e.GI = &scene.GIConfig{Enabled: true} }))
	if !studio.browser.pollFor(`!!(window.__gosx_scene3d_gi_wgpu_api && window.__gosx_scene3d_bvh_wgpu_api)`, studio.patience) {
		t.Fatal("the global illumination chunk did not load")
	}
	for _, elsewhere := range []bool{false, true} {
		var got struct {
			Flash, Followed float64
			Lit, Sunlit     int
			Broken          int
		}
		studio.browser.eval(t, fmt.Sprintf("%s(%t, 2)", bouncedLight, elsewhere), &got)
		t.Logf("something moves elsewhere %t: %+v", elsewhere, got)
		if got.Lit < 1000 || got.Sunlit < 1000 {
			t.Fatalf("too little light to measure: %+v", got)
		}
		if got.Flash > 3 {
			t.Errorf("something moves elsewhere %t: with the light unchanged, a probe jumps by %.1f times its usual light in one frame, want at most 3", elsewhere, got.Flash)
		}
		if got.Followed < 0.6 {
			t.Errorf("something moves elsewhere %t: three frames after the sun comes up, half of the probes have less than %.2f of its light, want 0.6", elsewhere, got.Followed)
		}
	}
	// The probes are half floats, which end at 65504. An infinite one would keep
	// its light after the lamp is off.
	var bright struct{ Broken, Sunlit int }
	studio.browser.eval(t, fmt.Sprintf("%s(false, 1e7, 20)", bouncedLight), &bright)
	if bright.Broken > 0 || bright.Sunlit < 1000 {
		t.Errorf("under a very bright sun: %+v, want no broken direction and at least 1000 in its light", bright)
	}
}

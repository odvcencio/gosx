//go:build e2e

package e2e

import (
	"fmt"
	"testing"

	"m31labs.dev/gosx/scene"
)

// fogHistory draws height fog with the renderer's own shaders and a camera
// whose near and far planes are not the fog's. After three frames the light
// grows by 30%, while the camera stands still or moves. For a grid of pixels it
// returns the smallest share of the old light that the next frame still shows:
// 0 where a pixel found no history in the last frame.
const fogHistory = `(async (moves) => {
	const device = await (await navigator.gpu.requestAdapter()).requestDevice();
	const width = 32, height = 18, near = 0.1, far = 1000, f = 1 / Math.tan(Math.PI / 6), aspect = width / height;
	const a = far / (near - far), b = near * far / (near - far);
	const camera = (x, y, z) => ({
		cameraPos: [x, y, z],
		viewProj: [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, a, -1, -x * f / aspect, -y * f, b - z * a, z],
		invViewProj: [aspect / f, 0, 0, 0, 0, 1 / f, 0, 0, x / b, y / b, z / b, 1 / b, x * a / b, y * a / b, z * a / b - 1, a / b],
	});
	const make = (format, usage) => device.createTexture({ size: [width, height], format, usage: usage | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
	const input = make("rgba8unorm", 0), depth = make("depth24plus", 0), output = make("rgba8unorm", GPUTextureUsage.COPY_SRC);
	const clear = device.createCommandEncoder();
	clear.beginRenderPass({ colorAttachments: [{ view: input.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }],
		depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1 } }).end();
	device.queue.submit([clear.finish()]);
	const here = camera(0, 2, 0), next = moves ? camera(0.4, 2.1, -0.6) : here;
	const picture = async (temporalBlend, frames) => {
		const fog = window.__gosx_scene3d_volumetrics_wgpu_api.createVolumetrics(device, { config: { gridWidth: width, gridHeight: height, gridDepth: 64, near: 0.1, far: 40,
			jitter: false, temporalBlend, baseDensity: 0.1, heightFalloff: 0.2, sunIntensity: 0, ambientColor: [1, 1, 1], albedo: [1, 1, 1] } });
		let last = frames[0].at;
		for (const { at, light } of frames) {
			const encoder = device.createCommandEncoder();
			fog.update(encoder, { config: { ambientIntensity: light }, cameraPos: at.cameraPos, invViewProj: at.invViewProj, prevViewProj: last.viewProj });
			fog.composite(encoder, input.createView(), depth.createView(), output.createView(), { outputFormat: "rgba8unorm" });
			device.queue.submit([encoder.finish()]);
			last = at;
		}
		const buffer = device.createBuffer({ size: 256 * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
		const encoder = device.createCommandEncoder();
		encoder.copyTextureToBuffer({ texture: output }, { buffer, bytesPerRow: 256 }, [width, height]);
		device.queue.submit([encoder.finish()]);
		await buffer.mapAsync(GPUMapMode.READ);
		const bytes = new Uint8Array(buffer.getMappedRange().slice(0));
		fog.dispose();
		return [...Array(width * height).keys()].map((i) => bytes[Math.floor(i / width) * 256 + i % width * 4]);
	};
	const dim = 6, bright = dim * 1.3;
	const before = await picture(0, [{ at: next, light: dim }]), after = await picture(0, [{ at: next, light: bright }]);
	const held = await picture(0.9, [{ at: here, light: dim }, { at: here, light: dim }, { at: here, light: dim }, { at: next, light: bright }]);
	device.destroy();
	const shares = held.map((value, i) => (after[i] - value) / (after[i] - before[i]));
	return { smallest: Math.min(...shares), median: shares.sort((x, y) => x - y)[shares.length >> 1], dimmest: Math.min(...before), brightest: Math.max(...after) };
})`

func TestWebGPUFogFindsItsHistory(t *testing.T) {
	studio := openSettingStudio(t, "webgpu")
	studio.mount(t, streamScene(func(e *scene.Environment) { e.VolumetricFog = &scene.VolumetricFogConfig{Enabled: true} }))
	if !studio.browser.pollFor(`!!window.__gosx_scene3d_volumetrics_wgpu_api`, studio.patience) {
		t.Fatal("the fog chunk did not load")
	}
	for _, moves := range []bool{false, true} {
		var kept struct{ Smallest, Median, Dimmest, Brightest float64 }
		studio.browser.eval(t, fmt.Sprintf("%s(%t)", fogHistory, moves), &kept)
		t.Logf("camera moves %t: %+v", moves, kept)
		if kept.Dimmest < 20 || kept.Brightest > 250 {
			t.Fatalf("the fog is too dark or too bright to measure: %+v", kept)
		}
		if kept.Smallest < 0.3 {
			t.Errorf("camera moves %t: a pixel keeps only %.2f of the last frame's light, want at least 0.3", moves, kept.Smallest)
		}
	}
}

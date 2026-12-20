//go:build e2e

package e2e

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"m31labs.dev/gosx/runtimetest"
)

func TestInstancedCullKernelOnGPU(t *testing.T) {
	if !gpuRunnerAvailable() {
		t.Skip("needs a GPU runner: gpu-chrome.sh run or mac-gpu-run")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/compute.js" {
			http.ServeFile(w, r, runtimetest.File(t, "bootstrap-feature-scene3d-compute.js"))
			return
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<script>window.__gosx_scene3d_api = {};</script><script src="/compute.js"></script>`)
	}))
	defer server.Close()
	url := server.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, url)
	}
	page := newBrowserPage(t, e2eChromePath(t), map[string]any{"enable-unsafe-webgpu": true}, 520, 360, "", 90*time.Second)
	page.navigate(t, url)
	var result struct {
		Adapter, Error string
		Counts         []int
		Picks          [][]int
	}
	page.eval(t, `(async () => {
  const result = { adapter: "", counts: [], picks: [], error: "" };
  let device;
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("no WebGPU adapter");
    const info = adapter.info || await adapter.requestAdapterInfo();
    result.adapter = [info.vendor, info.architecture, info.device, info.description].join(" / ");
    device = await adapter.requestDevice();
    device.pushErrorScope("validation");
    const code = window.__gosx_scene3d_api.SCENE_INSTANCED_CULL_BUILTIN_WGSL;
    const module = device.createShaderModule({ code });
    const capacity = 32, recordBytes = 80;
    const buffer = (size, usage) => device.createBuffer({ size, usage });
    const uniform = buffer(112, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const args = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
    const readback = buffer(16 + capacity * recordBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const records = new ArrayBuffer(capacity * recordBytes), f = new Float32Array(records), u = new Uint32Array(records);
    const transforms = [[1, 0], [1, 20], [1, -20], [10, 20], [1, 12], [0, 10.5], [0, 11.5]];
    transforms.forEach(([scale, x], i) => {
      const p = i * 20;
      f[p] = f[p + 5] = f[p + 10] = scale; f[p + 12] = x; f[p + 15] = 1;
      u[p + 16] = i + 1; u[p + 17] = 42;
    });
    f[80] = 1.5; f[81] = .5; f[84] = -1.5; f[85] = .5;
    const uniforms = new ArrayBuffer(112), uf = new Float32Array(uniforms), uu = new Uint32Array(uniforms);
    uf.set([1,0,0,10, -1,0,0,10, 0,1,0,10, 0,-1,0,10, 0,0,1,10, 0,0,-1,10]);
    uu[24] = 36; uf[25] = 1;
    for (const compact of [false, true]) {
      const entryPoint = compact ? "cullMatrices" : "main";
      const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint } });
      const matrices = new Float32Array(capacity * 16);
      transforms.forEach((_, i) => matrices.set(f.subarray(i * 20, i * 20 + 16), i * 16));
      const src = compact ? matrices : records;
      const stride = compact ? 64 : recordBytes;
      const output = buffer(capacity * stride, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const bindings = compact ? [0, 4, 5, 3] : [0, 1, 2, 3];
      const input = buffer(src.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(input, 0, src);
      const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries:
        [uniform, input, output, args].map((buffer, i) => ({ binding: bindings[i], resource: { buffer } })) });
      // Spare zero-filled capacity and the rounded dispatch must not survive.
      // Each dispatch resets the atomic count, including the zero-live case.
      for (const live of [7, 1, 0]) {
        uu[26] = live;
        device.queue.writeBuffer(uniform, 0, uniforms);
        device.queue.writeBuffer(args, 0, new Uint32Array([36, 0, 7, 9]));
        const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
        pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(1); pass.end();
        encoder.copyBufferToBuffer(args, 0, readback, 0, 16);
        encoder.copyBufferToBuffer(output, 0, readback, 16, capacity * stride);
        device.queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const words = new Uint32Array(readback.getMappedRange()), count = words[1], picks = [];
        if (words[0] !== 36 || words[2] !== 7 || words[3] !== 9) throw new Error("indirect arguments were corrupted");
        if (count > capacity) throw new Error("survivors exceeded capacity");
        for (let i = 0; i < count; i++) {
          const off = 4 + i * stride / 4;
          const source = transforms.findIndex((_, j) => u.subarray(j * 20, j * 20 + 16).every((word, k) => words[off + k] === word));
          if (source < 0) throw new Error("surviving model was corrupted");
          if (!compact && ![source+1,42,0,0].every((word, k) => words[off + 16 + k] === word)) throw new Error("pick metadata was corrupted");
          picks.push(source + 1);
        }
        result.counts.push(count); result.picks.push(picks.sort((a, b) => a - b));
        readback.unmap();
      }
    }
    const validation = await device.popErrorScope();
    if (validation) throw new Error(validation.message);
  } catch (error) { result.error = String(error); }
  finally { if (device) device.destroy(); }
  return result;
})()`, &result)
	t.Logf("adapter=%s visible=%v source IDs=%v", result.Adapter, result.Counts, result.Picks)
	if result.Error != "" {
		t.Fatal(result.Error)
	}
	if !reflect.DeepEqual(result.Counts, []int{4, 1, 0, 4, 1, 0}) || !reflect.DeepEqual(result.Picks, [][]int{{1, 4, 5, 6}, {1}, {}, {1, 4, 5, 6}, {1}, {}}) {
		t.Fatalf("wrong compacted survivors: %+v", result)
	}
}

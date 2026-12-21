//go:build !js

package scene

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	cdpruntime "github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/internal/scene3drenderersource"
)

func TestSkinnedFrustumGPU(t *testing.T) {
	if os.Getenv("GOSX_SKIN_FRUSTUM_GPU") != "1" {
		t.Skip("set GOSX_SKIN_FRUSTUM_GPU=1 to run the opt-in GPU correctness test")
	}
	endpoint := os.Getenv("GPU_CHROME_ENDPOINT")
	if endpoint == "" {
		t.Fatal("GOSX_SKIN_FRUSTUM_GPU=1 requires GPU_CHROME_ENDPOINT for an isolated, prestarted Chrome")
	}
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("the GPU browser test requires a desktop Go test runner")
	}

	shader, err := readSkinFrustumWGSL(t)
	if err != nil {
		t.Fatal(err)
	}

	cases := skinnedFrustumGPUCases()
	casesJSON, err := json.Marshal(cases)
	if err != nil {
		t.Fatal(err)
	}
	shaderJSON, err := json.Marshal(shader)
	if err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	blank := filepath.Join(dir, "blank.html")
	if err := os.WriteFile(blank, []byte("<!doctype html><meta charset=utf-8><title>WebGPU probe</title>"), 0600); err != nil {
		t.Fatal(err)
	}
	absoluteBlank, err := filepath.Abs(blank)
	if err != nil {
		t.Fatal(err)
	}
	pageURL := (&url.URL{Scheme: "file", Path: filepath.ToSlash(absoluteBlank)}).String()

	browserContext, cancelBrowser := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancelBrowser()
	allocatorContext, cancelAllocator := chromedp.NewRemoteAllocator(browserContext, endpoint)
	defer cancelAllocator()
	ctx, cancelTab := chromedp.NewContext(allocatorContext)
	defer cancelTab()
	if err := chromedp.Run(ctx, chromedp.Navigate(pageURL)); err != nil {
		t.Fatalf("navigate isolated Chrome to temporary secure-context page: %v", err)
	}

	script := skinnedFrustumGPUProbe(string(shaderJSON), string(casesJSON))
	var raw string
	if err := chromedp.Run(ctx, chromedp.Evaluate(script, &raw, func(p *cdpruntime.EvaluateParams) *cdpruntime.EvaluateParams {
		return p.WithAwaitPromise(true)
	})); err != nil {
		t.Fatalf("execute WebGPU skin-frustum probe: %v", err)
	}
	var result struct {
		Error    string `json:"error"`
		Fallback *bool  `json:"fallback"`
		Results  []struct {
			Name          string   `json:"name"`
			Args          []uint32 `json:"args"`
			PositionBytes int      `json:"positionBytes"`
		} `json:"results"`
	}
	if err := json.Unmarshal([]byte(raw), &result); err != nil {
		t.Fatalf("decode WebGPU probe result %q: %v", raw, err)
	}
	if result.Error != "" {
		t.Fatalf("WebGPU skin-frustum probe failed: %s", result.Error)
	}
	if result.Fallback == nil || *result.Fallback {
		t.Fatalf("WebGPU probe did not use a non-fallback hardware adapter: fallback=%v", result.Fallback)
	}
	if len(result.Results) != len(cases) {
		t.Fatalf("WebGPU probe returned %d cases, want %d", len(result.Results), len(cases))
	}
	for i, got := range result.Results {
		want := cases[i]
		if got.Name != want.Name {
			t.Fatalf("case %d is %q, want %q", i, got.Name, want.Name)
		}
		if len(got.Args) != 5 {
			t.Fatalf("%s returned indirect args %v, want five words", got.Name, got.Args)
		}
		if got.PositionBytes != want.positionBytes() {
			t.Errorf("%s bound %d position bytes, want actual range %d", got.Name, got.PositionBytes, want.positionBytes())
		}
		wantInstanceCount := uint32(0)
		if want.visible {
			wantInstanceCount = 1
		}
		if got.Args[1] != wantInstanceCount {
			t.Errorf("%s instanceCount=%d, want %d (args=%v)", got.Name, got.Args[1], wantInstanceCount, got.Args)
		}
		if got.Args[0] != 3 || got.Args[2] != 0 || got.Args[3] != 0 || got.Args[4] != 0 {
			t.Errorf("%s changed indirect words other than instanceCount: %v", got.Name, got.Args)
		}
	}
	t.Logf("skin-frustum GPU probe: hardware adapter, %d cases, WG64/one workgroup per mesh", len(result.Results))
}

type skinnedFrustumGPUCase struct {
	Name      string       `json:"name"`
	Positions [][3]float32 `json:"positions"`
	visible   bool
}

func (c skinnedFrustumGPUCase) positionBytes() int { return len(c.Positions) * 3 * 4 }

func skinnedFrustumGPUCases() []skinnedFrustumGPUCase {
	outsideThenVisible := make([][3]float32, 129)
	for i := 0; i < 128; i++ {
		outsideThenVisible[i] = [3]float32{2, 0, .5}
	}
	outsideThenVisible[128] = [3]float32{0, 0, .5}

	allOutside := func(name string, point [3]float32) skinnedFrustumGPUCase {
		points := make([][3]float32, 65)
		for i := range points {
			points[i] = point
		}
		return skinnedFrustumGPUCase{Name: name, Positions: points}
	}

	return []skinnedFrustumGPUCase{
		{Name: "fully-visible", Positions: [][3]float32{{0, 0, .5}}, visible: true},
		{Name: "straddles-opposite-x-planes-without-inside-vertex", Positions: [][3]float32{{-1.2, 0, .5}, {1.2, 0, .5}}, visible: true},
		{Name: "near-edge-margin", Positions: [][3]float32{{1.01, 0, .5}}, visible: true},
		{Name: "last-visible-vertex-after-128-outside", Positions: outsideThenVisible, visible: true},
		allOutside("culled-left-plane-65", [3]float32{-2, 0, .5}),
		allOutside("culled-right-plane-65", [3]float32{2, 0, .5}),
		allOutside("culled-bottom-plane-65", [3]float32{0, -2, .5}),
		allOutside("culled-top-plane-65", [3]float32{0, 2, .5}),
		allOutside("culled-near-plane-65", [3]float32{0, 0, -.5}),
		allOutside("culled-far-plane-65", [3]float32{0, 0, 1.5}),
	}
}

func TestReadSkinFrustumWGSLDefaultSource(t *testing.T) {
	t.Setenv("GOSX_SKIN_FRUSTUM_SOURCE", "")
	shader, err := readSkinFrustumWGSL(t)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(shader, "fn skinFrustum") {
		t.Fatal("default WebGPU renderer source did not yield the skin-frustum shader")
	}
}

func readSkinFrustumWGSL(t testing.TB) (string, error) {
	t.Helper()
	path := os.Getenv("GOSX_SKIN_FRUSTUM_SOURCE")
	var contents string
	if path == "" {
		contents = scene3drenderersource.ReadBackend(t, "webgpu")
		path = "webgpu backend source"
	} else {
		data, err := os.ReadFile(path)
		if err != nil {
			return "", fmt.Errorf("read skin-frustum shader source %q: %w", path, err)
		}
		contents = string(data)
	}
	const marker = "var SCENE_SKIN_FRUSTUM_WGSL = ["
	const terminator = `].join("\n");`
	lines := strings.Split(contents, "\n")
	inArray, closed := false, false
	var shader strings.Builder
	for _, sourceLine := range lines {
		line := strings.TrimSpace(sourceLine)
		if !inArray {
			if line == marker {
				inArray = true
			}
			continue
		}
		if line == terminator {
			closed = true
			break
		}
		line = strings.TrimSuffix(line, ",")
		var fragment string
		if err := json.Unmarshal([]byte(line), &fragment); err != nil {
			return "", fmt.Errorf("decode SCENE_SKIN_FRUSTUM_WGSL line %q: %w", line, err)
		}
		shader.WriteString(fragment)
		shader.WriteByte('\n')
	}
	if !inArray || !closed || shader.Len() == 0 {
		return "", fmt.Errorf("SCENE_SKIN_FRUSTUM_WGSL was missing, incomplete, or empty in %q", path)
	}
	return strings.TrimSuffix(shader.String(), "\n"), nil
}

func skinnedFrustumGPUProbe(shaderJSON, casesJSON string) string {
	return fmt.Sprintf(`(async () => {
  try {
    if (!navigator.gpu) throw new Error("WebGPU is unavailable");
    const adapter = await navigator.gpu.requestAdapter({forceFallbackAdapter: false});
    if (!adapter) throw new Error("no WebGPU adapter");
    const fallback = adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter;
    if (fallback !== false) throw new Error("adapter is fallback or fallback status is unknown");
    const device = await adapter.requestDevice();
    const module = device.createShaderModule({code: %s});
    const pipeline = await device.createComputePipelineAsync({layout: "auto", compute: {module, entryPoint: "skinFrustum"}});
    const cases = %s;
    const results = [];
    for (const testCase of cases) {
      const values = new Float32Array(testCase.positions.flat());
      const rangeBytes = values.byteLength;
      const backingBytes = Math.max(16, Math.ceil(rangeBytes / 16) * 16);
      const frame = new Float32Array(32);
      frame[0] = frame[5] = frame[10] = frame[15] = 1;
      frame[16] = frame[21] = frame[26] = frame[31] = 1;
      const frameBuffer = device.createBuffer({size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
      device.queue.writeBuffer(frameBuffer, 0, frame);
      const positionBuffer = device.createBuffer({size: backingBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
      device.queue.writeBuffer(positionBuffer, 0, new Uint8Array(backingBytes));
      device.queue.writeBuffer(positionBuffer, 0, values);
      const argsBuffer = device.createBuffer({size: 20, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
      device.queue.writeBuffer(argsBuffer, 0, new Uint32Array([3, 7, 0, 0, 0]));
      const bindGroup = device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [
        {binding: 0, resource: {buffer: frameBuffer, offset: 0, size: 128}},
        {binding: 1, resource: {buffer: positionBuffer, offset: 0, size: rangeBytes}},
        {binding: 2, resource: {buffer: argsBuffer, offset: 0, size: 20}}
      ]});
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(1);
      pass.end();
      const readback = device.createBuffer({size: 20, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
      encoder.copyBufferToBuffer(argsBuffer, 0, readback, 0, 20);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const args = Array.from(new Uint32Array(readback.getMappedRange().slice(0)));
      results.push({name: testCase.name, args, positionBytes: rangeBytes});
      readback.unmap();
      frameBuffer.destroy();
      positionBuffer.destroy();
      argsBuffer.destroy();
      readback.destroy();
    }
    device.destroy();
    return JSON.stringify({fallback, results});
  } catch (error) {
    return JSON.stringify({error: String(error), stack: error && error.stack ? String(error.stack) : ""});
  }
})()`, shaderJSON, casesJSON)
}

//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

const elioGridReadback = `
(() => {
  if (typeof GPUDevice === 'undefined') return;
  let device, output;
  const createPipeline = GPUDevice.prototype.createComputePipelineAsync;
  GPUDevice.prototype.createComputePipelineAsync = function(desc) {
    if (location.search === '?reject-cluster-compute' && desc.label?.startsWith('gosx-elio-cluster-grid-')) {
      return Promise.reject(new Error('injected Elio grid pipeline failure'));
    }
    return createPipeline.call(this, desc);
  };
  const create = GPUDevice.prototype.createBuffer;
  GPUDevice.prototype.createBuffer = function(desc) {
    const buffer = create.call(this, desc);
    if (desc.label === 'gosx-elio-cluster-grid') { device = this; output = buffer; }
    return buffer;
  };
  window.sampleElioGrid = async lightCount => {
    const transfer = device.createBuffer({size: output.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(output, 0, transfer, 0, output.size);
      device.queue.submit([encoder.finish()]);
      await transfer.mapAsync(GPUMapMode.READ);
      const grid = new Uint32Array(transfer.getMappedRange());
      const cells = grid[0] * grid[1] * grid[4], stride = grid[7];
      const result = {cells, stride, overflow: 0};
      for (let c = 0; c < cells; c++) {
        const span = grid[8 + c], count = span >>> 20, start = span & 0xfffff;
        if (count > lightCount) throw Error('invalid count at cell ' + c);
        const overflow = count > 2 * stride;
        if (overflow) result.overflow++;
        const first = 8 + cells + (overflow ? 0 : 128 + stride * c);
        if (start !== first * 2 || (overflow && count !== lightCount)) throw Error('invalid span at cell ' + c);
        let previous = -1;
        for (let i = 0; i < count; i++) {
          const id = (grid[first + (i >> 1)] >>> ((i & 1) * 16)) & 65535;
          if (id >= lightCount || id <= previous || (overflow && id !== i)) throw Error('invalid index order at cell ' + c);
          previous = id;
        }
        if (count % 2 && grid[first + (count >> 1)] >>> 16) throw Error('invalid padding at cell ' + c);
      }
      return result;
    } finally { transfer.destroy(); }
  };
})();
`

func TestScene3DClusteredLightPixels(t *testing.T) {
	const width, height = 288, 192
	material := scene.StandardMaterial{Color: "#c8bcb0", Roughness: .47}
	nodes := []scene.Node{
		scene.Mesh{ID: "wall", Position: scene.Vec3(0, 0, -2),
			Geometry: scene.BoxGeometry{Width: 14, Height: 9, Depth: .1}, Material: material, ReceiveShadow: true},
		scene.Mesh{ID: "left", Position: scene.Vec3(-1.1, -.6, 0),
			Geometry: scene.BoxGeometry{Width: 1.2, Height: 1.7, Depth: .9}, Material: material, CastShadow: true, ReceiveShadow: true},
		scene.Mesh{ID: "right", Position: scene.Vec3(1.3, .6, .8),
			Geometry: scene.BoxGeometry{Width: 1.4, Height: .9, Depth: .6}, Material: material, CastShadow: true, ReceiveShadow: true},
		scene.HemisphereLight{SkyColor: "#5579be", GroundColor: "#412437", Intensity: .4},
		scene.DirectionalLight{Color: "#c3d7c8", Intensity: 1.3, Direction: scene.Vec3(.4, -.7, -1), CastShadow: true},
		scene.PointLight{Color: "#83a8fe", Intensity: 1.1, Position: scene.Vec3(.8, .2, 1.9), Range: 0},
		scene.PointLight{Color: "#ffd1a2", Intensity: 2.2, Position: scene.Vec3(0, .7, 4.1), Range: 2.8},
		scene.SpotLight{ID: "near-spot", Color: "#f3365d", Intensity: 18, Position: scene.Vec3(.9, -.2, 4.09),
			Direction: scene.Vec3(-.74, .3, -2), Range: 8.1, Angle: .31, Penumbra: .48, CastShadow: true},
	}
	for i := range 16 {
		x, y := float64(i%4)*1.6-2.4, float64(i/4)*1.2-1.8
		nodes = append(nodes,
			scene.PointLight{ID: fmt.Sprintf("point-%d", i), Color: "#ffc676", Intensity: 2.8,
				Position: scene.Vec3(x, y, -.5), Range: 1.7},
			scene.SpotLight{ID: fmt.Sprintf("spot-%d", i), Color: "#537bf0", Intensity: 4.6,
				Position: scene.Vec3(x, y, 2.5), Direction: scene.Vec3(.1, -.1, -1), Range: 4.8, Angle: .43, Penumbra: .25})
	}
	props := scene.Props{
		Width: width, Height: height, Responsive: scene.Bool(false), MSAASamples: 1, MaxDevicePixelRatio: 1,
		PreferWebGPU: scene.Bool(true), AutoRotate: scene.Bool(false), RenderBeforeModels: scene.Bool(true),
		Camera:      scene.PerspectiveCamera{Position: scene.Vec3(.5, .2, 4), FOV: 53, Near: .1, Far: 36},
		Environment: scene.Environment{ToneMapping: "linear", LightModel: "physical"},
		Graph:       scene.NewGraph(nodes...),
	}
	flags := map[string]any{"enable-unsafe-webgpu": true, "use-webgpu-adapter": "swiftshader", "enable-unsafe-swiftshader": true, "use-gl": "angle", "use-angle": "swiftshader"}
	browser := newBrowserPage(t, e2eChromePath(t), flags, width+40, height+40, displayWedgeWebGPUTarget+elioGridReadback, time.Minute)
	sample := func(clustered, overflow, rejectCompute bool) [][3]int {
		t.Helper()
		props.Environment.ClusteredLighting = clustered
		url := renderUpgradeServer(t, e2eRepoRoot(t), renderUpgradePage(t, "cluster-test", width, height, props))
		builder, route := "elio", "/"
		if rejectCompute {
			builder, route = "cpu", "/?reject-cluster-compute"
		}
		browser.navigate(t, url+route)
		const check = `(() => {
  const mount = document.getElementById('cluster-test');
  const stats = mount.__gosxScene3DHandle?.getFrameStats();
  const mode = mount.dataset.gosxScene3dLightClustering || 'forward';
  const rejectCompute = %t;
  const failures = JSON.parse(mount.dataset.gosxScene3dWebgpuPipelineFailed || '[]');
  const ready = rejectCompute
    ? stats?.failedResources === 1 && failures.length === 1 && failures[0].pass === 'clusterGrid'
    : stats?.failedResources === 0;
  return mount.dataset.gosxScene3dBackend === 'webgpu' && stats?.completeFrames > 0 &&
    ready && (mode === 'clustered') === %t &&
    (!%t || (Number(mount.dataset.gosxScene3dLightCount) === %d &&
      mount.dataset.gosxScene3dLightClusterBuilder === %q &&
      (rejectCompute ? Number(mount.dataset.gosxScene3dLightClusterUploads) > 0 :
        Number(mount.dataset.gosxScene3dLightClusterInputBytes) > 0)));
})()`
		if !browser.pollFor(fmt.Sprintf(check, rejectCompute, clustered, clustered, len(nodes)-3, builder), 12*time.Second) {
			var diagnostic any
			_ = browser.tryEval(`(() => {
  const mount = document.getElementById('cluster-test');
  const d = mount.dataset;
  return {backend:d.gosxScene3dBackend, builder:d.gosxScene3dLightClusterBuilder, mode:d.gosxScene3dLightClustering,
    count:d.gosxScene3dLightCount, failures:d.gosxScene3dWebgpuPipelineFailed, stats:mount.__gosxScene3DHandle?.getFrameStats()};
})()`, &diagnostic)
			t.Fatalf("clustered=%v did not render: %v\nBrowser errors: %v\n%s", clustered, diagnostic, browser.PageErrors(), browser.Console())
		}
		var rgb [][3]int
		if clustered && !rejectCompute {
			var grid struct{ Cells, Stride, Overflow int }
			browser.eval(t, fmt.Sprintf("window.sampleElioGrid(%d)", len(nodes)-3), &grid)
			if grid.Stride != 32 || grid.Cells == 0 || (grid.Overflow > 0) != overflow || grid.Overflow == grid.Cells {
				t.Fatalf("unexpected Elio grid: %+v, want per-cell overflow %v", grid, overflow)
			}
		}
		// As text: Chromium 158 refuses to return this many values as an object.
		var samples string
		browser.eval(t, `window.sampleDisplayWedge(1, '#cluster-test canvas').then(JSON.stringify)`, &samples)
		if err := json.Unmarshal([]byte(samples), &rgb); err != nil {
			t.Fatal(err)
		}
		if len(rgb) != width*height {
			t.Fatalf("sample count = %d", len(rgb))
		}
		return rgb
	}
	compare := func(forward, clustered [][3]int) {
		t.Helper()
		colors := map[[3]int]struct{}{}
		for i, a := range forward {
			b := clustered[i]
			colors[a] = struct{}{}
			for c := range a {
				if delta := a[c] - b[c]; delta < -1 || delta > 1 {
					t.Fatalf("pixel %d: forward %v, clustered %v", i, a, b)
				}
			}
		}
		if len(colors) < 32 {
			t.Fatalf("expected varied lighting, got %d distinct colors", len(colors))
		}
	}
	forward := sample(false, false, false)
	compare(forward, sample(true, false, false))
	compare(forward, sample(true, false, true))

	// Keep 64 lights in every list. The last light overflows only cells it
	// intersects, so the same image exercises the packed and forward loops.
	nodes = append([]scene.Node{}, nodes[:3]...)
	for i := range 64 {
		nodes = append(nodes, scene.DirectionalLight{Color: "#d9ced1", Intensity: .025,
			Direction: scene.Vec3(.4, -.7, -1+float64(i)*.02)})
	}
	nodes = append(nodes, scene.PointLight{Color: "#83a8fe", Intensity: 1.9, Range: 2.8, Position: scene.Vec3(.8, .2, 1.9)})
	props.Graph = scene.NewGraph(nodes...)
	props.OrthographicCamera = &scene.OrthographicCamera{
		Position: scene.Vec3(.5, .2, 4), Left: -4.3, Right: 4.9, Bottom: -3.2, Top: 3.5, Near: .1, Far: 36,
	}
	compare(sample(false, false, false), sample(true, true, false))
}

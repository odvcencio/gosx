//go:build e2e

// Reference-render gate on a real GPU. A candidate render is measured against a
// reference render of the same scene, camera and size (see
// internal/scene3dgate and docs/scene3d-image-quality.md). Run it with:
//
//	/home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run --lock-timeout 3600 -- \
//	  env GOWORK=off go test -tags e2e -timeout 20m -run TestScene3DReferenceGate ./e2e/
package e2e

import (
	"bytes"
	"fmt"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/internal/scene3dgate"
	"m31labs.dev/gosx/scene"
)

// gateCapture is one render of a scene on the WebGPU backend: the first frame,
// a run of consecutive frames for the shimmer score, and the page probe.
type gateCapture struct {
	Frames []image.Image
	Probe  scene3dgate.Probe
}

// captureGateRender renders props on WebGPU, records frame times for about two
// seconds, then screenshots `frames` consecutive canvas frames. It fails the
// test when the page does not reach the WebGPU backend, because a gate run on
// a fallback backend proves nothing about WebGPU.
func captureGateRender(t *testing.T, root, name string, width, height int, props scene.Props, frames int) gateCapture {
	t.Helper()
	url := renderUpgradeServer(t, root, renderUpgradePage(t, "gate-root", width, height, props))
	browser := renderUpgradeBrowser(t, "webgpu", width, height, scene3dgate.ProbeScript)
	browser.navigate(t, url+"/")
	reached := false
	for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(250 * time.Millisecond) {
		var active string
		browser.eval(t, `document.querySelector('[data-gosx-scene3d-mounted]')?.getAttribute('data-gosx-scene3d-backend')||''`, &active)
		if active == "webgpu" {
			reached = true
			break
		}
	}
	if !reached {
		t.Fatalf("%s: the scene never reached the webgpu backend; pageErrors=%v", name, browser.PageErrors())
	}
	time.Sleep(2 * time.Second) // warm: pipelines compiled, first frames drawn
	var ignored any
	browser.eval(t, `window.__gosxGate.reset()`, &ignored)
	time.Sleep(2 * time.Second)
	browser.eval(t, `window.__gosxGate.stop()`, &ignored)

	out := gateCapture{}
	for i := 0; i < frames; i++ {
		var shot []byte
		if err := chromedp.Run(browser.ctx, chromedp.Screenshot("canvas", &shot, chromedp.ByQuery)); err != nil {
			t.Fatal(err)
		}
		img, err := png.Decode(bytes.NewReader(shot))
		if err != nil {
			t.Fatal(err)
		}
		out.Frames = append(out.Frames, img)
		if dir := os.Getenv("GOSX_RENDER_OUT"); dir != "" && i == 0 {
			_ = os.MkdirAll(dir, 0o755)
			_ = os.WriteFile(filepath.Join(dir, "gate-"+name+".png"), shot, 0o644)
		}
	}
	var raw string
	browser.eval(t, scene3dgate.ReadExpr, &raw)
	probe, err := scene3dgate.DecodeProbe(raw)
	if err != nil {
		t.Fatal(err)
	}
	out.Probe = probe
	return out
}

// gateReport scores candidate against reference.
// Frame time comes from the animated capture, because a static scene redraws
// only when something changes. Its errors count too.
func gateReport(t *testing.T, reference, candidate, timed gateCapture) scene3dgate.Report {
	t.Helper()
	metrics, err := scene3dgate.Compare(reference.Frames[0], candidate.Frames[0], scene3dgate.Options{})
	if err != nil {
		t.Fatal(err)
	}
	shimmer, err := scene3dgate.Shimmer(candidate.Frames)
	if err != nil {
		t.Fatal(err)
	}
	report := scene3dgate.Report{Image: metrics, Shimmer: shimmer, ShimmerFrames: len(candidate.Frames)}
	candidate.Probe.Fill(&report)
	report.ValidationErrors += timed.Probe.ErrorCount()
	report.Timing = timed.Probe.Timing()
	return report
}

// gateScene is four lit shapes on a dark ground. dropID removes one mesh to
// make a deliberately broken candidate. A static scene redraws only when
// something changes, so animate turns on the auto-rotate camera for the run
// that measures frame time.
func gateScene(dropID string, animate bool) scene.Props {
	no, yes := false, true
	mat := func(c string) scene.StandardMaterial { return scene.StandardMaterial{Color: c, Roughness: 0.7} }
	var nodes []scene.Node
	for _, m := range []scene.Mesh{
		{ID: "left", Position: scene.Vector3{X: -1.6}, Geometry: scene.BoxGeometry{Width: 1.2, Height: 1.2, Depth: 1.2}, Material: mat("#d9534f")},
		{ID: "mid", Position: scene.Vector3{}, Geometry: scene.BoxGeometry{Width: 1.4, Height: 1.4, Depth: 1.4}, Material: mat("#5bc0de")},
		{ID: "right", Position: scene.Vector3{X: 1.6}, Geometry: scene.BoxGeometry{Width: 1.2, Height: 1.2, Depth: 1.2}, Material: mat("#f0ad4e")},
		{ID: "top", Position: scene.Vector3{Y: 1.3}, Geometry: scene.BoxGeometry{Width: 1, Height: 0.6, Depth: 1}, Material: mat("#5cb85c")},
	} {
		if m.ID != dropID {
			nodes = append(nodes, m)
		}
	}
	nodes = append(nodes, scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.6, Direction: scene.Vector3{X: -0.4, Y: -1, Z: -0.6}})
	return scene.Props{
		Width: 320, Height: 240, Background: "#101010", AutoRotate: &animate, AdaptivePostFX: &no, MSAASamples: 1,
		PreferWebGPU: &yes,
		Camera:       scene.PerspectiveCamera{Position: scene.Vector3{Y: 0.6, Z: 6}, FOV: 55, Near: 0.1, Far: 50},
		Environment:  scene.Environment{ToneMapping: "linear", AmbientColor: "#ffffff", AmbientIntensity: 0.4},
		Graph:        scene.NewGraph(nodes...),
	}
}

// TestScene3DReferenceGate proves the harness on one scene. The reference
// renders the whole scene. The self candidate renders it again and must match
// exactly with no cracks and no errors. The broken candidate drops one mesh
// and must fail the crack gate.
func TestScene3DReferenceGate(t *testing.T) {
	requireRenderGPU(t)
	root := e2eRepoRoot(t)
	const frames = 6
	reference := captureGateRender(t, root, "reference", 320, 240, gateScene("", false), frames)
	self := captureGateRender(t, root, "self", 320, 240, gateScene("", false), frames)
	timed := captureGateRender(t, root, "timed", 320, 240, gateScene("", true), 2)
	broken := captureGateRender(t, root, "broken", 320, 240, gateScene("mid", false), frames)

	th := scene3dgate.Thresholds{
		MinPSNR: 60, MinSSIM: 0.999, MaxCracks: 0, MaxShimmer: 0.5,
		MaxP50MS: 50, MaxP95MS: 100, MaxValidationErrors: 0, RequireDevice: true, MinTimingSamples: 30,
	}

	selfReport := gateReport(t, reference, self, timed)
	selfTable := scene3dgate.Evaluate(selfReport, th)
	t.Logf("timestamp-query on device: %v, runtime gpu timing state %q, event samples %d/%d, attr samples %d, timing source: %s (%d samples)",
		timed.Probe.TimestampQuery, timed.Probe.GPUTimingState, len(timed.Probe.GPUFrameMS), len(timed.Probe.GPUPassFrameMS), len(timed.Probe.GPUAttrMS), selfReport.Timing.Source, len(selfReport.Timing.SamplesMS))
	t.Logf("self candidate gate table:\n%s", selfTable)
	if !selfTable.Pass() {
		t.Errorf("a render of the same scene failed its gates: %v; probe errors %v", selfTable.Failed(), self.Probe.Errors)
	}
	if !math.IsInf(selfReport.Image.PSNR, 1) || selfReport.Image.Cracks != 0 {
		t.Errorf("the same scene is not pixel-identical: psnr %v, cracks %d", selfReport.Image.PSNR, selfReport.Image.Cracks)
	}

	brokenReport := gateReport(t, reference, broken, timed)
	brokenTable := scene3dgate.Evaluate(brokenReport, th)
	t.Logf("broken candidate (mesh %q dropped) gate table:\n%s", "mid", brokenTable)
	if brokenReport.Image.Cracks == 0 {
		t.Fatalf("dropping a mesh left no interior cracks: %+v", brokenReport.Image)
	}
	failed := fmt.Sprint(brokenTable.Failed())
	if brokenTable.Pass() || !contains(brokenTable.Failed(), "interior_cracks") {
		t.Fatalf("the broken candidate must fail the crack gate; failed gates: %s", failed)
	}
}

func contains(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

// TestScene3DGateProbeCountsValidationErrors shows the probe is not blind: an
// invalid buffer and an invalid, unscoped command must each raise the count.
func TestScene3DGateProbeCountsValidationErrors(t *testing.T) {
	requireRenderGPU(t)
	root := e2eRepoRoot(t)
	url := renderUpgradeServer(t, root, []byte(`<!doctype html><meta charset="utf-8"><body>ok</body>`))
	browser := renderUpgradeBrowser(t, "webgpu", 64, 64, scene3dgate.ProbeScript)
	browser.navigate(t, url+"/")
	var clean string
	browser.eval(t, `(async () => {
		const device = await (await navigator.gpu.requestAdapter()).requestDevice();
		window.__dev = device;
		await new Promise(r => setTimeout(r, 200));
		return JSON.stringify(window.__gosxGate.report());
	})()`, &clean)
	before, err := scene3dgate.DecodeProbe(clean)
	if err != nil || before.Devices != 1 || before.ErrorCount() != 0 {
		t.Fatalf("clean device: %+v, %v", before, err)
	}
	var after string
	browser.eval(t, `(async () => {
		const d = window.__dev;
		d.createBuffer({ size: 16, usage: 0xFFFFFF });            // invalid usage: caught by the probe's scope
		const e = d.createCommandEncoder();
		e.copyBufferToBuffer(d.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }), 0,
			d.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST }), 8, 4); // out of range: surfaces at finish
		d.queue.submit([e.finish()]);
		await new Promise(r => setTimeout(r, 500));
		return JSON.stringify(window.__gosxGate.report());
	})()`, &after)
	got, err := scene3dgate.DecodeProbe(after)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("injected errors counted: %d (uncaptured %d, scoped %d): %v", got.ErrorCount(), got.Uncaptured, got.Scoped, got.Errors)
	if got.ErrorCount() < 2 {
		t.Fatalf("probe counted %d errors, want at least 2: %+v", got.ErrorCount(), got)
	}
}

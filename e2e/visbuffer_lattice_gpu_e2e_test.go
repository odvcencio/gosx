//go:build e2e

package e2e

import (
	"encoding/binary"
	"fmt"
	"image"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	_ "embed"

	"m31labs.dev/gosx/assetpipe/meshlet"
	"m31labs.dev/gosx/assetpipe/meshlet/meshlettest"
	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene/imagediff"
)

//go:embed testdata/visbuffer-gate.js
var visbufferGateScript string

// visbufferGateAsset is the generated mesh, its DAG, and the bytes the page fetches.
type visbufferGateAsset struct {
	triangles int
	radius    float64
	packed    []byte // .gvm: PackedAsset.MarshalBinary
	ref       []byte // level-0 reference: nv, ni, 32-byte vertices, uint32 indices
	mesh      []byte // level-0 mesh for the legacy upload: nv, ni, positions, normals, indices
	hash      string
	stats     meshlet.PackStats
}

func buildVisbufferGateAsset(t *testing.T, n int) visbufferGateAsset {
	t.Helper()
	mesh := meshlettest.DisplacedCubeSphere(n)
	dag, err := meshlet.BuildDAG(mesh, meshlet.DAGOptions{GroupSize: 8, MeshletOptions: meshlet.Options{MaxVertices: meshlet.MaxClusterVertices}})
	if err != nil {
		t.Fatal(err)
	}
	packed, err := meshlet.PackDAG(dag)
	if err != nil {
		t.Fatal(err)
	}
	blob, err := packed.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	nv, ni := mesh.VertexCount(), len(mesh.Indices)
	le := binary.LittleEndian
	ref := make([]byte, 8+nv*32+ni*4)
	le.PutUint32(ref[0:], uint32(nv))
	le.PutUint32(ref[4:], uint32(ni))
	legacy := make([]byte, 8+nv*24+ni*4)
	le.PutUint32(legacy[0:], uint32(nv))
	le.PutUint32(legacy[4:], uint32(ni))
	radius := 0.0
	for v := 0; v < nv; v++ {
		for k := 0; k < 3; k++ {
			if mesh.Positions[v*3+k] != dag.Positions[v*3+k] {
				t.Fatalf("level-0 vertex %d differs between the mesh and the DAG; the reference needs matching ids", v)
			}
		}
		x, y, z := mesh.Positions[v*3], mesh.Positions[v*3+1], mesh.Positions[v*3+2]
		radius = math.Max(radius, math.Sqrt(float64(x*x+y*y+z*z)))
		o := 8 + v*32
		le.PutUint32(ref[o:], math.Float32bits(x))
		le.PutUint32(ref[o+4:], math.Float32bits(y))
		le.PutUint32(ref[o+8:], math.Float32bits(z))
		nx, ny, nz := dag.Normals[v*3], dag.Normals[v*3+1], dag.Normals[v*3+2]
		le.PutUint32(ref[o+12:], octSnorm16(nx, ny, nz))
		le.PutUint32(legacy[8+v*12:], math.Float32bits(x))
		le.PutUint32(legacy[8+v*12+4:], math.Float32bits(y))
		le.PutUint32(legacy[8+v*12+8:], math.Float32bits(z))
		le.PutUint32(legacy[8+nv*12+v*12:], math.Float32bits(nx))
		le.PutUint32(legacy[8+nv*12+v*12+4:], math.Float32bits(ny))
		le.PutUint32(legacy[8+nv*12+v*12+8:], math.Float32bits(nz))
	}
	for i, idx := range mesh.Indices {
		le.PutUint32(ref[8+nv*32+i*4:], idx)
		le.PutUint32(legacy[8+nv*24+i*4:], idx)
	}
	return visbufferGateAsset{
		triangles: ni / 3, radius: radius, packed: blob, ref: ref, mesh: legacy,
		hash: fmt.Sprintf("gate-%d", n), stats: packed.Stats(),
	}
}

// octSnorm16 packs a unit vector as two snorm16 octahedral coordinates, x in the low half.
func octSnorm16(x, y, z float32) uint32 {
	l := math.Abs(float64(x)) + math.Abs(float64(y)) + math.Abs(float64(z))
	px, py := float64(x)/l, float64(y)/l
	if z < 0 {
		px, py = (1-math.Abs(py))*signNZ(px), (1-math.Abs(px))*signNZ(py)
	}
	q := func(v float64) uint32 { return uint32(uint16(int16(math.Round(math.Max(-1, math.Min(1, v)) * 32767)))) }
	return q(px) | q(py)<<16
}

func signNZ(v float64) float64 {
	if v < 0 {
		return -1
	}
	return 1
}

type visbufferGateRun struct {
	Adapter string
	Errors  []string
	Info    struct {
		Features []string
		Limits   map[string]float64
	}
}

// visbufferGatePage serves the chunk, the harness and the asset, and opens the page.
func visbufferGatePage(t *testing.T, asset visbufferGateAsset) *browserPage {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/chunk.js":
			http.ServeFile(w, r, runtimetest.File(t, "bootstrap-feature-scene3d-visbuffer.js"))
		case "/gate.js":
			w.Header().Set("Content-Type", "application/javascript")
			fmt.Fprint(w, visbufferGateScript)
		case "/asset.gvm":
			_, _ = w.Write(asset.packed)
		case "/ref.bin":
			_, _ = w.Write(asset.ref)
		case "/mesh.bin":
			_, _ = w.Write(asset.mesh)
		default:
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprint(w, `<!doctype html><script>window.__gosx_scene3d_api = {};</script><script src="/chunk.js"></script><script src="/gate.js"></script>`)
		}
	}))
	t.Cleanup(server.Close)
	url := server.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, url)
	}
	page := newBrowserPage(t, e2eChromePath(t), map[string]any{"enable-unsafe-webgpu": true}, 1920, 1080, "", 20*time.Minute)
	page.navigate(t, url)
	return page
}

type gateImages struct{ candidate, reference []byte }

func gateImage(pix []byte, w, h int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	copy(img.Pix, pix)
	return img
}

func gatePSNR(a, b []byte) float64 {
	var sum float64
	var n int
	for i := 0; i+3 < len(a); i += 4 {
		for k := 0; k < 3; k++ {
			d := float64(a[i+k]) - float64(b[i+k])
			sum += d * d
			n++
		}
	}
	if sum == 0 {
		return math.Inf(1)
	}
	return 10 * math.Log10(255*255/(sum/float64(n)))
}

// gateSSIM is the mean structural similarity of the luma channel over 8x8 windows at stride 4.
func gateSSIM(a, b []byte, w, h int) float64 {
	luma := func(p []byte, x, y int) float64 {
		i := (y*w + x) * 4
		return 0.2126*float64(p[i]) + 0.7152*float64(p[i+1]) + 0.0722*float64(p[i+2])
	}
	const c1, c2 = (0.01 * 255) * (0.01 * 255), (0.03 * 255) * (0.03 * 255)
	var total float64
	var count int
	for y := 0; y+8 <= h; y += 4 {
		for x := 0; x+8 <= w; x += 4 {
			var ma, mb float64
			for j := 0; j < 8; j++ {
				for i := 0; i < 8; i++ {
					ma += luma(a, x+i, y+j)
					mb += luma(b, x+i, y+j)
				}
			}
			ma /= 64
			mb /= 64
			var va, vb, cov float64
			for j := 0; j < 8; j++ {
				for i := 0; i < 8; i++ {
					da, db := luma(a, x+i, y+j)-ma, luma(b, x+i, y+j)-mb
					va += da * da
					vb += db * db
					cov += da * db
				}
			}
			va /= 63
			vb /= 63
			cov /= 63
			total += (2*ma*mb + c1) * (2*cov + c2) / ((ma*ma + mb*mb + c1) * (va + vb + c2))
			count++
		}
	}
	return total / float64(count)
}

// gateCracks counts pixels that the reference covers with every pixel within `radius` also covered,
// but the candidate leaves empty. Silhouette pixels are excluded by the radius.
func gateCracks(candidate, reference []byte, w, h, radius int) int {
	covered := func(p []byte, x, y int) bool { return p[(y*w+x)*4+3] != 0 }
	count := 0
	for y := radius; y < h-radius; y++ {
		for x := radius; x < w-radius; x++ {
			if covered(candidate, x, y) {
				continue
			}
			interior := true
			for j := -radius; j <= radius && interior; j++ {
				for i := -radius; i <= radius; i++ {
					if !covered(reference, x+i, y+j) {
						interior = false
						break
					}
				}
			}
			if interior {
				count++
			}
		}
	}
	return count
}

type gateView struct {
	PSNR, SSIM  float64
	Cracks      int
	CoveredRef  int
	Triangles   float64
	Visible     float64
	Differ      int
	Changed     float64
	BackendInfo string
}

func renderGateView(t *testing.T, page *browserPage, view int, tau float64, hiZ bool, w, h int) (gateImages, gateView) {
	t.Helper()
	var info struct {
		Stats map[string]any
	}
	page.eval(t, fmt.Sprintf(`__gate.render(%d, {tau: %v, hiZ: %v})`, view, tau, hiZ), &info)
	img := gateImages{
		candidate: page.evalBytes(t, `__gate.readRGBA("candidate")`),
		reference: page.evalBytes(t, `__gate.readRGBA("reference")`),
	}
	v := gateView{PSNR: gatePSNR(img.candidate, img.reference), SSIM: gateSSIM(img.candidate, img.reference, w, h)}
	v.Cracks = gateCracks(img.candidate, img.reference, w, h, 2)
	for i := 3; i < len(img.reference); i += 4 {
		if img.reference[i] != 0 {
			v.CoveredRef++
		}
	}
	if res, err := imagediff.Compare(gateImage(img.reference, w, h), gateImage(img.candidate, w, h), imagediff.Options{Tolerance: 8}); err == nil {
		v.Differ, v.Changed = res.ChangedPixels, res.ChangedFraction
	}
	var counters struct{ VisibleClusters, DrawTriangles float64 }
	page.eval(t, `__gate.counters()`, &counters)
	v.Visible, v.Triangles = counters.VisibleClusters, counters.DrawTriangles
	return img, v
}

func gateInit(t *testing.T, page *browserPage, asset visbufferGateAsset, w, h int) (info struct {
	Adapter  string
	Features []string
	Limits   map[string]float64
	Asset    struct{ Bytes float64 }
}) {
	t.Helper()
	page.eval(t, fmt.Sprintf(`__gate.init({radius: %v, hash: %q, width: %d, height: %d})`, asset.radius, asset.hash, w, h), &info)
	return info
}

func gateErrors(t *testing.T, page *browserPage) []string {
	t.Helper()
	var errs []string
	page.eval(t, `__gate.errors`, &errs)
	return errs
}

// TestVisBufferLatticeSmallSceneOnGPU renders a few thousand triangles through the repaired visibility buffer on a
// device that has no optional feature. It must raise no validation error, and the two-phase Hi-Z path must agree with
// the single-phase path.
//
//	gpu-chrome.sh run -- go test -tags e2e -run VisBufferLatticeSmall ./e2e
func TestVisBufferLatticeSmallSceneOnGPU(t *testing.T) {
	if !gpuRunnerAvailable() {
		t.Skip("needs a real GPU: use gpu-chrome.sh run -- or mac-gpu-run")
	}
	const w, h = 640, 360
	asset := buildVisbufferGateAsset(t, 24)
	page := visbufferGatePage(t, asset)
	info := gateInit(t, page, asset, w, h)
	t.Logf("adapter=%s features=%v triangles=%d", info.Adapter, info.Features, asset.triangles)
	var single, double gateImages
	for _, mode := range []struct {
		name string
		hiZ  bool
	}{{"single-phase", false}, {"two-phase", true}} {
		for view := 0; view < 3; view++ {
			img, v := renderGateView(t, page, view, 1, mode.hiZ, w, h)
			t.Logf("%s view %d: psnr=%.2f ssim=%.4f cracks=%d visibleClusters=%.0f drawnTriangles=%.0f", mode.name, view, v.PSNR, v.SSIM, v.Cracks, v.Visible, v.Triangles)
			if v.Triangles == 0 {
				t.Errorf("%s view %d drew no triangles", mode.name, view)
			}
			if view == 1 {
				if mode.hiZ {
					double = img
				} else {
					single = img
				}
			}
		}
	}
	if p := gatePSNR(single.candidate, double.candidate); p < 50 {
		t.Errorf("two-phase and single-phase disagree: PSNR %.2f dB", p)
	}
	page.eval(t, `__gate.useLegacy()`, nil)
	_, v := renderGateView(t, page, 1, 1, false, w, h)
	t.Logf("legacy upload: psnr=%.2f ssim=%.4f drawnTriangles=%.0f", v.PSNR, v.SSIM, v.Triangles)
	if v.Triangles == 0 {
		t.Error("legacy upload drew no triangles")
	}
	if errs := gateErrors(t, page); len(errs) != 0 {
		t.Fatalf("%d device errors: %v", len(errs), errs)
	}
}

// TestVisBufferLatticeGate is the measured gate for the lattice-packed visibility buffer: 2M triangles at 1920x1080
// with a 1 px error budget, on a device with no optional feature. It reports each metric and fails on any miss.
//
//	gpu-chrome.sh run --lock-timeout 3600 -- go test -tags e2e -run VisBufferLatticeGate -timeout 40m ./e2e
func TestVisBufferLatticeGate(t *testing.T) {
	if !gpuRunnerAvailable() {
		t.Skip("needs a real GPU: use gpu-chrome.sh run -- or mac-gpu-run")
	}
	const w, h = 1920, 1080
	side := 409
	if v := os.Getenv("GOSX_VISBUFFER_GATE_SIDE"); v != "" {
		fmt.Sscan(v, &side)
	}
	asset := buildVisbufferGateAsset(t, side)
	if asset.triangles < 2_000_000 && os.Getenv("GOSX_VISBUFFER_GATE_SIDE") == "" {
		t.Fatalf("gate scene has %d triangles, need 2M or more", asset.triangles)
	}
	page := visbufferGatePage(t, asset)
	info := gateInit(t, page, asset, w, h)
	t.Logf("adapter=%s features=%v limits=%v", info.Adapter, info.Features, info.Limits)

	worstPSNR, worstSSIM, cracks := math.Inf(1), math.Inf(1), 0
	for view := 0; view < 3; view++ {
		_, v := renderGateView(t, page, view, 1, false, w, h)
		t.Logf("view %d: psnr=%.2f ssim=%.4f cracks=%d refCovered=%d changedFraction=%.4f visibleClusters=%.0f drawnTriangles=%.0f",
			view, v.PSNR, v.SSIM, v.Cracks, v.CoveredRef, v.Changed, v.Visible, v.Triangles)
		worstPSNR, worstSSIM, cracks = math.Min(worstPSNR, v.PSNR), math.Min(worstSSIM, v.SSIM), cracks+v.Cracks
	}
	var hiz [2]float64
	for view := 0; view < 2; view++ {
		_, v := renderGateView(t, page, view, 1, true, w, h)
		hiz[view] = v.PSNR
		t.Logf("two-phase view %d: psnr=%.2f ssim=%.4f cracks=%d drawnTriangles=%.0f", view, v.PSNR, v.SSIM, v.Cracks, v.Triangles)
	}

	var timing struct {
		Candidate, Reference struct{ P50, Min, Max float64 }
	}
	worstSpeedup := math.Inf(1)
	for view := 0; view < 2; view++ {
		page.eval(t, fmt.Sprintf(`__gate.timing(%d, {tau: 1, hiZ: false}, 32, 15)`, view), &timing)
		speedup := timing.Reference.P50 / timing.Candidate.P50
		t.Logf("timing view %d: candidate p50 %.3f ms (min %.3f max %.3f), forward LOD-0 p50 %.3f ms (min %.3f max %.3f), speedup %.2fx",
			view, timing.Candidate.P50, timing.Candidate.Min, timing.Candidate.Max, timing.Reference.P50, timing.Reference.Min, timing.Reference.Max, speedup)
		worstSpeedup = math.Min(worstSpeedup, speedup)
	}

	var mem struct{ GeometryBytes, ScratchBytes, RefVertexPool, RefIndexPool float64 }
	page.eval(t, `__gate.memory()`, &mem)
	assetBytes := float64(len(asset.packed))
	ratio := assetBytes / mem.RefVertexPool
	errs := gateErrors(t, page)

	status := func(ok bool) string {
		if ok {
			return "PASS"
		}
		return "FAIL"
	}
	t.Logf("GATE TABLE (%d triangles, %dx%d, tau 1 px, adapter %s)", asset.triangles, w, h, info.Adapter)
	t.Logf("| validation errors      | 0        | %d | %s |", len(errs), status(len(errs) == 0))
	t.Logf("| interior crack pixels  | 0        | %d | %s |", cracks, status(cracks == 0))
	t.Logf("| PSNR (worst of 3 views)| >= 40 dB | %.2f | %s |", worstPSNR, status(worstPSNR >= 40))
	t.Logf("| SSIM (worst of 3 views)| >= 0.985 | %.4f | %s |", worstSSIM, status(worstSSIM >= 0.985))
	t.Logf("| geometry GPU bytes     | <= 35%% of vertex pool | %.0f of %.0f = %.1f%% (uploaded pool+groups %.0f, cluster table included in the first figure) | %s |",
		assetBytes, mem.RefVertexPool, 100*ratio, mem.GeometryBytes, status(ratio <= 0.35))
	t.Logf("| GPU p50 speedup        | >= 2x    | %.2fx (worst of 2 views) | %s |", worstSpeedup, status(worstSpeedup >= 2))
	t.Logf("two-phase PSNR per view: %v", hiz)

	if len(errs) != 0 {
		t.Errorf("device errors: %v", errs)
	}
	if cracks != 0 {
		t.Errorf("interior crack pixels: %d", cracks)
	}
	if worstPSNR < 40 {
		t.Errorf("PSNR %.2f dB < 40 dB", worstPSNR)
	}
	if worstSSIM < 0.985 {
		t.Errorf("SSIM %.4f < 0.985", worstSSIM)
	}
	if ratio > 0.35 {
		t.Errorf("geometry memory %.1f%% of the 32 B/vertex pool > 35%%", 100*ratio)
	}
	if worstSpeedup < 2 {
		t.Errorf("GPU p50 speedup %.2fx < 2x", worstSpeedup)
	}
}

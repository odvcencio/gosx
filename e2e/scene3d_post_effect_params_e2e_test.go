//go:build e2e

// Real-GPU check for scene.SetPostEffectParamsCommand: a running scene moves
// its depth of field's focus from a near striped panel to a far one by patching
// the effect each frame, and each renderer shows the near panel sharper at the
// start and the far panel sharper at the end. Run on a GPU Chrome, for example:
//
//	/home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run -- go test -tags e2e -timeout 20m -count=3 -run TestPostEffectParams ./e2e/
//
// GOSX_RENDER_OUT=<dir> keeps the screenshots. POST_PARAMS_COST=1 also prints the
// frame-cost comparison (a patch every frame against none, five interleaved pairs).
package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// Two panels of vertical stripes, each as wide on screen as the other: the near
// one 6 m from the camera on the left, the far one 30 m away on the right, five
// times the size. With the focus at 6 m the near panel is sharp and the far one
// is blurred; with the focus at 30 m it is the other way round.
const (
	postParamsNearZ = 6.0
	postParamsFarZ  = 30.0
	postParamsW     = 320
	postParamsH     = 240
)

func postParamsScene(backend string, chain []scene.PostEffect) scene.Props {
	yes, no := true, false
	nodes := []scene.Node{scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{Z: -1}}}
	panel := func(name string, centerX, z, scale float64) {
		for i := 0; i < 8; i++ {
			color := "#202020"
			if i%2 == 0 {
				color = "#e0e0e0"
			}
			x := centerX + (float64(i)-3.5)*0.25*scale
			nodes = append(nodes, scene.Mesh{ID: fmt.Sprintf("%s-%d", name, i), Position: scene.Vector3{X: x, Z: z},
				Geometry: scene.BoxGeometry{Width: 0.25 * scale, Height: 2 * scale, Depth: 0.1}, Material: scene.StandardMaterial{Color: color, Roughness: 1}})
		}
	}
	panel("near", -1.6, 0, 1)
	panel("far", 1.6*5, -(postParamsFarZ - postParamsNearZ), 5)
	props := scene.Props{
		Width: postParamsW, Height: postParamsH, Background: "#808080", AutoRotate: &no, AdaptivePostFX: &no, AdaptiveTargetFrameMS: 50,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: postParamsNearZ}, FOV: 60, Near: 0.1, Far: 200},
		Environment: scene.Environment{ToneMapping: "linear", AmbientColor: "#ffffff", AmbientIntensity: 0.6},
		Graph:       scene.NewGraph(nodes...),
		PostFX:      scene.PostFX{Effects: chain},
	}
	if backend == "webgl" {
		props.ForceWebGL, props.RequireWebGL = &yes, &yes
	} else {
		props.PreferWebGPU = &yes
	}
	return props
}

// stripeSharpness is the mean absolute luma step between neighbouring pixels
// along the middle rows of a panel: stripes that survive read high, a blur reads
// low.
func stripeSharpness(img image.Image, x0, x1 int) float64 {
	b := img.Bounds()
	sum, n := 0.0, 0
	for y := b.Min.Y + b.Dy()*2/5; y < b.Min.Y+b.Dy()*3/5; y += 2 {
		for x := b.Min.X + x0; x < b.Min.X+x1; x++ {
			sum += math.Abs(lumaAt(img, x+1, y) - lumaAt(img, x, y))
			n++
		}
	}
	return sum / float64(n)
}

// The panels' columns on screen (see the constants): the near panel spans about
// pixels 70 to 139, the far one 181 to 250.
func panelSharpness(img image.Image) (near, far float64) {
	return stripeSharpness(img, 76, 134), stripeSharpness(img, 187, 245)
}

type postParamsPage struct {
	t       *testing.T
	browser *browserPage
	backend string
}

func openPostParamsPage(t *testing.T, root, backend string, chain []scene.PostEffect) *postParamsPage {
	t.Helper()
	url := renderUpgradeServer(t, root, renderUpgradePage(t, "post-params-root", postParamsW, postParamsH, postParamsScene(backend, chain)))
	browser := renderUpgradeBrowser(t, backend, postParamsW, postParamsH, "")
	browser.navigate(t, url+"/")
	for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(250 * time.Millisecond) {
		var active string
		browser.eval(t, `document.querySelector('[data-gosx-scene3d-mounted]')?.getAttribute('data-gosx-scene3d-backend')||''`, &active)
		if active == backend {
			break
		}
	}
	p := &postParamsPage{t: t, browser: browser, backend: backend}
	browser.eval(t, `(window.postParamsDrawn=0,true)`, nil)
	p.drawn("the first complete frame")
	return p
}

// frames waits for n animation frames of the page.
func (p *postParamsPage) frames(n int) {
	p.t.Helper()
	var done bool
	p.browser.eval(p.t, fmt.Sprintf(`(async()=>{for(let i=0;i<%d;i++)await new Promise(r=>requestAnimationFrame(r));return true})()`, n), &done)
}

// patch sends one SetPostEffectParamsCommand to the mounted scene, through the
// public dispatchCommands call, and lets the page run for one animation frame.
// The page counts the frames drawn until then, so that drawn can wait for one more.
func (p *postParamsPage) patch(patches ...scene.PostEffectPatch) {
	p.t.Helper()
	command, err := scene.SetPostEffectParamsCommand(patches)
	if err != nil {
		p.t.Fatal(err)
	}
	raw, err := json.Marshal([]scene.Command{command})
	if err != nil {
		p.t.Fatal(err)
	}
	var ok bool
	p.browser.eval(p.t, fmt.Sprintf(`(async()=>{const mount=document.querySelector('[data-gosx-scene3d-mounted]');await window.__gosx.scene3d.dispatchCommands(mount, %s);window.postParamsDrawn=mount.__gosxScene3DHandle.getFrameStats().completeFrames;await new Promise(r=>requestAnimationFrame(r));return true})()`, raw), &ok)
}

// drawn waits for a frame drawn after the last patch, or for the first one. A
// software WebGL2 renderer pauses for up to 0.8 seconds after a slow frame, longer
// than a few animation frames take.
func (p *postParamsPage) drawn(what string) {
	p.t.Helper()
	p.browser.waitFor(p.t, `(s => s.completeFrames > window.postParamsDrawn && !s.pendingResources)(document.querySelector('[data-gosx-scene3d-mounted]').__gosxScene3DHandle.getFrameStats())`, 20*time.Second, what)
}

func (p *postParamsPage) attr(name string) string {
	var v string
	p.browser.eval(p.t, fmt.Sprintf(`document.querySelector('[data-gosx-scene3d-mounted]')?.getAttribute(%q)||'0'`, name), &v)
	return v
}

func (p *postParamsPage) shot(name string) image.Image {
	p.t.Helper()
	p.frames(3)
	var raw []byte
	if err := chromedp.Run(p.browser.ctx, chromedp.Screenshot("canvas", &raw, chromedp.ByQuery)); err != nil {
		p.t.Fatal(err)
	}
	if out := os.Getenv("GOSX_RENDER_OUT"); out != "" {
		_ = os.MkdirAll(out, 0o755)
		_ = os.WriteFile(filepath.Join(out, fmt.Sprintf("post-params-%s-%s.png", p.backend, name)), raw, 0o644)
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		p.t.Fatal(err)
	}
	return img
}

func focusPatch(focus float64) scene.PostEffectPatch {
	return scene.PostEffectPatch{Kind: scene.PostEffectKindDOF, Params: map[string]float64{"focusDistance": focus}}
}

func dofChain(focus float64) []scene.PostEffect {
	return []scene.PostEffect{scene.DOF{FocusDistance: float32(focus), Aperture: 0.05, MaxBlur: 12}}
}

// meanAbsDiff is the mean absolute luma difference between two shots of one size.
func meanAbsDiff(a, b image.Image) float64 {
	r := a.Bounds()
	sum, n := 0.0, 0
	for y := r.Min.Y; y < r.Max.Y; y++ {
		for x := r.Min.X; x < r.Max.X; x++ {
			sum += math.Abs(lumaAt(a, x, y) - lumaAt(b, x, y))
			n++
		}
	}
	return sum / float64(n)
}

// The focus moves from the near panel to the far one in 30 patched frames.
func TestPostEffectParamsMoveTheFocusOnGPU(t *testing.T) {
	root := e2eRepoRoot(t)
	const margin = 1.5 // the sharper panel's stripes read at least 1.5 times the blurred one's
	for _, backend := range renderUpgradeBackends() {
		t.Run(backend, func(t *testing.T) {
			p := openPostParamsPage(t, root, backend, dofChain(postParamsNearZ))
			startNear, startFar := panelSharpness(p.shot("start"))
			for frame := 1; frame <= 30; frame++ {
				p.patch(focusPatch(postParamsNearZ + (postParamsFarZ-postParamsNearZ)*float64(frame)/30))
			}
			p.drawn("a frame with the patch")
			endNear, endFar := panelSharpness(p.shot("end"))
			t.Logf("%s sharpness (mean luma step): start near %.2f far %.2f; end near %.2f far %.2f", backend, startNear, startFar, endNear, endFar)
			if startNear < margin*startFar {
				t.Errorf("%s at the start the near panel (%.2f) is not %.1fx sharper than the far one (%.2f)", backend, startNear, margin, startFar)
			}
			if endFar < margin*endNear {
				t.Errorf("%s at the end the far panel (%.2f) is not %.1fx sharper than the near one (%.2f)", backend, endFar, margin, endNear)
			}
			if got := p.attr("data-gosx-scene3d-post-effect-patch-misses"); got != "0" {
				t.Errorf("%s patch misses = %s, want 0", backend, got)
			}
			if got := p.attr("data-gosx-scene3d-post-effect-patches"); got != "30" {
				t.Errorf("%s patched effects = %s, want 30", backend, got)
			}
			if errors := p.browser.PageErrors(); len(errors) != 0 {
				t.Fatalf("page errors: %v", errors)
			}
		})
	}
}

// A patch for an effect the chain does not hold counts one miss and draws the
// frame as it was.
func TestPostEffectParamsForAMissingEffectOnGPU(t *testing.T) {
	root := e2eRepoRoot(t)
	for _, backend := range renderUpgradeBackends() {
		t.Run(backend, func(t *testing.T) {
			// The chain holds no depth of field: antialiasing only.
			p := openPostParamsPage(t, root, backend, []scene.PostEffect{scene.FXAA{}})
			before := p.shot("miss-before")
			p.patch(focusPatch(postParamsFarZ))
			p.drawn("a frame with the patch")
			after := p.shot("miss-after")
			if got := p.attr("data-gosx-scene3d-post-effect-patch-misses"); got != "1" {
				t.Errorf("%s patch misses = %s, want 1", backend, got)
			}
			if got := p.attr("data-gosx-scene3d-post-effect-patches"); got != "0" {
				t.Errorf("%s patched effects = %s, want 0", backend, got)
			}
			if d := meanAbsDiff(before, after); d > 0.5 {
				t.Errorf("%s the frame changed after a patch for a missing effect: mean luma difference %.2f", backend, d)
			}
		})
	}
}

// The frame cost with a patch every frame against none: five interleaved pairs of
// 240 frames each. The browser draws on the display's vsync, so this reads the
// page's frame interval and the time a patch takes to dispatch; "within noise"
// is the expected answer, not a measurement of GPU time.
func TestPostEffectParamsFrameCostOnGPU(t *testing.T) {
	requireRenderGPU(t)
	if os.Getenv("POST_PARAMS_COST") == "" {
		t.Skip("POST_PARAMS_COST=1 prints the frame-cost comparison")
	}
	root := e2eRepoRoot(t)
	for _, backend := range renderUpgradeBackends() {
		t.Run(backend, func(t *testing.T) {
			p := openPostParamsPage(t, root, backend, dofChain(postParamsNearZ))
			run := func(patched bool) (p50, p95, dispatchMS float64) {
				var out struct {
					Intervals []float64
					Dispatch  float64
				}
				p.browser.eval(t, fmt.Sprintf(`(async()=>{
					const mount=document.querySelector('[data-gosx-scene3d-mounted]');
					const intervals=[];let dispatch=0,last=performance.now();
					for(let i=0;i<240;i++){
						if(%v){const t0=performance.now();await window.__gosx.scene3d.dispatchCommands(mount,[{kind:17,data:{effects:[{kind:"dof",params:{focusDistance:6+24*(i%%240)/240}}]}}]);dispatch+=performance.now()-t0}
						await new Promise(r=>requestAnimationFrame(r));
						const now=performance.now();intervals.push(now-last);last=now;
					}
					return {Intervals:intervals,Dispatch:dispatch/240};
				})()`, patched), &out)
				sort.Float64s(out.Intervals)
				return out.Intervals[len(out.Intervals)/2], out.Intervals[len(out.Intervals)*95/100], out.Dispatch
			}
			var base50, base95, patch50, patch95, dispatch []float64
			for pair := 0; pair < 5; pair++ {
				a50, a95, _ := run(false)
				b50, b95, d := run(true)
				base50, base95, patch50, patch95, dispatch = append(base50, a50), append(base95, a95), append(patch50, b50), append(patch95, b95), append(dispatch, d)
			}
			med := func(v []float64) float64 { s := append([]float64(nil), v...); sort.Float64s(s); return s[len(s)/2] }
			t.Logf("%s frame interval, median of 5 pairs (ms): p50 none %.2f patched %.2f; p95 none %.2f patched %.2f; dispatch per patch %.3f ms", backend, med(base50), med(patch50), med(base95), med(patch95), med(dispatch))
		})
	}
}

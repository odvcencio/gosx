//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

const (
	settingWidth  = 320
	settingHeight = 240
)

// settingCase is one scene without and with a setting. The pictures must show
// what the setting promises.
type settingCase struct {
	name     string
	backends []string // "webgpu", "webgl"; nil means both
	without  scene.Props
	with     scene.Props
	// check says what is wrong with the two pictures, or nil. The picture with
	// the setting is taken again until check is content, because a feature may
	// load after the first frame. Nil means changesPixels(100, 8). Both pictures
	// need an object that always shows, so that an empty canvas never passes.
	check func(without, with image.Image) error
	// started says what a moving scene without the setting does not show yet, or
	// nil. Its picture is taken when started is content. Nil means at once.
	started func(without image.Image) error
	// moving marks a scene that never draws the same picture twice.
	moving bool
}

// runSettingCases draws all cases of a backend in one browser, one scene after
// another. Cases that share the scene without the setting share its picture.
// With GOSX_RENDER_OUT set to a folder, it keeps the pictures there.
func runSettingCases(t *testing.T, cases []settingCase) {
	t.Helper()
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			var studio *settingStudio
			for _, c := range cases {
				if c.backends != nil && !slices.Contains(c.backends, backend) {
					continue
				}
				if studio == nil || studio.broken || studio.mounts > 60 {
					studio = openSettingStudio(t, backend)
				}
				t.Run(c.name, func(t *testing.T) { studio.compare(t, c) })
			}
		})
	}
}

// changesPixels wants at least count pixels that differ by more than by of 255.
func changesPixels(count, by int) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		if n := differingPixels(without, with, by); n < count {
			return fmt.Errorf("the setting changes %d pixels by more than %d of 255, want at least %d", n, by, count)
		}
		return nil
	}
}

// settingStudio is a page that shows one scene at a time.
type settingStudio struct {
	backend  string
	browser  *browserPage
	pictures map[string]image.Image // by the scene's JSON
	patience time.Duration          // how long a picture may take to become right
	shots    int                    // how many shots it may take; 0 leaves it to patience
	mounts   int
	broken   bool
}

func openSettingStudio(t *testing.T, backend string) *settingStudio {
	t.Helper()
	s := &settingStudio{backend: backend, pictures: map[string]image.Image{}, patience: 20 * time.Second}
	s.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, "", 10*time.Minute)
	page := renderUpgradePage(t, "setting", settingWidth, settingHeight, s.props(t, scene.Props{
		Graph: scene.NewGraph(scene.Mesh{ID: "first", Geometry: scene.CubeGeometry{Size: 1}, Material: scene.FlatMaterial{Color: "#ffffff"}}),
	}))
	s.browser.navigate(t, renderUpgradeServer(t, e2eRepoRoot(t), page)+"/")
	s.browser.eval(t, countLoadingScripts, nil)
	s.waitForFrame(t)
	return s
}

// countLoadingScripts keeps the number of feature files on their way in
// window.settingLoads. A scene looks finished while its feature still loads.
const countLoadingScripts = `(() => {
	window.settingLoads = 0;
	new MutationObserver((changes) => {
		for (const node of changes.flatMap((c) => Array.from(c.addedNodes))) {
			if (node.tagName !== "SCRIPT" || !node.src) continue;
			window.settingLoads++;
			for (const end of ["load", "error"]) node.addEventListener(end, () => { window.settingLoads--; }, { once: true });
		}
	}).observe(document, { childList: true, subtree: true });
})()`

// props is the scene as the browser gets it: on this backend, at full quality,
// and still unless the case asks for motion.
func (s *settingStudio) props(t *testing.T, p scene.Props) map[string]any {
	t.Helper()
	yes, no := true, false
	if p.Width == 0 {
		p.Width, p.Height = settingWidth, settingHeight
	}
	if p.AdaptiveQuality == nil {
		p.AdaptiveQuality = &no
	}
	if p.AutoRotate == nil {
		p.AutoRotate = &no
	}
	if s.backend == "webgl" {
		p.ForceWebGL, p.RequireWebGL = &yes, &yes
	} else {
		p.PreferWebGPU = &yes
	}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	var props map[string]any
	if err := json.Unmarshal(raw, &props); err != nil {
		t.Fatal(err)
	}
	return props
}

// waitForFrame waits until the backend has drawn a frame with nothing left to
// load. A scene without solid objects never reports one, so the wait goes on
// for only a few seconds once the scene is mounted.
func (s *settingStudio) waitForFrame(t *testing.T) {
	t.Helper()
	var state string
	s.browser.eval(t, fmt.Sprintf(`(async () => {
		const mount = document.getElementById("setting"), start = performance.now();
		let mounted = 0;
		for (;;) {
			const now = performance.now(), stats = mount.__gosxScene3DHandle?.getFrameStats?.();
			if (mount.getAttribute("data-gosx-scene3d-backend") === %q && mount.hasAttribute("data-gosx-scene3d-mounted")) {
				mounted ||= now;
				if (!window.settingLoads && (stats?.completeFrames > 0 ? !stats.pendingResources : now - mounted > 3000)) return "";
			}
			if (now - start > 60000) return Array.from(mount.attributes, (a) => a.name + "=" + a.value.slice(0, a.name.endsWith("-failed") ? 2000 : 80)).join(" ");
			await new Promise((r) => setTimeout(r, 20));
		}
	})()`, s.backend), &state)
	if state != "" {
		s.broken = true
		t.Fatalf("the scene does not draw with %s: %s; page errors: %v", s.backend, state, fmt.Sprint(s.browser.PageErrors())+"\n"+s.consoleTail())
	}
}

func (s *settingStudio) mount(t *testing.T, p scene.Props) {
	t.Helper()
	s.mounts++
	remountScene3DCycle(t, s.browser, "setting", s.props(t, p), s.mounts)
	s.waitForFrame(t)
}

func (s *settingStudio) shoot(t *testing.T) image.Image {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(s.browser.screenshotElement(t, "canvas")))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

// settled returns the first picture that check accepts and that stays the same
// for three shots, or the last one and what is wrong with it.
func (s *settingStudio) settled(t *testing.T, moving bool, check func(image.Image) error) (image.Image, error) {
	t.Helper()
	last, same, shots, state := s.shoot(t), 0, 1, ""
	for deadline := time.Now().Add(s.patience); ; shots++ {
		err := check(last)
		if oneColour(last) {
			err = errors.New("the picture is one flat colour: nothing is drawn, or the scene needs an object that always shows")
		}
		if err == nil && state != "missing" && (moving || same >= 2) {
			return last, nil
		}
		if time.Now().After(deadline) || s.shots > 0 && shots >= s.shots {
			if state == "missing" {
				err = errors.New("the page has no Scene3D scene: no element has data-gosx-scene3d-render-loop")
			} else if err == nil && state == "due" {
				err = errors.New("the scene has asked for a frame that it does not draw")
			} else if err == nil {
				err = errors.New("the picture keeps changing; set moving if the scene is meant to move")
			}
			return last, err
		}
		time.Sleep(100 * time.Millisecond)
		// A slow renderer can show one old frame in several shots. So the picture
		// of a still scene doesn't count while a frame that was asked for is due.
		// frames stops at 120, and completeFrames leaves out frames with parts missing.
		// A scene that still mounts may have no mount yet, so that waits too.
		s.browser.eval(t, `(async () => {
			for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
			const mount = document.querySelector("[data-gosx-scene3d-render-loop]"), stats = mount?.__gosxScene3DHandle?.getFrameStats?.();
			if (!mount) return "missing";
			const frames = stats?.frames + "/" + stats?.completeFrames;
			const due = frames === window.settingFrames && mount.getAttribute("data-gosx-scene3d-render-loop") === "active"
				&& mount.getAttribute("data-gosx-scene3d-render-loop-wants-animation") === "false";
			window.settingFrames = frames;
			return due ? "due" : "";
		})()`, &state)
		next := s.shoot(t)
		if state == "" && differingPixels(last, next, 1) == 0 {
			same++
		} else {
			same = 0
		}
		last = next
	}
}

func oneColour(img image.Image) bool {
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if pixel8(img, x, y) != pixel8(img, b.Min.X, b.Min.Y) {
				return false
			}
		}
	}
	return true
}

func (s *settingStudio) compare(t *testing.T, c settingCase) {
	t.Helper()
	check := c.check
	if check == nil {
		check = changesPixels(100, 8)
	}
	key, err := json.Marshal(s.props(t, c.without))
	if err != nil {
		t.Fatal(err)
	}
	started := c.started
	if started == nil {
		started = func(image.Image) error { return nil }
	}
	without := s.pictures[string(key)]
	if without == nil || started(without) != nil {
		s.mount(t, c.without)
		without, err = s.settled(t, c.moving, started)
		s.keep(t, c.name+"-without", without)
		if err != nil {
			t.Fatalf("without the setting: %v", err)
		}
		s.pictures[string(key)] = without
	}
	s.mount(t, c.with)
	with, err := s.settled(t, c.moving, func(with image.Image) error { return check(without, with) })
	s.keep(t, c.name+"-without", without)
	s.keep(t, c.name+"-with", with)
	if err != nil {
		t.Errorf("%v\nthe last lines of the page's console:\n%s", err, s.consoleTail())
	}
	if errs := s.browser.PageErrors(); len(errs) > 0 {
		s.broken = true
		t.Fatalf("page errors: %v", errs)
	}
}

// consoleTail is what the browser said last, which often names the cause.
func (s *settingStudio) consoleTail() string {
	said := s.browser.Console()
	return said[max(0, len(said)-3000):]
}

func (s *settingStudio) keep(t *testing.T, name string, img image.Image) {
	t.Helper()
	dir := os.Getenv("GOSX_RENDER_OUT")
	if dir == "" {
		return
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name+"-"+s.backend+".png"), data.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestScene3DSettingCases checks the runner itself with settings that work.
func TestScene3DSettingCases(t *testing.T) {
	ball := func(change func(*scene.Props)) scene.Props {
		p := scene.Props{
			Background:  "#101820",
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 50},
			Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.2},
			Graph: scene.NewGraph(
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.5, Y: -0.5, Z: -0.7}},
				scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 32}, Material: scene.StandardMaterial{Color: "#d06030", Roughness: 0.5}},
			),
		}
		if change != nil {
			change(&p)
		}
		return p
	}
	runSettingCases(t, []settingCase{
		{name: "exposure", without: ball(nil), with: ball(func(p *scene.Props) { p.Environment.Exposure = 3 })},
		{name: "ambient", without: ball(nil), with: ball(func(p *scene.Props) { p.Environment.AmbientIntensity = 1.5 })},
		{name: "nothing", without: ball(nil), with: ball(nil), check: func(without, with image.Image) error {
			if changesPixels(1, 0)(without, with) == nil {
				return fmt.Errorf("the same scene draws two different pictures")
			}
			return nil
		}},
	})
}

// An empty canvas differs from every scene, so it must not count as a change.
func TestScene3DSettingCasesRefuseAnEmptyCanvas(t *testing.T) {
	s := openSettingStudio(t, "webgl")
	s.patience = time.Second
	s.mount(t, scene.Props{Background: "#101820"})
	if _, err := s.settled(t, false, func(image.Image) error { return nil }); err == nil {
		t.Fatal("a picture in one flat colour was accepted")
	}
}

// A scene whose next frame never comes must fail, and say so.
func TestScene3DSettingCasesReportAMissingFrame(t *testing.T) {
	s := openSettingStudio(t, "webgl")
	s.patience = 2 * time.Second
	s.browser.eval(t, `(() => {
		const mount = document.getElementById("setting"), state = "data-gosx-scene3d-render-loop";
		const busy = () => { if (mount.getAttribute(state) !== "active") mount.setAttribute(state, "active"); };
		new MutationObserver(busy).observe(mount, { attributes: true });
		busy();
	})()`, nil)
	_, err := s.settled(t, false, func(image.Image) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "asked for a frame") {
		t.Fatalf("got %v, want an error about the missing frame", err)
	}
}

// A scene that mounts late must be waited for.
func TestScene3DSettingCasesWaitForALateScene(t *testing.T) {
	s := openSettingStudio(t, "webgl")
	s.browser.eval(t, `(() => {
		const mount = document.getElementById("setting"), attribute = "data-gosx-scene3d-render-loop", state = mount.getAttribute(attribute);
		mount.removeAttribute(attribute);
		setTimeout(() => mount.setAttribute(attribute, state), 2000);
	})()`, nil)
	if _, err := s.settled(t, false, func(image.Image) error { return nil }); err != nil {
		t.Fatal(err)
	}
}

// Without a scene on the page, the pictures show nothing that a setting could change.
func TestScene3DSettingCasesReportAMissingScene(t *testing.T) {
	s := openSettingStudio(t, "webgl")
	s.browser.eval(t, `document.querySelectorAll("[data-gosx-scene3d-render-loop]").forEach((mount) => mount.replaceWith(...mount.querySelectorAll("canvas")))`, nil)
	s.patience = 2 * time.Second
	_, err := s.settled(t, false, func(image.Image) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "no Scene3D scene") {
		t.Fatalf("got %v, want an error about the missing scene", err)
	}
}

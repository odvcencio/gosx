//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"slices"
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
	// load after the first frame. Nil means changesPixels(100, 8).
	check func(without, with image.Image) error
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
	mounts   int
	broken   bool
}

func openSettingStudio(t *testing.T, backend string) *settingStudio {
	t.Helper()
	s := &settingStudio{backend: backend, pictures: map[string]image.Image{}}
	s.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, "", 10*time.Minute)
	page := renderUpgradePage(t, "setting", settingWidth, settingHeight, s.props(t, scene.Props{
		Graph: scene.NewGraph(scene.Mesh{ID: "first", Geometry: scene.CubeGeometry{Size: 1}, Material: scene.FlatMaterial{Color: "#ffffff"}}),
	}))
	s.browser.navigate(t, renderUpgradeServer(t, e2eRepoRoot(t), page)+"/")
	s.waitForBackend(t)
	return s
}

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

func (s *settingStudio) waitForBackend(t *testing.T) {
	t.Helper()
	var state string
	s.browser.eval(t, fmt.Sprintf(`(async () => {
		const mount = document.getElementById("setting"), until = performance.now() + 60000;
		while (mount.getAttribute("data-gosx-scene3d-backend") !== %q) {
			if (performance.now() > until) return Array.from(mount.attributes, (a) => a.name + "=" + a.value.slice(0, 80)).join(" ");
			await new Promise((r) => setTimeout(r, 20));
		}
		for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
		return "";
	})()`, s.backend), &state)
	if state != "" {
		s.broken = true
		t.Fatalf("the scene does not draw with %s: %s; page errors: %v", s.backend, state, s.browser.PageErrors())
	}
}

func (s *settingStudio) mount(t *testing.T, p scene.Props) {
	t.Helper()
	s.mounts++
	remountScene3DCycle(t, s.browser, "setting", s.props(t, p), s.mounts)
	s.waitForBackend(t)
}

func (s *settingStudio) shoot(t *testing.T) image.Image {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(s.browser.screenshotElement(t, "canvas")))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

// settled returns the picture once three in a row are the same.
func (s *settingStudio) settled(t *testing.T, moving bool) image.Image {
	t.Helper()
	last, same := s.shoot(t), 0
	for deadline := time.Now().Add(20 * time.Second); same < 2 && time.Now().Before(deadline); {
		time.Sleep(150 * time.Millisecond)
		next := s.shoot(t)
		if moving || differingPixels(last, next, 1) == 0 {
			same++
		} else {
			same = 0
		}
		last = next
	}
	if same < 2 {
		t.Fatalf("the picture keeps changing; set moving if the scene is meant to move")
	}
	return last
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
	without := s.pictures[string(key)]
	if without == nil {
		s.mount(t, c.without)
		without = s.settled(t, c.moving)
		s.pictures[string(key)] = without
	}
	s.mount(t, c.with)
	var with image.Image
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		with = s.shoot(t)
		if err = check(without, with); err == nil || time.Now().After(deadline) {
			break
		}
	}
	s.keep(t, c.name+"-without", without)
	s.keep(t, c.name+"-with", with)
	if err != nil {
		t.Error(err)
	}
	if errs := s.browser.PageErrors(); len(errs) > 0 {
		s.broken = true
		t.Fatalf("page errors: %v", errs)
	}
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

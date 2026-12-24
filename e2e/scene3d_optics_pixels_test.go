//go:build e2e

package e2e

import (
	"image"
	"testing"

	"m31labs.dev/gosx/scene"
)

func opticsSceneProps(config *scene.OpticsConfig) scene.Props {
	return scene.Props{
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 5}, FOV: 50, Near: 0.1, Far: 100},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.15, Optics: config},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 9, Direction: scene.Vector3{X: -0.3, Y: -0.4, Z: -0.87}},
			scene.Mesh{ID: "bright", Geometry: scene.SphereGeometry{Radius: 1.1, Segments: 48}, Position: scene.Vector3{X: -1.15},
				Material: scene.StandardMaterial{Color: "#ff9050", Roughness: 0.6}},
			scene.Mesh{ID: "white", Geometry: scene.SphereGeometry{Radius: 1.1, Segments: 48}, Position: scene.Vector3{X: 1.15},
				Material: scene.StandardMaterial{Color: "#f0f0f0", Roughness: 0.6}},
			steadySpinner(),
		),
	}
}

// brightest is the highest channel value anywhere in the image.
func brightest(img image.Image) (top int) {
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := pixel8(img, x, y)
			top = max(top, c[0], c[1], c[2])
		}
	}
	return top
}

// TestScene3DOpticsPixels lights two spheres far past white. Optics must roll
// the highlights off differently, and each tone mapper in its own way.
func TestScene3DOpticsPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	off := shootBeauty(t, root, "optics-off", "", opticsSceneProps(nil))
	disabled := shootBeauty(t, root, "optics-disabled", "", opticsSceneProps(&scene.OpticsConfig{}))
	if n := differingPixels(off.img, disabled.img, 1); n != 0 {
		t.Errorf("disabled optics changed %d pixels", n)
	}
	if off.work.Draws != disabled.work.Draws || off.work.Passes != disabled.work.Passes || off.work.Created != disabled.work.Created {
		t.Errorf("disabled optics changed the GPU work: %+v, without it %+v", disabled.work, off.work)
	}
	agx := shootBeauty(t, root, "optics-agx", "gosx-optics-tonemap", opticsSceneProps(&scene.OpticsConfig{Enabled: true}))
	neutral := shootBeauty(t, root, "optics-pbr-neutral", "gosx-optics-tonemap", opticsSceneProps(&scene.OpticsConfig{Enabled: true, ToneMapping: "pbr-neutral"}))
	// The renderer's own curve, AgX's softer shoulder and Neutral's later one
	// give the lit sides of the spheres three different highlight levels.
	before, soft, late := brightest(off.img), brightest(agx.img), brightest(neutral.img)
	t.Logf("brightest channel: without optics %d, agx %d, pbr-neutral %d", before, soft, late)
	if soft > before-10 || late < soft+10 {
		t.Errorf("highlights: without optics %d, agx %d, pbr-neutral %d", before, soft, late)
	}
	if n := differingPixels(off.img, agx.img, 8); n < 2000 {
		t.Errorf("agx changed %d pixels; want at least 2000", n)
	}
	if n := differingPixels(agx.img, neutral.img, 8); n < 2000 {
		t.Errorf("the two tone mappers differ in %d pixels; want at least 2000", n)
	}
	// The background is black either way: tone mapping ran once, not twice.
	if got := pixel8(agx.img, 4, 4); got[0] > 40 || got[1] > 40 || got[2] > 50 {
		t.Errorf("background with optics is %v", got)
	}
	for name, shot := range map[string]beautyShot{"agx": agx, "pbr-neutral": neutral} {
		if shot.work.Created > off.work.Created {
			t.Errorf("%s creates %.2f resources a frame, the scene without it %.2f", name, shot.work.Created, off.work.Created)
		}
	}
}

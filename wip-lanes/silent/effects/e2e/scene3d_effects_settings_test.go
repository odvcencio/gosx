//go:build e2e

package e2e

import (
	"errors"
	"fmt"
	"image"
	"math"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/synth"
	"m31labs.dev/gosx/scene"
)

// colourCount counts the pixels of a colour in a region and gives their mean x.
func colourCount(img image.Image, region image.Rectangle, is func(r, g, b int) bool) (n, meanX int) {
	region = region.Intersect(img.Bounds())
	for y := region.Min.Y; y < region.Max.Y; y++ {
		for x := region.Min.X; x < region.Max.X; x++ {
			p := pixel8(img, x, y)
			if is(int(p[0]), int(p[1]), int(p[2])) {
				n++
				meanX += x
			}
		}
	}
	if n > 0 {
		meanX /= n
	}
	return n, meanX
}

func isGreen(r, g, b int) bool   { return g > 90 && g > r+40 && g > b+40 }
func isTinted(r, g, b int) bool  { return g > r+12 && g > b+12 }
func isMagenta(r, g, b int) bool { return r > 60 && b > 60 && r > g+40 && b > g+40 }
func isWarm(r, g, b int) bool    { return r > 80 && r > b+50 }

// after lets a moving effect run its course before its picture counts.
func after(d time.Duration, check func(without, with image.Image) error) func(without, with image.Image) error {
	var start time.Time
	return func(without, with image.Image) error {
		if start.IsZero() {
			start = time.Now()
		}
		if time.Since(start) < d {
			return errors.New("the effect has not run long enough")
		}
		return check(without, with)
	}
}

var wholeSetting = image.Rect(0, 0, settingWidth, settingHeight)

// wantColour wants between low and high pixels of a colour in a region.
func wantColour(img image.Image, name string, region image.Rectangle, is func(r, g, b int) bool, low, high int) error {
	if n, _ := colourCount(img, region, is); n < low || n > high {
		return fmt.Errorf("%s: %d pixels, want %d to %d", name, n, low, high)
	}
	return nil
}

func litScene(nodes []scene.Node, change func(*scene.Props)) scene.Props {
	p := scene.Props{
		Background: "#101418",
		Camera:     scene.PerspectiveCamera{Position: scene.Vec3(0, 1.5, 7), FOV: 50, Near: 0.1, Far: 60},
		Graph: scene.NewGraph(append([]scene.Node{
			scene.AmbientLight{ID: "amb", Color: "#ffffff", Intensity: 0.5},
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.4, Direction: scene.Vec3(-0.6, -0.6, -0.5)},
		}, nodes...)...),
	}
	if change != nil {
		change(&p)
	}
	return p
}

// synthScene is a turned cube dressed with the textures of one recipe.
func synthScene(config scene.ElioSynthConfig, dressed bool) scene.Props {
	return metalSynthScene(config, dressed, 0)
}

func metalSynthScene(config scene.ElioSynthConfig, dressed bool, metalness float64) scene.Props {
	material := scene.StandardMaterial{Color: "#ffffff", Roughness: 1, Metalness: metalness}
	if metalness > 0 {
		material.Roughness = 0.1
	}
	if dressed {
		material.Texture = scene.SynthTexture("cells")
	}
	config.Enabled = true
	return litScene([]scene.Node{scene.Mesh{ID: "cube", Geometry: scene.CubeGeometry{Size: 3}, Position: scene.Vec3(0, 1.5, 0), Rotation: scene.Rotate(0.4, 0.6, 0), Material: material}},
		func(p *scene.Props) { p.Environment.ElioSynth = &config })
}

func cellRecipe() synth.Recipe {
	return synth.Recipe{
		Version: synth.RecipeSchemaVersion, Name: "cells", Resolution: [2]int{256, 256}, Tileable: true,
		Nodes: []synth.Node{
			{ID: "height", Op: synth.OpVoronoi, Scale: 5, Jitter: 0.8},
			{ID: "colour", Op: synth.OpColorRamp, Inputs: []string{"height"}, Stops: []synth.ColorStop{
				{Pos: 0.15, Color: [4]float32{0.9, 0.1, 0.05, 1}}, {Pos: 0.6, Color: [4]float32{0.95, 0.8, 0.1, 1}},
			}},
		},
		Outputs: synth.OutputsSpec{HeightNode: "height", AlbedoNode: "colour", NormalStrength: 12, AOStrength: 3, AORadius: 0.05},
	}
}

// vfxScene is a green particle fountain, with a box that always shows.
func vfxScene(change func(*scene.ElioVFXConfig), nodes ...scene.Node) scene.Props {
	config := &scene.ElioVFXConfig{Enabled: true, MaxParticles: 2048, Rate: 500, Radius: 0.3, Position: scene.Vec3(0, 2.4, 0), Color: "#00ff00"}
	if change != nil {
		change(config)
	}
	nodes = append(nodes, scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.4}, Position: scene.Vec3(-3.4, 3.6, 0), Material: scene.FlatMaterial{Color: "#8899aa"}})
	return litScene(nodes, func(p *scene.Props) { p.Environment.ElioVFX = config })
}

// wallScene blows the fountain at a wall that faces the camera. Without a
// collision setting the particles go behind it before they have risen far.
func wallScene(change func(*scene.ElioVFXConfig)) scene.Props {
	return vfxScene(func(c *scene.ElioVFXConfig) {
		c.Position, c.Gravity = scene.Vec3(0, 0.6, 0.8), scene.Vec3(0, scene.Zero, -10)
		if change != nil {
			change(c)
		}
	}, scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 6, Height: 6, Depth: 0.4}, Position: scene.Vec3(0, 1.5, -0.2), Material: scene.StandardMaterial{Color: "#404858", Roughness: 1}})
}

// decalScene projects a magenta decal onto a ball from the front right.
func decalScene(material scene.DecalMaterial, position scene.Vector3, normal scene.Vector3, size scene.Vector3) scene.Props {
	material.Name, material.Color = "paint", "#ff00ff"
	return litScene([]scene.Node{scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1.6, Segments: 48}, Position: scene.Vec3(0, 1.5, 0), Material: scene.StandardMaterial{Color: "#c0c0c0", Roughness: 0.9}}},
		func(p *scene.Props) {
			p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Decals{
				Materials: []scene.DecalMaterial{material},
				Items:     []scene.ProjectedDecal{{Material: "paint", Position: position, Normal: normal, Size: size}},
			}}}
		})
}

// particleScene holds still particles, so two pictures of it can be compared.
func particleScene(scatter, soft float64) scene.Props {
	emitter := scene.ParticleEmitter{Kind: "sphere", Position: scene.Vec3(0, 1.5, 0), Radius: 0.4, Lifetime: 1000, Scatter: scatter}
	return litScene([]scene.Node{
		scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.4}, Position: scene.Vec3(-3.4, 3.6, 0), Material: scene.FlatMaterial{Color: "#8899aa"}},
		scene.ComputeParticles{ID: "dots", Count: 24, Emitter: emitter,
			Material: scene.ParticleMaterial{Color: "#00ff00", ColorEnd: "#00ff00", Size: 8, SizeEnd: 8, Opacity: 1, OpacityEnd: 1, SoftDistance: soft}},
	}, nil)
}

func TestScene3DEffectSettings(t *testing.T) {
	recipe := cellRecipe()
	encoded, err := synth.EncodeBinary(&recipe)
	if err != nil {
		t.Fatal(err)
	}
	recipes := []any{recipe}
	plain := recipe
	plain.Resolution = [2]int{}
	warm := func(low int) func(without, with image.Image) error {
		return func(without, with image.Image) error {
			if err := wantColour(without, "undressed cube", wholeSetting, isWarm, 0, 50); err != nil {
				return err
			}
			return wantColour(with, "recipe colours", wholeSetting, isWarm, low, 1<<20)
		}
	}
	all := scene.ElioSynthConfig{Recipes: recipes, GenerateMips: true}
	with := func(change func(*scene.ElioSynthConfig)) scene.ElioSynthConfig {
		c := all
		change(&c)
		return c
	}
	webgpu := []string{"webgpu"}
	const run = 3 * time.Second
	floor := 1.1
	high := image.Rect(0, 0, settingWidth, 40)
	onWall := func(_, with image.Image) error {
		return wantColour(with, "particles that stay in front of the wall", high, isGreen, 100, 1<<20)
	}
	decalAt, facing, box := scene.Vec3(1.1, 1.5, 1.1), scene.Vec3(math.Sqrt2/2, 0, math.Sqrt2/2), scene.Vec3(2.4, 2.4, 2.4)

	runSettingCases(t, []settingCase{
		// Elio Synth: both backends.
		{name: "synth-recipe", without: synthScene(all, false), with: synthScene(all, true), check: warm(3000)},
		{name: "synth-binary-recipe", without: synthScene(all, false), with: synthScene(with(func(c *scene.ElioSynthConfig) { c.Recipes = []any{encoded} }), true), check: warm(3000)},
		{name: "synth-float", without: synthScene(all, false), with: synthScene(with(func(c *scene.ElioSynthConfig) { c.Format = "rgba16float" }), true), check: warm(3000)},
		{name: "synth-normal-map", without: synthScene(all, true), with: synthScene(with(func(c *scene.ElioSynthConfig) { c.NormalMap = true }), true), check: changesPixels(1000, 12)},
		// The recipe is not a metal, so its map turns the metal cube back into one that scatters light.
		{name: "synth-orm-map", without: metalSynthScene(all, true, 1), with: metalSynthScene(with(func(c *scene.ElioSynthConfig) { c.ORMMap = true }), true, 1), check: changesPixels(1000, 12)},
		{name: "synth-resolution", without: synthScene(with(func(c *scene.ElioSynthConfig) { c.Recipes = []any{plain} }), true),
			with: synthScene(with(func(c *scene.ElioSynthConfig) { c.Recipes, c.Resolution = []any{plain}, 16 }), true), check: changesPixels(1000, 20)},

		// Elio VFX: compute shaders, so WebGPU only.
		{name: "vfx-fountain", backends: webgpu, moving: true, without: vfxScene(func(c *scene.ElioVFXConfig) { c.Enabled = false }), with: vfxScene(nil),
			check: after(run, func(_, with image.Image) error {
				return wantColour(with, "particles", wholeSetting, isGreen, 500, 1<<20)
			})},
		{name: "vfx-position", backends: webgpu, moving: true, without: vfxScene(nil), with: vfxScene(func(c *scene.ElioVFXConfig) { c.Position.X = -2 }),
			check: after(run, func(_, with image.Image) error {
				n, x := colourCount(with, wholeSetting, isGreen)
				if n < 500 || x > 110 {
					return fmt.Errorf("%d particle pixels around x=%d, want 500 or more left of 110", n, x)
				}
				return nil
			})},
		{name: "vfx-no-gravity", backends: webgpu, moving: true, without: vfxScene(nil), with: vfxScene(func(c *scene.ElioVFXConfig) { c.Gravity.Y = scene.Zero }),
			check: after(run, func(_, with image.Image) error {
				if err := wantColour(with, "particles high up", image.Rect(0, 0, settingWidth, 40), isGreen, 100, 1<<20); err != nil {
					return err
				}
				return wantColour(with, "particles that fell", image.Rect(0, 150, settingWidth, settingHeight), isGreen, 0, 0)
			})},
		{name: "vfx-floor", backends: webgpu, moving: true, without: vfxScene(nil), with: vfxScene(func(c *scene.ElioVFXConfig) { c.Floor = &floor }),
			check: after(run, func(_, with image.Image) error {
				if err := wantColour(with, "particles on the floor", image.Rect(0, 128, settingWidth, 148), isGreen, 100, 1<<20); err != nil {
					return err
				}
				return wantColour(with, "particles under the floor", image.Rect(0, 156, settingWidth, settingHeight), isGreen, 0, 0)
			})},
		{name: "vfx-depth-collision", backends: webgpu, moving: true, without: wallScene(nil), with: wallScene(func(c *scene.ElioVFXConfig) { c.DepthCollision = true }),
			check: after(run, onWall)},
		{name: "vfx-sdf-collision", backends: webgpu, moving: true, without: wallScene(nil), with: wallScene(func(c *scene.ElioVFXConfig) { c.SDFCollision = true }),
			check: after(run, onWall)},
		{name: "vfx-ribbons", backends: webgpu, moving: true, without: vfxScene(func(c *scene.ElioVFXConfig) { c.Rate = 60 }),
			with:  vfxScene(func(c *scene.ElioVFXConfig) { c.Rate, c.RibbonTrails = 60, true }),
			check: after(run, func(_, with image.Image) error { return wantColour(with, "trails", wholeSetting, isGreen, 2000, 1<<20) })},
		{name: "vfx-cloth", backends: webgpu, moving: true, without: vfxScene(nil), with: vfxScene(func(c *scene.ElioVFXConfig) {
			c.XPBDCloth, c.Cloth = true, scene.ElioCloth{Position: scene.Vec3(2.2, 3, 0), Width: 1.6, Height: 1.6, Color: "#ff00ff"}
		}), check: after(run, func(_, with image.Image) error {
			n, x := colourCount(with, wholeSetting, isMagenta)
			if n < 1500 || x < 190 {
				return fmt.Errorf("%d cloth pixels around x=%d, want 1500 or more right of 190", n, x)
			}
			return nil
		})},
		{name: "vfx-culling", backends: webgpu, moving: true, without: vfxScene(func(c *scene.ElioVFXConfig) { c.Enabled = false }),
			with: vfxScene(func(c *scene.ElioVFXConfig) { c.IndirectCulling = true }),
			check: after(run, func(_, with image.Image) error {
				return wantColour(with, "particles", wholeSetting, isGreen, 500, 1<<20)
			})},

		// Particle systems, both backends.
		{name: "particle-scatter", without: particleScene(0, 0), with: particleScene(8, 0),
			check: func(without, with image.Image) error {
				outside := image.Rect(0, 0, 110, settingHeight)
				if err := wantColour(without, "births outside the sphere", outside, isGreen, 0, 0); err != nil {
					return err
				}
				return wantColour(with, "scattered births", outside, isGreen, 50, 1<<20)
			}},
		// With nothing behind them, soft particles are the plain squares: no
		// halo adds tinted pixels around them.
		{name: "particle-soft-distance", without: particleScene(8, 0), with: particleScene(8, 0.5),
			check: func(_, with image.Image) error {
				if err := wantColour(with, "soft particles", wholeSetting, isGreen, 900, 1700); err != nil {
					return err
				}
				return wantColour(with, "green tint", wholeSetting, isTinted, 900, 1700)
			}},

		// Decals: the surface turns away from the projection, not from the camera.
		{name: "decal-angle-fade", without: decalScene(scene.DecalMaterial{}, decalAt, facing, box),
			with: decalScene(scene.DecalMaterial{AngleFadeStart: 15, AngleFadeEnd: 25}, decalAt, facing, box),
			check: func(without, with image.Image) error {
				a, _ := colourCount(without, wholeSetting, isMagenta)
				b, x := colourCount(with, wholeSetting, isMagenta)
				if b < 200 || b > a/2 || x < 160 {
					return fmt.Errorf("magenta pixels: %d without the fade, %d around x=%d with it; want under half, right of center", a, b, x)
				}
				return nil
			}},
		// The ball's front sits at the very edge of a thin box.
		{name: "decal-hard-edge", without: decalScene(scene.DecalMaterial{EdgeFade: 0.015}, scene.Vec3(0, 1.5, 1.6-0.297), scene.Vec3(0, 0, 1), scene.Vec3(2, 2, 0.6)),
			with:  decalScene(scene.DecalMaterial{EdgeFade: scene.Zero}, scene.Vec3(0, 1.5, 1.6-0.297), scene.Vec3(0, 0, 1), scene.Vec3(2, 2, 0.6)),
			check: changesPixels(100, 20)},
	})
}

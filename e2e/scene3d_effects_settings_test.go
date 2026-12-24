//go:build e2e

package e2e

import (
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"math"
	"strings"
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
func isMagenta(r, g, b int) bool { return r > 60 && b > 60 && r > g+40 && b > g+40 }
func isWarm(r, g, b int) bool    { return r > 80 && r > b+50 }

// isLit is any pixel that is not the background of litScene.
func isLit(r, g, b int) bool { return r > 30 || g > 35 || b > 40 }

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

// besideMarker leaves out the box that fills the left of a particle scene.
var besideMarker = image.Rect(80, 0, settingWidth, settingHeight)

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

// particleSystem is one compute particle system with a box that always shows.
func particleSystem(emitter scene.ParticleEmitter, soft float64, colour string) scene.Props {
	return litScene([]scene.Node{
		scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.4}, Position: scene.Vec3(-3.4, 3.6, 0), Material: scene.FlatMaterial{Color: "#8899aa"}},
		scene.ComputeParticles{ID: "dots", Count: 24, Emitter: emitter,
			Material: scene.ParticleMaterial{Color: colour, ColorEnd: colour, Size: 8, SizeEnd: 8, Opacity: 1, OpacityEnd: 1, SoftDistance: soft}},
	}, nil)
}

// stillLife is a lifetime, in seconds, for particles that hold still: they have
// all faded in after half a second, and none ends within half a minute.
const stillLife = 60

// particleScene holds still particles, so two pictures of it can be compared.
func particleScene(scatter, soft float64, colour string) scene.Props {
	return particleSystem(scene.ParticleEmitter{Kind: "sphere", Position: scene.Vec3(0, 1.5, 0), Radius: 0.4, Lifetime: stillLife, Scatter: scatter}, soft, colour)
}

// Soft sprites on WebGL2 need the post chain.
func postParticleScene(soft float64) scene.Props {
	p := particleScene(8, soft, "#008000")
	p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.ColorGrade{}}}
	return p
}

// bloomingParticles is an authored particle shader that draws a dim green
// square. Its specular fragment also sends a bright light to the bloom; a
// broken one does not compile.
func bloomingParticles(specular, broken bool) scene.Props {
	const glsl = "#version 300 es\nprecision highp float;\nlayout(location=0) out vec4 color;\n"
	material := &scene.CustomMaterial{
		VertexGLSL:   "#version 300 es\nvoid main(){ gl_Position = vec4(0.0, 0.0, 0.0, 1.0); gl_PointSize = 40.0; }",
		FragmentGLSL: glsl + "void main(){ color = vec4(0.0, 0.5, 0.0, 1.0); }",
		VertexWGSL: "@vertex fn vertexStorageMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {" +
			" var q = array<vec2f, 6>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0));" +
			" return vec4f(q[i] * vec2f(0.125, 0.167), 0.5, 1.0); }",
		FragmentWGSL: "@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(0.0, 0.5, 0.0, 1.0); }",
	}
	if specular {
		material.SpecularFragmentGLSL = glsl + "layout(location=1) out vec4 light;\nvoid main(){ color = vec4(0.0, 0.5, 0.0, 1.0); light = vec4(0.0, 4.0, 0.0, 1.0); }"
		material.SpecularFragmentWGSL = "struct Out { @location(0) color: vec4f, @location(1) light: vec4f };" +
			" @fragment fn fragmentMainSpecular() -> Out { return Out(vec4f(0.0, 0.5, 0.0, 1.0), vec4f(0.0, 4.0, 0.0, 1.0)); }"
	}
	if broken {
		material.SpecularFragmentGLSL = strings.ReplaceAll(material.SpecularFragmentGLSL, "4.0", "missing")
		material.SpecularFragmentWGSL = strings.ReplaceAll(material.SpecularFragmentWGSL, "4.0", "missing")
	}
	p := litScene([]scene.Node{
		scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.4}, Position: scene.Vec3(-3.4, 3.6, 0), Material: scene.StandardMaterial{Color: "#8899aa"}},
		scene.ComputeParticles{ID: "glow", Count: 1, Emitter: scene.ParticleEmitter{Kind: "sphere", Lifetime: 1000}, RenderMaterial: material},
	}, nil)
	p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Bloom{Source: scene.BloomSourceSpecular, Threshold: 0.5, Strength: 2, Radius: 24}}}
	return p
}

func onceScene() scene.Props {
	return particleSystem(scene.ParticleEmitter{Kind: "sphere", Position: scene.Vec3(0, 1.5, 0), Radius: 1, Lifetime: 0.4, Once: true}, 0, "#00ff00")
}

// spiralScene turns the spiral to face the camera, with its arms straight.
func spiralScene(arms int) scene.Props {
	return particleSystem(scene.ParticleEmitter{Kind: "spiral", Position: scene.Vec3(0, 1.5, 0), Rotation: scene.Rotate(math.Pi/2, 0, 0), Radius: 2, Arms: arms, Lifetime: stillLife}, 0, "#00ff00")
}

func ribbonScene(shown bool) scene.Props {
	nodes := []scene.Node{scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.4}, Position: scene.Vec3(-3.4, 3.6, 0), Material: scene.FlatMaterial{Color: "#8899aa"}}}
	if shown {
		nodes = append(nodes, scene.Ribbon{Points: []scene.Vector3{scene.Vec3(-2, 1.5, 0), scene.Vec3(2, 1.5, 0)}, Color: "#00ff00", HeadWidth: 0.4, TailWidth: 0.4, HeadAlpha: 1, TailAlpha: 1})
	}
	return litScene(nodes, nil)
}

func isTinted(r, g, b int) bool      { return g > r+12 && g > b+12 }
func isBrightGreen(r, g, b int) bool { return g > 180 && g > r+40 && g > b+40 }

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
		{name: "particle-scatter", without: particleScene(0, 0, "#00ff00"), with: particleScene(8, 0, "#00ff00"),
			check: func(without, with image.Image) error {
				outside := image.Rect(0, 0, 110, settingHeight)
				if err := wantColour(without, "births outside the sphere", outside, isGreen, 0, 0); err != nil {
					return err
				}
				return wantColour(with, "scattered births", outside, isGreen, 50, 1<<20)
			}},
		// With nothing behind them, soft particles are the plain squares: not
		// shrunk to round blobs and not brightened.
		{name: "particle-once", moving: true, without: particleScene(8, 0, "#00ff00"), with: onceScene(),
			started: func(without image.Image) error {
				return wantColour(without, "a running system", besideMarker, isLit, 100, 1<<20)
			},
			check: after(3*time.Second, func(_, with image.Image) error {
				return wantColour(with, "what a finished burst leaves", besideMarker, isLit, 0, 0)
			})},
		{name: "particle-odd-arms", moving: true, without: spiralScene(2), with: spiralScene(3),
			started: func(without image.Image) error {
				return wantColour(without, "two arms", wholeSetting, isGreen, 500, 1<<20)
			},
			check: func(without, with image.Image) error {
				above := image.Rect(0, 0, settingWidth, 95)
				if err := wantColour(without, "two arms above their line", above, isGreen, 0, 0); err != nil {
					return err
				}
				if err := wantColour(with, "three arms", wholeSetting, isGreen, 500, 1<<20); err != nil {
					return err
				}
				return wantColour(with, "the third arm", above, isGreen, 100, 1<<20)
			}},
		{name: "ribbon-without-id", without: ribbonScene(false), with: ribbonScene(true),
			check: func(_, with image.Image) error {
				return wantColour(with, "the ribbon", wholeSetting, isGreen, 500, 1<<20)
			}},
		{name: "particle-soft-distance", moving: true, without: postParticleScene(0), with: postParticleScene(0.5),
			started: func(without image.Image) error {
				return wantColour(without, "hard particles", wholeSetting, isGreen, 1100, 1900)
			},
			check: after(2*time.Second, func(_, with image.Image) error {
				if err := wantColour(with, "soft particles", wholeSetting, isGreen, 1100, 1900); err != nil {
					return err
				}
				return wantColour(with, "brightened pixels", wholeSetting, isBrightGreen, 0, 0)
			})},

		{name: "particle-specular-fragment", moving: true, without: bloomingParticles(false, false), with: bloomingParticles(true, false),
			check: after(2*time.Second, func(_, with image.Image) error {
				return wantColour(with, "the bloom around the square", image.Rect(100, 60, 135, 180), isTinted, 200, 1<<20)
			})},

		{name: "particle-broken-specular-fragment", moving: true, without: bloomingParticles(false, false), with: bloomingParticles(true, true),
			check: after(2*time.Second, func(_, with image.Image) error {
				return wantColour(with, "the particle without its bloom", image.Rect(135, 95, 185, 145), isGreen, 500, 1<<20)
			})},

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

// A recipe edited on a live scene gets new textures. The renderer must take
// them before the old ones are destroyed.
func TestScene3DEffectSettingsLiveRecipe(t *testing.T) {
	cube := func(colour [4]float32) scene.Props {
		recipe := cellRecipe()
		recipe.Nodes[1].Stops = []synth.ColorStop{{Pos: 0, Color: colour}, {Pos: 1, Color: colour}}
		return synthScene(scene.ElioSynthConfig{Recipes: []any{recipe}, GenerateMips: true}, true)
	}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			s := openSettingStudio(t, backend)
			s.mount(t, cube([4]float32{0.9, 0.1, 0.05, 1}))
			shows := func(name string, is func(r, g, b int) bool) {
				t.Helper()
				picture, err := s.settled(t, false, func(img image.Image) error { return wantColour(img, name, wholeSetting, is, 3000, 1<<20) })
				s.keep(t, "live-recipe-"+name, picture)
				if err != nil {
					t.Fatalf("%v; console: %s", err, s.browser.Console())
				}
			}
			shows("red", isWarm)
			for _, next := range []struct {
				name   string
				colour [4]float32
				is     func(r, g, b int) bool
			}{{"green", [4]float32{0.05, 0.8, 0.1, 1}, isGreen}, {"magenta", [4]float32{0.8, 0.05, 0.8, 1}, isMagenta}, {"green-again", [4]float32{0.05, 0.8, 0.1, 1}, isGreen}} {
				command, err := json.Marshal([]scene.Command{scene.SetSceneEnvironmentCommand(cube(next.colour).SceneIR().Environment)})
				if err != nil {
					t.Fatal(err)
				}
				var done bool
				s.browser.eval(t, fmt.Sprintf(`(async () => { await document.getElementById("setting").__gosxScene3DHandle.applyCommands(%s); return true; })()`, command), &done)
				shows(next.name, next.is)
			}
			if console := s.browser.Console(); strings.Contains(console, "destroyed") || strings.Contains(console, "Invalid") {
				t.Fatalf("the renderer used a texture it had given up: %s", console)
			}
			if errs := s.browser.PageErrors(); len(errs) > 0 {
				t.Fatalf("page errors: %v", errs)
			}
		})
	}
}

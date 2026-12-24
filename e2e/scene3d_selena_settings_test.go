//go:build e2e

package e2e

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/shadergraph"
)

const selenaSettingSource = `material Clay {
    param tint : color = rgb(0.8, 0.8, 0.8)
    surface(geo) -> Surface {
        return pbr(tint, 0.8, 0.0)
    }
}
material Metal {
    param tint : color = rgb(0.8, 0.8, 0.8)
    surface(geo) -> Surface {
        return pbr(tint, 0.3, 1.0)
    }
}
material Glass {
    param tint : color = rgb(0.8, 0.8, 0.8)
    surface(geo) -> Surface {
        return withTransmission(pbr(tint, 0.05, 0.0), 0.95)
    }
}
material Cloth {
    param tint : color = rgb(0.15, 0.15, 0.15)
    surface(geo) -> Surface {
        return withSheen(pbr(tint, 0.6, 0.0), 1.0)
    }
}
material Flat {
    param tint : color = rgb(0.1, 0.8, 0.2)
    surface(geo) -> color {
        return tint
    }
}
material Decal {
    param decal : texture2d
    surface(geo) -> color {
        return sample(decal, geo.uv).rgb
    }
}
`

// solidTexture is a small one-colour PNG as a data URL.
func solidTexture(t *testing.T, c color.NRGBA) string {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	for i := 0; i < 16; i++ {
		img.SetNRGBA(i%4, i/4, c)
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(data.Bytes())
}

// selenaStage is a lit sphere or cube in the middle, a white marker that always
// shows, and whatever the case adds.
func selenaStage(material scene.Material, change func(*scene.Props), extra ...scene.Node) scene.Props {
	nodes := []scene.Node{
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: -0.4, Y: -0.5, Z: -0.75}},
		scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.3}, Material: scene.FlatMaterial{Color: "#ffffff"}, Position: scene.Vec3(-2, 1.3, 0)},
	}
	if material != nil {
		nodes = append(nodes, scene.Mesh{ID: "subject", Geometry: scene.SphereGeometry{Radius: 1, Segments: 32}, Material: material})
	}
	p := scene.Props{
		Background:  "#202020",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 50},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.4},
		Graph:       scene.NewGraph(append(nodes, extra...)...),
	}
	if change != nil {
		change(&p)
	}
	return p
}

// pixelIs wants the channels of the pixel in the picture with the setting to
// satisfy want.
func pixelIs(x, y int, what string, want func(c [3]int) bool) func(image.Image, image.Image) error {
	return func(without, with image.Image) error {
		if c := pixel8(with, x, y); !want(c) {
			return fmt.Errorf("pixel %d,%d is %v (without the setting %v), want %s", x, y, c, pixel8(without, x, y), what)
		}
		return nil
	}
}

func greenPixel(c [3]int) bool { return c[1] > 90 && c[1] > 2*c[0] && c[1] > 2*c[2] }
func redPixel(c [3]int) bool   { return c[0] > 90 && c[0] > 2*c[1] && c[0] > 2*c[2] }

func TestScene3DSelenaSettings(t *testing.T) {
	surface := func(name string, change func(*scene.SelenaSurfaceV3Options)) scene.Material {
		t.Helper()
		opts := scene.SelenaSurfaceV3Options{}
		opts.Material = name
		if change != nil {
			change(&opts)
		}
		m, _, err := scene.CompileSelenaSurfaceV3([]byte(selenaSettingSource), opts)
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	mesh := func(opts scene.SelenaMaterialOptions) scene.Material {
		t.Helper()
		m, _, err := scene.CompileSelenaMaterial([]byte(selenaSettingSource), opts)
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	// The plain surface path, with the standard state a surface takes.
	plainSurface := func(name string, standard scene.StandardMaterial) scene.Material {
		t.Helper()
		return mesh(scene.SelenaMaterialOptions{Material: name, Standard: standard})
	}
	grey := scene.StandardMaterial{Color: "#808080", Roughness: 0.6}
	hooks := func(standard scene.StandardMaterial) scene.CustomMaterial {
		return scene.CustomMaterial{
			StandardMaterial: standard,
			VertexGLSL:       "position.y *= amount;",
			VertexWGSL:       "position.y *= amount;",
			FragmentGLSL:     "color = vec3(0.0, color.g + material, 0.0);",
			FragmentWGSL:     "color = vec3f(0.0, color.g + material, 0.0);",
			// The WebGPU module has a global of this name too.
			Uniforms: map[string]any{"amount": 0.4, "material": 0.5},
		}
	}
	plain := hooks(scene.StandardMaterial{Color: "#000000", Emissive: 1})
	plain.VertexGLSL, plain.VertexWGSL, plain.Uniforms = "", "", nil
	plain.FragmentGLSL, plain.FragmentWGSL = "color.r += 0.0;", "color.r += 0.0;"
	glowing := plain
	glowing.EmissiveColor = &[3]float64{0, 1, 0}
	rimmed := hooks(grey)
	rimmed.VertexGLSL, rimmed.VertexWGSL, rimmed.Uniforms = "", "", nil
	rimmed.FragmentGLSL, rimmed.FragmentWGSL = "color.r += 0.0;", "color.r += 0.0;"

	red := solidTexture(t, color.NRGBA{R: 230, A: 255})
	half := solidTexture(t, color.NRGBA{R: 128, G: 128, B: 128, A: 255})
	detail := &scene.Detail{Ground: &scene.DetailLayer{Albedo: red, Scale: 1, AlbedoMix: 1}, Steep: &scene.DetailLayer{Albedo: red, Scale: 1, AlbedoMix: 1}}

	wire := hooks(grey)
	wire.VertexGLSL, wire.VertexWGSL, wire.Uniforms = "", "", nil
	wire.FragmentGLSL = "color = vec3(0.0, color.g + 0.5, 0.0);"
	wire.FragmentWGSL = "color = vec3f(0.0, color.g + 0.5, 0.0);"
	framed := wire
	framed.Wireframe = scene.Bool(true)

	backdrop := scene.Mesh{ID: "backdrop", Geometry: scene.BoxGeometry{Width: 4, Height: 3, Depth: 0.1}, Material: scene.StandardMaterial{Color: "#000000", Emissive: 1, EmissiveColor: &[3]float64{1, 0, 0}}, Position: scene.Vec3(0, 0, -2)}
	glassy := func(p *scene.Props) {
		p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.WBOIT{}}}
	}
	see := 0.6
	blended := mesh(scene.SelenaMaterialOptions{Material: "Flat", Standard: scene.StandardMaterial{BlendMode: scene.BlendAlpha, Opacity: &see}})
	decal := func(space scene.TextureColorSpace) scene.Material {
		return mesh(scene.SelenaMaterialOptions{Material: "Decal", Uniforms: map[string]any{"decal": scene.SelenaTexture{URL: half, ColorSpace: space}}})
	}
	overridden := func(value float64) scene.Material {
		return surface("Clay", func(s *scene.SelenaSurfaceV3Options) {
			id := uint32(7)
			s.Overrides = []shadergraph.OverrideSpec{{Name: "gosxGreen", Type: "f32", Default: 0, ID: &id}}
			s.OverrideValues = map[string]any{"gosxGreen": value}
			s.Hooks = map[string]string{
				"fragSurfaceOverride.glsl": "s.baseColor = mix(s.baseColor, vec3(0.0, 1.0, 0.0), gosxGreen);",
				"fragSurfaceOverride.wgsl": "s.baseColor = mix(s.baseColor, vec3<f32>(0.0, 1.0, 0.0), gosxGreen);",
			}
		})
	}
	gtao := func(p *scene.Props) {
		p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.GTAO{Intensity: 2, Radius: 12}}}
	}
	wall := scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 6, Height: 4, Depth: 0.1}, Material: grey, Position: scene.Vec3(0, 0, -1)}
	// The standard twin of Clay: its linear tint 0.8 is #e7e7e7.
	clay := scene.StandardMaterial{Color: "#e7e7e7", Roughness: 0.8}

	moved := surface("Clay", func(s *scene.SelenaSurfaceV3Options) {
		s.Displace = &scene.SelenaVertexDisplacement{
			GLSL: "vec3 selenaDisplace(vec3 p, vec3 n, vec2 uv, float t) { return p + vec3(1.2, 0.0, 0.0); }",
			WGSL: "fn selenaDisplace(p: vec3<f32>, n: vec3<f32>, uv: vec2<f32>, t: f32) -> vec3<f32> { return p + vec3<f32>(1.2, 0.0, 0.0); }",
		}
	})
	gpuDriven := func(material scene.Material) scene.Props {
		return selenaStage(nil, func(p *scene.Props) { p.GPUDriven = &scene.GPUDriven{} },
			scene.InstancedMesh{ID: "subject", Count: 1, Geometry: scene.CubeGeometry{Size: 1.4}, Material: material, Positions: []scene.Vector3{{}}})
	}

	sheen := func(colorMap string) scene.StandardMaterial {
		return scene.StandardMaterial{SheenColor: &[3]float64{1, 1, 1}, SheenRoughness: scene.Float(0.4), SheenColorMap: colorMap}
	}

	instanced := func(material scene.Material) scene.Props {
		return selenaStage(nil, nil, scene.InstancedMesh{ID: "subject", Count: 1, Geometry: scene.CubeGeometry{Size: 1.4}, Material: material, Positions: []scene.Vector3{{}}})
	}

	runSettingCases(t, []settingCase{
		{name: "instanced-surface-detail", without: instanced(plainSurface("Clay", scene.StandardMaterial{})), with: instanced(plainSurface("Clay", scene.StandardMaterial{Detail: detail})),
			check: pixelIs(160, 120, "the red detail layer", redPixel)},
		{name: "gpu-driven-displacement", backends: []string{"webgpu"}, without: gpuDriven(surface("Clay", nil)), with: gpuDriven(moved),
			check: pixelIs(245, 120, "the displaced instance", func(c [3]int) bool { return c[0] > 90 })},
		{name: "custom-standard-fields", without: selenaStage(plain, nil), with: selenaStage(glowing, nil),
			check: pixelIs(160, 120, "the green emissive color", greenPixel)},
		{name: "custom-wireframe", without: selenaStage(framed, nil), with: selenaStage(wire, nil),
			check: pixelIs(160, 120, "a filled green surface", greenPixel)},
		{name: "custom-wgsl-hooks", without: selenaStage(grey, nil), with: selenaStage(hooks(grey), nil),
			check: func(without, with image.Image) error {
				if err := pixelIs(160, 120, "green", greenPixel)(without, with); err != nil {
					return err
				}
				// The vertex hook squashes the sphere.
				return pixelIs(160, 70, "background above the squashed sphere", func(c [3]int) bool { return c[0] < 60 && c[1] < 60 })(without, with)
			}},
		{name: "custom-hooks-detail", without: selenaStage(rimmed, nil), with: selenaStage(func() scene.Material {
			m := rimmed
			m.Detail = detail
			return m
		}(), nil), check: pixelIs(160, 120, "the red detail layer", redPixel)},
		{name: "surface-detail", without: selenaStage(plainSurface("Clay", scene.StandardMaterial{}), nil), with: selenaStage(plainSurface("Clay", scene.StandardMaterial{Detail: detail}), nil),
			check: pixelIs(160, 120, "the red detail layer", redPixel)},
		{name: "surface-lobe-map", without: selenaStage(plainSurface("Cloth", sheen("")), nil), with: selenaStage(plainSurface("Cloth", sheen(red)), nil),
			check: changesPixels(400, 6)},
		{name: "surface-hooks", without: selenaStage(surface("Clay", nil), nil), with: selenaStage(surface("Clay", func(s *scene.SelenaSurfaceV3Options) {
			s.Hooks = map[string]string{
				"fragSurfaceOverride.glsl": "s.baseColor = vec3(0.0, 1.0, 0.0);",
				"fragSurfaceOverride.wgsl": "s.baseColor = vec3<f32>(0.0, 1.0, 0.0);",
				"vertDisplace":             "gosxPos.x += 1.2;",
			}
		}), nil), check: pixelIs(235, 120, "the moved green sphere", greenPixel)},
		{name: "surface-standard-emissive", without: selenaStage(plainSurface("Cloth", scene.StandardMaterial{}), nil),
			with:  selenaStage(plainSurface("Cloth", scene.StandardMaterial{Emissive: 2, EmissiveColor: &[3]float64{0, 1, 0}}), nil),
			check: pixelIs(160, 120, "the green glow", func(c [3]int) bool { return c[1] > c[0]+80 })},
		{name: "surface-override-by-id", without: selenaStage(overridden(0), nil), with: selenaStage(overridden(1), nil),
			check: pixelIs(160, 120, "green", greenPixel)},
		{name: "surface-transmission", without: selenaStage(plainSurface("Clay", scene.StandardMaterial{}), nil, backdrop), with: selenaStage(plainSurface("Glass", scene.StandardMaterial{}), nil, backdrop),
			check: pixelIs(160, 120, "the red backdrop through the glass", func(c [3]int) bool { return c[0] > c[1]+40 })},
		{name: "surface-hook-transmission", without: selenaStage(surface("Clay", nil), nil, backdrop), with: selenaStage(surface("Clay", func(s *scene.SelenaSurfaceV3Options) {
			s.Hooks = map[string]string{"fragSurfaceOverride": "s.transmission = 0.95; s.roughness = 0.05;"}
		}), nil, backdrop), check: pixelIs(160, 120, "the red backdrop through the sphere", func(c [3]int) bool { return c[0] > c[1]+40 })},
		// A metal's compiled record names one value for its clearcoat, sheen
		// and transmission; the standard setting must change only the first.
		{name: "surface-metal-clearcoat",
			without: selenaStage(scene.StandardMaterial{Color: "#e7e7e7", Roughness: 0.3, Metalness: 1, Clearcoat: 1}, nil, backdrop),
			with:    selenaStage(plainSurface("Metal", scene.StandardMaterial{Clearcoat: 1}), nil, backdrop),
			check: func(without, with image.Image) error {
				if n := differingPixels(without, with, 14); n > 600 {
					return fmt.Errorf("%d pixels differ from the standard metal with a clearcoat", n)
				}
				return nil
			}},
		{name: "surface-normals-for-gtao", backends: []string{"webgpu"},
			without: selenaStage(clay, gtao, wall),
			with:    selenaStage(plainSurface("Clay", scene.StandardMaterial{}), gtao, wall),
			check: func(without, with image.Image) error {
				// The same record as the standard material must shade the same.
				if n := differingPixels(without, with, 14); n > 600 {
					return fmt.Errorf("%d pixels differ from the standard material under GTAO", n)
				}
				return nil
			}},
		{name: "selena-mesh-in-wboit", backends: []string{"webgpu"},
			without: selenaStage(scene.StandardMaterial{Color: "#8080ff", BlendMode: scene.BlendAlpha, Opacity: &see}, glassy),
			with:    selenaStage(blended, glassy),
			check:   pixelIs(160, 120, "the green of the material", func(c [3]int) bool { return c[1] > c[0]+30 && c[1] > c[2]+30 })},
		{name: "texture-color-space", without: selenaStage(decal(scene.TextureColorSpaceLinear), nil), with: selenaStage(decal(scene.TextureColorSpaceSRGB), nil),
			check: func(without, with image.Image) error {
				if a, b := pixel8(without, 160, 120), pixel8(with, 160, 120); b[0] > a[0]-30 {
					return fmt.Errorf("the sRGB texture draws %v, the linear one %v: want it darker", b, a)
				}
				return nil
			}},
	})
}

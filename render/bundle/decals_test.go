//go:build !js || !wasm

package bundle

import (
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// decalWall is a grey wall that fills the view, with decals on its front at z = 0.
func decalWall(materials []scene.DecalMaterial, items ...scene.ProjectedDecal) engine.RenderBundle {
	wall := lookBox("wall", 0, 1, 0)
	wall.Transforms = []float64{20, 0, 0, 0, 0, 20, 0, 0, 0, 0, 1, 0, 0, 0, -0.5, 1}
	b := engine.RenderBundle{
		Background: "#000000", Camera: engine.RenderCamera{Z: 4, FOV: 1, Near: 0.1, Far: 50},
		Environment:     engine.RenderEnvironment{ToneMapping: "none", AmbientColor: "#ffffff", AmbientIntensity: 0.5},
		Materials:       []engine.RenderMaterial{{Kind: "flat", Color: "#c0c0c0"}},
		InstancedMeshes: []engine.RenderInstancedMesh{wall},
	}
	if materials != nil {
		b.PostEffects = []engine.RenderPostEffect{decalEffect(materials, items...)}
	}
	return b
}

func decalEffect(materials []scene.DecalMaterial, items ...scene.ProjectedDecal) engine.RenderPostEffect {
	effect := engine.RenderPostEffect{Kind: "decals"}
	index := map[string]int{}
	for i, m := range materials {
		index[m.Name] = i
		effect.Materials = append(effect.Materials, engine.RenderDecalMaterial{Name: m.Name, Albedo: m.Albedo, NormalMap: m.NormalMap,
			RoughnessMap: m.RoughnessMap, EmissiveMap: m.EmissiveMap, Columns: m.Columns, Rows: m.Rows, Color: m.Color, Roughness: m.Roughness,
			EmissiveColor: m.EmissiveColor, EmissiveIntensity: m.EmissiveIntensity, EdgeFade: m.EdgeFade, Blend: m.Blend})
	}
	for i, item := range items {
		if item.Normal == (scene.Vector3{}) {
			item.Normal = scene.Vec3(0, 0, 1)
		}
		record := item.Record(index[item.Material], float32(i))
		effect.Records = append(effect.Records, record[:]...)
	}
	return effect
}

// TestDecalsPaintTheNumbersOfTheBrowser compares single pixels with values that
// were worked out by hand.
func TestDecalsPaintTheNumbersOfTheBrowser(t *testing.T) {
	const size = 32
	center := func(b engine.RenderBundle) [3]uint8 {
		c := newTemporalRig(t, size, Config{}).frame(b).RGBAAt(size/2, size/2)
		return [3]uint8{c.R, c.G, c.B}
	}
	linear := func(v float64) float64 { return linearizeSRGB(v / 255) }
	byteOf := func(v float64) uint8 { return uint8(math.Round(min(v, 1) * 255)) }
	wall := center(decalWall(nil))
	sun := engine.RenderLight{Kind: "directional", Color: "#ffffff", Intensity: 0.8, DirectionY: -0.6, DirectionZ: -0.8}
	one := scene.ProjectedDecal{Material: "m"}
	for name, test := range map[string]struct {
		material scene.DecalMaterial
		item     scene.ProjectedDecal
		change   func(*engine.RenderBundle)
		want     [3]uint8
	}{
		"ambient": {scene.DecalMaterial{Color: "#ff8000"}, one, nil, [3]uint8{128, byteOf(linear(128) / 2), 0}},
		"tint": {scene.DecalMaterial{}, scene.ProjectedDecal{Material: "m", Tint: "#8080ff"}, nil,
			[3]uint8{byteOf(linear(128) / 2), byteOf(linear(128) / 2), 128}},
		"sun": {scene.DecalMaterial{Color: "#808080", Roughness: 1}, one, func(b *engine.RenderBundle) { b.Lights = []engine.RenderLight{sun} },
			[3]uint8{byteOf(linear(128) * (0.5 + 0.8*0.8)), byteOf(linear(128) * (0.5 + 0.8*0.8)), byteOf(linear(128) * (0.5 + 0.8*0.8))}},
		"glow": {scene.DecalMaterial{Color: "#000000", EmissiveColor: "#00ff00", EmissiveIntensity: 0.4}, one, nil, [3]uint8{0, 102, 0}},
		"half": {scene.DecalMaterial{Color: "#000000"}, scene.ProjectedDecal{Material: "m", Opacity: 0.5}, nil,
			[3]uint8{byteOf(float64(wall[0]) / 510), byteOf(float64(wall[1]) / 510), byteOf(float64(wall[2]) / 510)}},
		"multiply": {scene.DecalMaterial{Color: "#ff8000", Blend: "multiply"}, one, nil,
			[3]uint8{wall[0], byteOf(float64(wall[1]) / 255 * linear(128)), 0}},
		"facing away":  {scene.DecalMaterial{Color: "#ff0000"}, scene.ProjectedDecal{Material: "m", Normal: scene.Vec3(0, 0, -1)}, nil, wall},
		"beside it":    {scene.DecalMaterial{Color: "#ff0000"}, scene.ProjectedDecal{Material: "m", Position: scene.Vec3(0.7, 0, 0)}, nil, wall},
		"in front":     {scene.DecalMaterial{Color: "#ff0000"}, scene.ProjectedDecal{Material: "m", Position: scene.Vec3(0, 0, 0.7)}, nil, wall},
		"out of reach": {scene.DecalMaterial{Color: "#ff0000"}, one, func(b *engine.RenderBundle) { b.PostEffects[0].Params = map[string]float64{"maxDistance": 3} }, wall},
		"camera inside": {scene.DecalMaterial{Color: "#ff0000"}, scene.ProjectedDecal{Material: "m", Size: scene.Vec3(20, 20, 20)}, nil,
			[3]uint8{128, 0, 0}},
	} {
		test.material.Name = "m"
		b := decalWall([]scene.DecalMaterial{test.material}, test.item)
		if test.change != nil {
			test.change(&b)
		}
		if got := center(b); !near(got, test.want, 1) {
			t.Errorf("%s: the decal paints %v, want %v", name, got, test.want)
		}
	}
}

// TestDecalLayersAndCells checks which decal lands on top and which part of the image
// each shows.
func TestDecalLayersAndCells(t *testing.T) {
	const size = 32
	materials := []scene.DecalMaterial{{Name: "atlas", Albedo: "cells", Columns: 2, Rows: 2, EdgeFade: 0.001}, {Name: "blue", Color: "#0000ff"}}
	rig := newTemporalRig(t, size, Config{})
	cells := func(first [4]byte) {
		t.Helper()
		pixels := append(first[:], 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255)
		if err := rig.renderer.RegisterRGBATexture("cells", pixels, 2, 2); err != nil {
			t.Fatal(err)
		}
	}
	center := func(items ...scene.ProjectedDecal) [3]uint8 {
		c := rig.frame(decalWall(materials, items...)).RGBAAt(size/2, size/2)
		return [3]uint8{c.R, c.G, c.B}
	}
	cells([4]byte{255, 0, 0, 255})
	for frame, want := range [][3]uint8{{128, 0, 0}, {0, 128, 0}, {0, 0, 128}, {128, 128, 128}, {128, 0, 0}} {
		if got := center(scene.ProjectedDecal{Material: "atlas", Frame: frame}); !near(got, want, 1) {
			t.Errorf("frame %d shows %v, want %v", frame, got, want)
		}
	}
	red, blue := scene.ProjectedDecal{Material: "atlas"}, scene.ProjectedDecal{Material: "blue"}
	if got := center(red, blue); !near(got, [3]uint8{0, 0, 128}, 1) {
		t.Errorf("the later decal is not on top: %v", got)
	}
	red.Layer = 1
	if got := center(red, blue); !near(got, [3]uint8{128, 0, 0}, 1) {
		t.Errorf("the decal of the higher layer is not on top: %v", got)
	}
	cells([4]byte{255, 255, 0, 255})
	if got := center(red); !near(got, [3]uint8{128, 128, 0}, 1) {
		t.Errorf("after the texture was registered again the decal shows %v", got)
	}
}

func TestDecalResourcesFollowTheEffect(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(b engine.RenderBundle) (draws []fakeDraw) {
		t.Helper()
		if err := r.Frame(b, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
		for _, pass := range d.encoders[len(d.encoders)-1].passes {
			if pass.desc.Label == "bundle.decals" {
				draws = append(draws, pass.draws...)
			}
		}
		return draws
	}
	frame(decalWall(nil))
	if r.decalUniform != nil {
		t.Error("a frame without the effect builds its resources")
	}
	materials := []scene.DecalMaterial{{Name: "a"}, {Name: "b", Blend: "multiply"}}
	item := func(material string, x float64) scene.ProjectedDecal {
		return scene.ProjectedDecal{Material: material, Position: scene.Vec3(x, 0, 0)}
	}
	on := decalWall(materials, item("a", 0), item("a", 1), item("a", 300), item("b", 0), item("a", 0))
	// Neighbors with one material share a draw, and the one out of view is left out.
	draws := frame(on)
	if len(draws) != 3 || draws[0].instanceCount != 2 || draws[1].instanceCount != 1 || draws[1].firstInstance != 2 || draws[2].firstInstance != 3 {
		t.Errorf("draws = %+v", draws)
	}
	writes := func() (count int) {
		for _, write := range d.queue.writes {
			if write.buffer == r.decalBuffer || write.buffer == r.decalUniform || write.buffer == r.decalLooks[0].uniform {
				count++
			}
		}
		return count
	}
	buffers, groups, written := len(d.buffers), len(d.bindGroups), writes()
	frame(on)
	if len(d.buffers) != buffers || len(d.bindGroups) != groups || writes() != written {
		t.Error("a frame at rest makes or writes something")
	}
	off := decalWall(materials, item("a", 300))
	if draws := frame(off); len(draws) != 0 {
		t.Errorf("no decal is in view, but %d draws run", len(draws))
	}
	frame(decalWall(nil))
	if r.decalUniform != nil || r.decalBuffer != nil || r.decalPipelines[0] != nil || r.decalLooks != nil || r.decalRecords != nil {
		t.Error("the effect leaves resources behind")
	}
}

// TestDamagedDecalRecordsDrawNothing feeds records that no DecalPool writes.
func TestDamagedDecalRecordsDrawNothing(t *testing.T) {
	nan, inf := float32(math.NaN()), float32(math.Inf(1))
	good := scene.ProjectedDecal{}.Record(0, 0)
	materials := make([]engine.RenderDecalMaterial, 1)
	for name, change := range map[string]func(record []float32){
		"material -1": func(r []float32) { r[18] = -1 }, "material 1": func(r []float32) { r[18] = 1 },
		"material NaN": func(r []float32) { r[18] = nan }, "material Inf": func(r []float32) { r[18] = inf },
	} {
		record := good
		change(record[:])
		if boxes := sortedDecals(nil, record[:], materials); len(boxes) != 0 {
			t.Errorf("%s: %d decals", name, len(boxes))
		}
	}
	if boxes := sortedDecals(nil, good[:19], materials); len(boxes) != 0 {
		t.Errorf("a cut record makes %d decals", len(boxes))
	}
	for i := range 18 {
		for _, bad := range []float32{nan, inf, -inf, -1e30, 1e30} {
			record := good
			record[i] = bad
			boxes := sortedDecals(nil, record[:], materials)
			if len(boxes) != 1 {
				t.Fatalf("number %d as %g: %d decals", i, bad, len(boxes))
			}
			for _, v := range boxes[0].data {
				if math.IsNaN(float64(v)) {
					t.Errorf("number %d as %g makes a box of NaN", i, bad)
					break
				}
			}
		}
	}
}

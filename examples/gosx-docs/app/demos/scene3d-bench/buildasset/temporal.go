package main

import (
	"image"
	"image/color"
	"math"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/assetpipe/gltfedit"
)

func buildTemporalFixtures(out string) error {
	if err := os.MkdirAll(out, 0755); err != nil {
		return err
	}
	if err := writeTemporalFixture(filepath.Join(out, "wind-frond.glb"), true); err != nil {
		return err
	}
	return writeTemporalFixture(filepath.Join(out, "articulated-wing.glb"), false)
}

// Each part bends across two joints. The frond's cutout adds fine coverage at
// a different scale from the solid wing membranes and the wires in the scene.
func writeTemporalFixture(path string, foliage bool) error {
	m := newMuseumModel()
	base := -1
	albedo := [4]float64{.62, .33, .16, 1}
	if foliage {
		base = m.texture("pinnate leaf", frondMask(), true)
		albedo = [4]float64{1, 1, 1, 1}
	}
	material := m.material("deforming surface", albedo, .62, .07, base, -1)
	m.materials[material]["doubleSided"] = true
	if foliage {
		m.materials[material]["alphaMode"] = "MASK"
		m.materials[material]["alphaCutoff"] = .5
	}

	var mesh meshData
	var joints []int32
	var weights, binds []float64
	d := m.document
	zero := 0
	d.AddNode(gltfedit.Node{Name: "deforming surface", Mesh: &zero, Skin: &zero})
	root := d.AddNode(gltfedit.Node{Name: "root"})
	skin := gltfedit.Skin{Skeleton: &root, Joints: []int{root}}
	binds = append(binds, inverseTranslation(point{})...)
	clip := gltfedit.Animation{Name: "cycle"}
	var times []float64
	for i := range 25 {
		times = append(times, float64(i)/12)
	}
	input, err := d.AddAccessor(times, "SCALAR", gltfedit.ComponentFloat, false, 0)
	if err != nil {
		return err
	}
	for part := range 2 {
		side := float64(2*part - 1)
		start := len(mesh.uvs)
		at := func(v float64) point { return point{side * v * 1.28, v * .29, -.20 * v} }
		if foliage {
			at = func(v float64) point { return point{side * v * .29, v * 1.20, side * .24 * v * v} }
		}
		mesh.parametric(6, 18, [2]float64{1, 1}, func(u, v float64) point {
			p := at(v)
			if foliage {
				p.x += (u - .5) * .44
				p.z += .05 * math.Sin(u*math.Pi) * v
			} else {
				p.y += (u - .62) * (.31 + .43*math.Sin(math.Pi*v)) * (1 - .92*v*v)
				p.z += .12 * math.Sin(u*math.Pi) * (1 - v)
			}
			return p
		})
		first := int32(len(skin.Joints))
		for i := start; i < len(mesh.uvs); i += 2 {
			v := mesh.uvs[i+1]
			bone := min(2*v, 1)
			tip := max(2*v-1, 0)
			joints = append(joints, 0, first, first+1, 0)
			weights = append(weights, 1-bone, bone-tip, tip, 0)
		}
		parent := root
		previous := point{}
		for bone, distance := range []float64{.20, .58} {
			bind := at(distance)
			local := minus(bind, previous)
			joint := d.AddNode(gltfedit.Node{Translation: []float64{local.x, local.y, local.z}})
			d.Nodes[parent].Children = append(d.Nodes[parent].Children, joint)
			skin.Joints = append(skin.Joints, joint)
			binds = append(binds, inverseTranslation(bind)...)
			parent, previous = joint, bind
			var rotations []float64
			for _, t := range times {
				angle := .57 * math.Sin(math.Pi*t+float64(bone)*.65)
				if foliage {
					angle = .30*math.Sin(math.Pi*t+float64(bone+part)*.82) + .10*math.Sin(3*math.Pi*t)
				}
				s, c := math.Sincos(angle * .5)
				if foliage {
					rotations = append(rotations, .6*s, 0, .8*s, c)
				} else {
					rotations = append(rotations, 0, .6*side*s, .8*side*s, c)
				}
			}
			output, err := d.AddAccessor(rotations, "VEC4", gltfedit.ComponentFloat, false, 0)
			if err != nil {
				return err
			}
			clip.Channels = append(clip.Channels, gltfedit.AnimationChannel{Sampler: len(clip.Samplers),
				Target: gltfedit.AnimationTarget{Node: &joint, Path: "rotation"}})
			clip.Samplers = append(clip.Samplers, gltfedit.AnimationSampler{Input: input, Output: output, Interpolation: "LINEAR"})
		}
	}
	m.add(mesh, material)
	if m.err != nil {
		return m.err
	}
	j, err := d.AddAccessorInts(joints, "VEC4", gltfedit.ComponentUnsignedByte, false, gltfedit.TargetArrayBuffer)
	if err != nil {
		return err
	}
	w, err := d.AddAccessor(weights, "VEC4", gltfedit.ComponentFloat, false, gltfedit.TargetArrayBuffer)
	if err != nil {
		return err
	}
	b, err := d.AddAccessor(binds, "MAT4", gltfedit.ComponentFloat, false, 0)
	if err != nil {
		return err
	}
	m.primitives[0].Attributes["JOINTS_0"], m.primitives[0].Attributes["WEIGHTS_0"] = j, w
	skin.InverseBindMatrices = &b
	d.Meshes = []gltfedit.Mesh{{Primitives: m.primitives}}
	d.Skins = []gltfedit.Skin{skin}
	d.Animations = []gltfedit.Animation{clip}
	d.Scenes = []gltfedit.Scene{{Nodes: []int{zero, root}}}
	d.MarkScenesChanged()
	d.MarkSkinsChanged()
	d.MarkAnimationsChanged()
	for name, section := range map[string]any{"scene": 0, "images": m.images, "textures": m.textures, "materials": m.materials} {
		if err := d.SetSection(name, section); err != nil {
			return err
		}
	}
	data, err := d.WriteGLB()
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0644)
}

func inverseTranslation(p point) []float64 {
	return []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -p.x, -p.y, -p.z, 1}
}

func frondMask() image.Image {
	const size = 256
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	for y := range size {
		v := (float64(y) + .5) / size
		for x := range size {
			radial := math.Abs((float64(x)+.5)/size - .5)
			width := .46 * math.Sin(math.Pi*v) * (1 - .38*v)
			gaps := math.Abs(math.Sin(math.Pi * (13*v - 1.7*radial)))
			a := uint8(0)
			if radial < .014*(1-v)+.002 || radial < width && gaps < .53-.45*radial {
				a = 255
			}
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(83 + 52*v), G: uint8(104 + 32*v), B: 42, A: a})
		}
	}
	return img
}

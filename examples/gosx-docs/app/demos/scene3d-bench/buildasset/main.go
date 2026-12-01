// Build the desert museum meshes and their authored material maps.
package main

import (
	"bytes"
	"flag"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"log"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/assetpipe"
	"m31labs.dev/gosx/assetpipe/gltfedit"
)

func main() {
	output := flag.String("out", "", "directory for the desert museum assets")
	detail := flag.Bool("detail", false, "bake the StoneBands texture on WebGPU")
	compressDetail := flag.Bool("detail-bc7", false, "encode the baked StoneBands mips as BC7")
	temporal := flag.Bool("temporal-fixtures", false, "build the skinned temporal benchmark fixtures")
	compiler := flag.String("elio", "elio", "Elio compiler for the detail bake")
	bind := flag.String("bind", "127.0.0.1", "address for the detail bake's browser origin")
	flag.Parse()
	if *output == "" {
		log.Fatal("set -out to the museum asset directory")
	}
	if *temporal {
		if err := buildTemporalFixtures(*output); err != nil {
			log.Fatal(err)
		}
		return
	}
	if *detail {
		if err := buildTerrainDetail(*output, *compiler, *bind); err != nil {
			log.Fatal(err)
		}
	}
	if *compressDetail {
		if err := compressTerrainDetail(*output); err != nil {
			log.Fatal(err)
		}
	}
	if *detail || *compressDetail {
		return
	}
	if err := build(*output); err != nil {
		log.Fatal(err)
	}
}

func build(output string) error {
	work, err := os.MkdirTemp("", "gosx-museum-asset-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	sources := []struct {
		name  string
		model func() *museumModel
	}{
		{"desert-terrain", desertModel},
		{"museum-fossils", fossilModel},
	}
	inputs := make([]assetpipe.BuildInput, 0, len(sources))
	for _, source := range sources {
		path := filepath.Join(work, source.name+".glb")
		if err := source.model().write(path); err != nil {
			return err
		}
		inputs = append(inputs, assetpipe.BuildInput{Path: path, Name: source.name})
	}
	builtDir := filepath.Join(work, "built")
	manifest, err := assetpipe.BuildModels(assetpipe.BuildOptions{
		Models: inputs, OutputDir: builtDir, NoLOD: true, NoTextures: true, Meshopt: true,
		Budget: assetpipe.Budget{MaxTriangles: 18000, MaxTextureBytes: 4000000, MaxDrawCalls: 5},
	})
	if err != nil {
		return err
	}
	if len(manifest.Violations) != 0 {
		return fmt.Errorf("museum asset budget: %+v", manifest.Violations)
	}
	if err := os.MkdirAll(output, 0755); err != nil {
		return err
	}
	for _, model := range manifest.Models {
		if model.Meshopt == nil {
			return fmt.Errorf("%s has no meshopt streams: %v", model.URI, manifest.Warnings)
		}
		data, err := os.ReadFile(filepath.Join(builtDir, model.URI))
		if err != nil {
			return err
		}
		name := model.Name + ".glb"
		if err := os.WriteFile(filepath.Join(output, name), data, 0644); err != nil {
			return err
		}
		fmt.Printf("%s: %d triangles, %d compressed streams, %d bytes\n", name, model.Stats.Triangles, model.Meshopt.Views, len(data))
	}
	for _, asset := range []struct {
		name string
		img  image.Image
	}{
		{"sandstone.jpg", rockAlbedo(512, cutSandstone)},
		{"sandstone-normal.png", rockNormal(256, cutSandstone)},
	} {
		data, _, err := encodeImage(asset.img, filepath.Ext(asset.name) == ".png")
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(output, asset.name), data, 0644); err != nil {
			return err
		}
	}
	return buildLightingProbes(output)
}

type museumModel struct {
	document   *gltfedit.Document
	primitives []gltfedit.Primitive
	materials  []map[string]any
	images     []map[string]any
	textures   []map[string]any
	err        error
}

func newMuseumModel() *museumModel {
	return &museumModel{document: gltfedit.New("GoSX desert museum")}
}

func (m *museumModel) texture(name string, img image.Image, linear bool) int {
	if m.err != nil {
		return 0
	}
	data, mime, err := encodeImage(img, linear)
	if err != nil {
		m.err = err
		return 0
	}
	view := m.document.AddBufferView(data, 0)
	m.images = append(m.images, map[string]any{"name": name, "bufferView": view, "mimeType": mime})
	m.textures = append(m.textures, map[string]any{"source": len(m.images) - 1})
	return len(m.textures) - 1
}

func (m *museumModel) material(name string, albedo [4]float64, roughness, metalness float64, base, normal int) int {
	pbr := map[string]any{"baseColorFactor": albedo, "roughnessFactor": roughness, "metallicFactor": metalness}
	if base >= 0 {
		pbr["baseColorTexture"] = map[string]any{"index": base}
	}
	mat := map[string]any{"name": name, "pbrMetallicRoughness": pbr}
	if normal >= 0 {
		mat["normalTexture"] = map[string]any{"index": normal, "scale": .7}
	}
	m.materials = append(m.materials, mat)
	return len(m.materials) - 1
}

func (m *museumModel) add(mesh meshData, material int) {
	if m.err != nil {
		return
	}
	attributes := make(map[string]int, 3)
	for _, stream := range []struct {
		name, kind string
		values     []float64
	}{
		{"POSITION", "VEC3", mesh.positions}, {"NORMAL", "VEC3", mesh.normals}, {"TEXCOORD_0", "VEC2", mesh.uvs},
	} {
		index, err := m.document.AddAccessor(stream.values, stream.kind, gltfedit.ComponentFloat, false, gltfedit.TargetArrayBuffer)
		if err != nil {
			m.err = err
			return
		}
		attributes[stream.name] = index
	}
	indices, err := m.document.AddAccessorInts(mesh.indices, "SCALAR", gltfedit.ComponentUnsignedShort, false, gltfedit.TargetElementArrayBuffer)
	if err != nil {
		m.err = err
		return
	}
	m.primitives = append(m.primitives, gltfedit.Primitive{Attributes: attributes, Indices: &indices, Material: &material})
}

func (m *museumModel) write(path string) error {
	if m.err != nil {
		return m.err
	}
	zero := 0
	d := m.document
	d.Meshes = []gltfedit.Mesh{{Primitives: m.primitives}}
	d.AddNode(gltfedit.Node{Mesh: &zero})
	d.Scenes = []gltfedit.Scene{{Nodes: []int{0}}}
	d.MarkScenesChanged()
	for _, section := range []struct {
		name string
		data any
	}{
		{"scene", 0}, {"images", m.images}, {"textures", m.textures}, {"materials", m.materials},
	} {
		if err := d.SetSection(section.name, section.data); err != nil {
			return err
		}
	}
	data, err := d.WriteGLB()
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0644)
}

func encodeImage(img image.Image, lossless bool) ([]byte, string, error) {
	var data bytes.Buffer
	if lossless {
		err := png.Encode(&data, img)
		return data.Bytes(), "image/png", err
	}
	err := jpeg.Encode(&data, img, &jpeg.Options{Quality: 86})
	return data.Bytes(), "image/jpeg", err
}

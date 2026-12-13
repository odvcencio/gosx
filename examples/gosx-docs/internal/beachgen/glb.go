package beachgen

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
)

type embeddedImage struct {
	name string
	data []byte
	mime string // "image/png" when empty
}

type geometrySection struct {
	start, count int
	material     map[string]any
}

type binaryBuilder struct {
	data  []byte
	views []map[string]any
}

func (b *binaryBuilder) addView(data []byte, target int) int {
	for len(b.data)%4 != 0 {
		b.data = append(b.data, 0)
	}
	view := map[string]any{"buffer": 0, "byteOffset": len(b.data), "byteLength": len(data)}
	if target != 0 {
		view["target"] = target
	}
	b.views = append(b.views, view)
	b.data = append(b.data, data...)
	return len(b.views) - 1
}

// writeGLB packs a quantized mesh and optional embedded PNGs into a minimal
// glTF 2.0 binary container. Its output is stable for identical inputs.
func writeGLB(mesh *geometry, material map[string]any, images []embeddedImage, sections ...geometrySection) ([]byte, error) {
	if mesh == nil || len(mesh.positions)%3 != 0 || len(mesh.normals) != len(mesh.positions) || len(mesh.uvs)*3 != len(mesh.positions)*2 {
		return nil, fmt.Errorf("invalid mesh attribute lengths")
	}
	vertexCount := len(mesh.positions) / 3
	if vertexCount == 0 || vertexCount >= 65536 {
		return nil, fmt.Errorf("mesh has %d vertices; UNSIGNED_SHORT indices require fewer than 65,536", vertexCount)
	}
	for _, index := range mesh.indices {
		if int(index) >= vertexCount {
			return nil, fmt.Errorf("index %d exceeds %d vertices", index, vertexCount)
		}
	}
	var bin binaryBuilder
	imageRecords := make([]map[string]any, 0, len(images))
	textureRecords := make([]map[string]any, 0, len(images))
	for index, embedded := range images {
		view := bin.addView(embedded.data, 0)
		mime := embedded.mime
		if mime == "" {
			mime = "image/png"
		}
		imageRecords = append(imageRecords, map[string]any{"name": embedded.name, "bufferView": view, "mimeType": mime})
		textureRecords = append(textureRecords, map[string]any{"sampler": 0, "source": index})
	}
	positionBytes, positionScale, positionTranslation := encodePositions(mesh.positions)
	positionView := bin.addView(positionBytes, 34962)
	normalView := bin.addView(encodeNormals(mesh.normals), 34962)
	uvView := bin.addView(encodeUVs(mesh.uvs), 34962)
	indexView := bin.addView(encodeIndices(mesh.indices), 34963)
	posMin, posMax := quantizedPositionExtrema(positionBytes, vertexCount)

	accessors := []map[string]any{
		{"bufferView": positionView, "componentType": 5122, "normalized": true, "count": vertexCount, "type": "VEC3", "min": posMin, "max": posMax},
		{"bufferView": normalView, "componentType": 5120, "normalized": true, "count": vertexCount, "type": "VEC3"},
		{"bufferView": uvView, "componentType": 5121, "normalized": true, "count": vertexCount, "type": "VEC2"},
		{"bufferView": indexView, "componentType": 5123, "count": len(mesh.indices), "type": "SCALAR"},
	}
	primitive := map[string]any{"attributes": map[string]int{"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2}, "indices": 3, "material": 0, "mode": 4}
	primitives, materials := []any{primitive}, []any{material}
	if len(sections) > 0 {
		primitives = nil
		covered := 0
		for i, section := range sections {
			if section.start != covered || section.count <= 0 || section.count%3 != 0 || section.start+section.count > len(mesh.indices) {
				return nil, fmt.Errorf("invalid mesh section %d", i)
			}
			indexAccessor, materialIndex := 3, 0
			if i == 0 {
				accessors[3]["count"] = section.count
			} else {
				indexAccessor = len(accessors)
				accessors = append(accessors, map[string]any{"bufferView": indexView, "byteOffset": section.start * 2, "componentType": 5123, "count": section.count, "type": "SCALAR"})
				materialIndex = len(materials)
				materials = append(materials, section.material)
			}
			primitives = append(primitives, map[string]any{"attributes": primitive["attributes"], "indices": indexAccessor, "material": materialIndex, "mode": 4})
			covered += section.count
		}
		if covered != len(mesh.indices) {
			return nil, fmt.Errorf("mesh sections omit %d indices", len(mesh.indices)-covered)
		}
	}
	root := map[string]any{
		"asset":              map[string]any{"version": "2.0", "generator": "beachgen"},
		"scene":              0,
		"scenes":             []any{map[string]any{"nodes": []int{0}}},
		"nodes":              []any{map[string]any{"mesh": 0, "scale": []float64{positionScale, positionScale, positionScale}, "translation": positionTranslation}},
		"meshes":             []any{map[string]any{"primitives": primitives}},
		"materials":          materials,
		"accessors":          accessors,
		"bufferViews":        bin.views,
		"buffers":            []any{map[string]any{"byteLength": len(bin.data)}},
		"extensionsUsed":     []string{"KHR_mesh_quantization"},
		"extensionsRequired": []string{"KHR_mesh_quantization"},
	}
	if len(images) != 0 {
		root["images"] = imageRecords
		root["textures"] = textureRecords
		root["samplers"] = []any{map[string]any{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}} // trilinear: tiled maps must not alias at distance
		root["extensionsUsed"] = []string{"KHR_mesh_quantization", "KHR_texture_transform"}
	}
	jsonData, err := json.Marshal(root)
	if err != nil {
		return nil, err
	}
	for len(jsonData)%4 != 0 {
		jsonData = append(jsonData, ' ')
	}
	for len(bin.data)%4 != 0 {
		bin.data = append(bin.data, 0)
	}
	const jsonChunkType, binChunkType = uint32(0x4E4F534A), uint32(0x004E4942)
	totalLength := 12 + 8 + len(jsonData) + 8 + len(bin.data)
	out := bytes.NewBuffer(make([]byte, 0, totalLength))
	out.WriteString("glTF")
	_ = binary.Write(out, binary.LittleEndian, uint32(2))
	_ = binary.Write(out, binary.LittleEndian, uint32(totalLength))
	_ = binary.Write(out, binary.LittleEndian, uint32(len(jsonData)))
	_ = binary.Write(out, binary.LittleEndian, jsonChunkType)
	_, _ = out.Write(jsonData)
	_ = binary.Write(out, binary.LittleEndian, uint32(len(bin.data)))
	_ = binary.Write(out, binary.LittleEndian, binChunkType)
	_, _ = out.Write(bin.data)
	return out.Bytes(), nil
}

// Tightly packed vertex element sizes in bytes. glTF requires every
// element offset to be a multiple of its component size, which tight
// packing already satisfies: int16x3 elements start at multiples of 6
// (hence of the 2-byte component size) and the single-byte streams at
// multiples of their element size. Padding each element to a multiple
// of four bytes is not required and inflated every baked asset past
// the static-asset and scatter budgets.
const (
	positionStride = 6 // int16x3
	normalStride   = 3 // int8x3
	uvStride       = 2 // uint8x2
)

// quantizedPositionExtrema returns the per-axis bounds of the encoded
// normalized int16 positions, which glTF requires on the POSITION accessor.
func quantizedPositionExtrema(data []byte, vertexCount int) ([]float64, []float64) {
	low := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	high := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for v := 0; v < vertexCount; v++ {
		for axis := 0; axis < 3; axis++ {
			off := v*positionStride + axis*2
			if off+2 > len(data) {
				continue
			}
			value := float64(int16(binary.LittleEndian.Uint16(data[off:]))) / 32767
			low[axis] = math.Min(low[axis], value)
			high[axis] = math.Max(high[axis], value)
		}
	}
	return low[:], high[:]
}

func encodePositions(values []float64) ([]byte, float64, []float64) {
	low := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	high := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for i := 0; i+2 < len(values); i += 3 {
		for axis := 0; axis < 3; axis++ {
			low[axis] = math.Min(low[axis], values[i+axis])
			high[axis] = math.Max(high[axis], values[i+axis])
		}
	}
	extent := math.Max(high[0]-low[0], math.Max(high[1]-low[1], high[2]-low[2]))
	if extent <= 0 {
		extent = 1
	}
	step := extent / 65534
	// Round the product before adding low: an FMA would keep extra
	// precision on ARM64 and drift translation by 1 ULP vs AMD64.
	scale := float64(step * 32767)
	translation := []float64{low[0] + scale, low[1] + scale, low[2] + scale}
	out := make([]byte, (len(values)/3)*positionStride)
	for i := 0; i+2 < len(values); i += 3 {
		for axis := 0; axis < 3; axis++ {
			q := int(math.Round((values[i+axis] - low[axis]) / step))
			q = int(clamp(float64(q), 0, 65534))
			binary.LittleEndian.PutUint16(out[(i/3)*positionStride+axis*2:], uint16(int16(q-32767)))
		}
	}
	return out, scale, translation
}

func encodeNormals(values []float64) []byte {
	out := make([]byte, (len(values)/3)*normalStride)
	for vertex := 0; vertex*3 < len(values); vertex++ {
		for axis := 0; axis < 3; axis++ {
			q := int(math.Round(clamp(values[vertex*3+axis], -1, 1) * 127))
			out[vertex*normalStride+axis] = byte(int8(q))
		}
	}
	return out
}

func encodeUVs(values []float64) []byte {
	out := make([]byte, (len(values)/2)*uvStride)
	for vertex := 0; vertex*2 < len(values); vertex++ {
		for axis := 0; axis < 2; axis++ {
			q := uint8(math.Round(clamp(values[vertex*2+axis], 0, 1) * 255))
			out[vertex*uvStride+axis] = q
		}
	}
	return out
}

func encodeIndices(values []uint16) []byte {
	out := make([]byte, len(values)*2)
	for i, value := range values {
		binary.LittleEndian.PutUint16(out[i*2:], value)
	}
	return out
}

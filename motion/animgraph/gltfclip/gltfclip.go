// Package gltfclip reads animation clip names and durations from a glTF 2.0
// asset (.glb or .gltf) so an animgraph.Graph can declare its clips without
// hand-typed durations. It parses only the JSON: glTF requires min and max on
// every animation sampler input accessor, and the largest max is the clip
// length. For a GLB whose input accessors omit max, it falls back to the last
// key in the embedded binary chunk.
//
// It lives apart from animgraph because it uses encoding/json; game builds
// that declare durations in code do not link it.
package gltfclip

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/motion/animgraph"
)

// Info describes one glTF animation.
type Info struct {
	// Name is the glTF animation name, for example "Armature|Walk".
	Name string
	// Duration is the last key time over all of the animation's samplers.
	Duration float64
	// Channels counts the animation's channels.
	Channels int
	// Morphs holds any glTF morph-target "weights" channels parsed from the asset.
	Morphs []animgraph.MorphTrack
}

type document struct {
	Buffers []struct {
		URI string `json:"uri"`
	} `json:"buffers"`
	Nodes []struct {
		Name string `json:"name"`
		Mesh *int   `json:"mesh"`
	} `json:"nodes"`
	Meshes []struct {
		Extras struct {
			TargetNames []string `json:"targetNames"`
		} `json:"extras"`
		Primitives []struct {
			Extras struct {
				TargetNames []string `json:"targetNames"`
			} `json:"extras"`
		} `json:"primitives"`
	} `json:"meshes"`
	Accessors []struct {
		BufferView *int      `json:"bufferView"`
		ByteOffset int       `json:"byteOffset"`
		Count      int       `json:"count"`
		Max        []float64 `json:"max"`
		Component  int       `json:"componentType"`
		Normalized bool      `json:"normalized"`
		Type       string    `json:"type"`
	} `json:"accessors"`
	BufferViews []struct {
		Buffer     int `json:"buffer"`
		ByteOffset int `json:"byteOffset"`
		ByteLength int `json:"byteLength"`
		ByteStride int `json:"byteStride"`
	} `json:"bufferViews"`
	Animations []struct {
		Name     string `json:"name"`
		Channels []struct {
			Sampler *int `json:"sampler"`
			Target  struct {
				Node *int   `json:"node"`
				Path string `json:"path"`
			} `json:"target"`
		} `json:"channels"`
		Samplers []struct {
			Input         int    `json:"input"`
			Output        *int   `json:"output"`
			Interpolation string `json:"interpolation"`
		} `json:"samplers"`
	} `json:"animations"`
}

// ReadFile reads clip info from a .glb or .gltf file.
func ReadFile(path string) ([]Info, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return Read(data)
}

// Read reads clip info from GLB bytes or glTF JSON bytes, in animation order.
func Read(data []byte) ([]Info, error) {
	jsonChunk, bin := data, []byte(nil)
	if len(data) >= 12 && binary.LittleEndian.Uint32(data) == 0x46546C67 {
		var err error
		jsonChunk, bin, err = splitGLB(data)
		if err != nil {
			return nil, err
		}
	}
	var doc document
	if err := json.Unmarshal(jsonChunk, &doc); err != nil {
		return nil, fmt.Errorf("gltfclip: parse glTF JSON: %w", err)
	}
	out := make([]Info, 0, len(doc.Animations))
	buffers := resolveBuffers(&doc, bin)
	for i, anim := range doc.Animations {
		info := Info{Name: anim.Name, Channels: len(anim.Channels)}
		for _, sampler := range anim.Samplers {
			end, err := inputEnd(&doc, sampler.Input, bin, buffers)
			if err != nil {
				return nil, fmt.Errorf("gltfclip: animation %d (%q): %w", i, anim.Name, err)
			}
			info.Duration = math.Max(info.Duration, end)
		}
		for _, ch := range anim.Channels {
			if ch.Target.Path != "weights" || ch.Sampler == nil {
				continue
			}
			if mt, ok, err := parseMorphTrack(&doc, anim.Samplers, ch.Sampler, ch.Target.Node, buffers); err == nil && ok {
				info.Morphs = append(info.Morphs, mt)
			}
		}
		out = append(out, info)
	}
	return out, nil
}

func splitGLB(data []byte) (jsonChunk, bin []byte, err error) {
	if binary.LittleEndian.Uint32(data[4:]) != 2 {
		return nil, nil, errors.New("gltfclip: only GLB version 2 is supported")
	}
	at := 12
	for at+8 <= len(data) {
		length := int(binary.LittleEndian.Uint32(data[at:]))
		kind := binary.LittleEndian.Uint32(data[at+4:])
		at += 8
		if length < 0 || at+length > len(data) {
			return nil, nil, errors.New("gltfclip: truncated GLB chunk")
		}
		switch kind {
		case 0x4E4F534A:
			jsonChunk = data[at : at+length]
		case 0x004E4942:
			bin = data[at : at+length]
		}
		at += length
	}
	if jsonChunk == nil {
		return nil, nil, errors.New("gltfclip: GLB has no JSON chunk")
	}
	return jsonChunk, bin, nil
}

// checkedAccessorSpan validates an accessor's span before any allocation or
// slicing: count, stride, offsets, buffer-view length (when declared), and
// backing-buffer length, with overflow-safe arithmetic. A viewLength <= 0
// means the view declares no length and only the buffer bound applies.
func checkedAccessorSpan(count, itemBytes, stride, accessorOffset, viewOffset, viewLength, bufferLen int) error {
	if count < 0 {
		return errors.New("gltfclip: accessor count is negative")
	}
	if itemBytes <= 0 {
		return errors.New("gltfclip: accessor element size is invalid")
	}
	if stride < 0 || accessorOffset < 0 || viewOffset < 0 || viewLength < 0 {
		return errors.New("gltfclip: accessor offsets and stride must not be negative")
	}
	if count > 1 && stride < itemBytes {
		return errors.New("gltfclip: accessor stride is smaller than its element")
	}
	if count == 0 {
		return nil
	}
	const maxInt = int(^uint(0) >> 1)
	if accessorOffset > maxInt-viewOffset {
		return errors.New("gltfclip: accessor span overflows")
	}
	base := viewOffset + accessorOffset
	if stride > 0 && count-1 > (maxInt-itemBytes)/stride {
		return errors.New("gltfclip: accessor span overflows")
	}
	span := (count-1)*stride + itemBytes
	if span > maxInt-base {
		return errors.New("gltfclip: accessor span overflows")
	}
	if base+span > bufferLen {
		return errors.New("gltfclip: accessor runs past its buffer")
	}
	if viewLength > 0 {
		if viewOffset > bufferLen || viewLength > bufferLen-viewOffset {
			return errors.New("gltfclip: buffer view runs past its buffer")
		}
		if accessorOffset > viewLength || span > viewLength-accessorOffset {
			return errors.New("gltfclip: accessor runs past its buffer view")
		}
	}
	return nil
}

func inputEnd(doc *document, index int, bin []byte, buffers [][]byte) (float64, error) {
	if index < 0 || index >= len(doc.Accessors) {
		return 0, fmt.Errorf("sampler input accessor %d out of range", index)
	}
	a := doc.Accessors[index]
	if len(a.Max) > 0 {
		return a.Max[0], nil
	}
	if a.BufferView == nil || *a.BufferView < 0 || *a.BufferView >= len(doc.BufferViews) || a.Count <= 0 || a.Component != 5126 {
		return 0, errors.New("sampler input accessor has no max and no readable float keys")
	}
	v := doc.BufferViews[*a.BufferView]
	var buf []byte
	if v.Buffer >= 0 && v.Buffer < len(buffers) {
		buf = buffers[v.Buffer]
	} else if v.Buffer == 0 {
		buf = bin
	}
	if buf == nil {
		return 0, errors.New("sampler input keys are outside readable buffers")
	}
	stride := v.ByteStride
	if stride == 0 {
		stride = 4
	}
	if err := checkedAccessorSpan(a.Count, 4, stride, a.ByteOffset, v.ByteOffset, v.ByteLength, len(buf)); err != nil {
		return 0, err
	}
	at := v.ByteOffset + a.ByteOffset + (a.Count-1)*stride
	if at < 0 || at+4 > len(buf) {
		return 0, errors.New("sampler input keys run past the binary chunk")
	}
	return float64(math.Float32frombits(binary.LittleEndian.Uint32(buf[at:]))), nil
}

// Clips converts infos into animgraph clip declarations. The Blender
// "Armature|" prefix is removed from names (the renderer matches either
// form). loop reports which clips loop; nil means none do.
func Clips(infos []Info, loop func(name string) bool) []animgraph.Clip {
	out := make([]animgraph.Clip, 0, len(infos))
	for _, info := range infos {
		name := info.Name
		for i := len(name) - 1; i >= 0; i-- {
			if name[i] == '|' {
				name = name[i+1:]
				break
			}
		}
		if name == "" || info.Duration <= 0 {
			continue
		}
		out = append(out, animgraph.Clip{
			Name:     name,
			Duration: info.Duration,
			Loop:     loop != nil && loop(name),
			Morphs:   append([]animgraph.MorphTrack(nil), info.Morphs...),
		})
	}
	return out
}

// MorphTracks reads all glTF morph-target "weights" channels for clip from a
// .glb or .gltf asset.
func MorphTracks(data []byte, clip string) ([]animgraph.MorphTrack, error) {
	jsonChunk, bin := data, []byte(nil)
	if len(data) >= 12 && binary.LittleEndian.Uint32(data) == 0x46546C67 {
		var err error
		jsonChunk, bin, err = splitGLB(data)
		if err != nil {
			return nil, err
		}
	}
	var doc document
	if err := json.Unmarshal(jsonChunk, &doc); err != nil {
		return nil, fmt.Errorf("gltfclip: parse glTF JSON: %w", err)
	}
	anim := -1
	for i, a := range doc.Animations {
		name := a.Name
		if bar := strings.LastIndexByte(name, '|'); bar >= 0 && name != clip {
			name = name[bar+1:]
		}
		if a.Name == clip || name == clip {
			anim = i
			break
		}
	}
	if anim < 0 {
		return nil, fmt.Errorf("gltfclip: no animation named %q", clip)
	}
	buffers := resolveBuffers(&doc, bin)
	var tracks []animgraph.MorphTrack
	a := doc.Animations[anim]
	for _, ch := range a.Channels {
		if ch.Target.Path != "weights" {
			continue
		}
		mt, ok, err := parseMorphTrack(&doc, a.Samplers, ch.Sampler, ch.Target.Node, buffers)
		if err != nil {
			return nil, fmt.Errorf("gltfclip: animation %q: %w", clip, err)
		}
		if ok {
			tracks = append(tracks, mt)
		}
	}
	return tracks, nil
}

func resolveBuffers(doc *document, bin []byte) [][]byte {
	n := len(doc.Buffers)
	if n == 0 && bin != nil {
		return [][]byte{bin}
	}
	out := make([][]byte, n)
	for i, b := range doc.Buffers {
		if b.URI == "" && i == 0 && bin != nil {
			out[i] = bin
			continue
		}
		if strings.HasPrefix(b.URI, "data:") {
			if comma := strings.IndexByte(b.URI, ','); comma >= 0 && strings.Contains(b.URI[:comma], ";base64") {
				if decoded, err := base64.StdEncoding.DecodeString(b.URI[comma+1:]); err == nil {
					out[i] = decoded
				}
			}
		}
	}
	return out
}

func parseMorphTrack(doc *document, samplers []struct {
	Input         int    `json:"input"`
	Output        *int   `json:"output"`
	Interpolation string `json:"interpolation"`
}, samplerIdx *int, nodeIdx *int, buffers [][]byte) (animgraph.MorphTrack, bool, error) {
	if samplerIdx == nil || *samplerIdx < 0 || *samplerIdx >= len(samplers) {
		return animgraph.MorphTrack{}, false, errors.New("morph channel sampler out of range")
	}
	s := samplers[*samplerIdx]
	if s.Output == nil {
		return animgraph.MorphTrack{}, false, nil
	}
	times, err := readDocScalars(doc, s.Input, buffers)
	if err != nil {
		return animgraph.MorphTrack{}, false, err
	}
	values, err := readDocScalars(doc, *s.Output, buffers)
	if err != nil {
		return animgraph.MorphTrack{}, false, err
	}
	if len(times) == 0 {
		return animgraph.MorphTrack{}, false, errors.New("morph track has no keys")
	}
	interp := s.Interpolation
	if interp == "" {
		interp = "LINEAR"
	}
	mult := 1
	if interp == "CUBICSPLINE" {
		mult = 3
	}
	denom := len(times) * mult
	if denom <= 0 || len(values) < denom || len(values)%denom != 0 {
		return animgraph.MorphTrack{}, false, errors.New("morph track values length does not match keyframe count")
	}
	targetCount := len(values) / denom
	var nodeName string
	var targetNames []string
	if nodeIdx != nil && *nodeIdx >= 0 && *nodeIdx < len(doc.Nodes) {
		n := doc.Nodes[*nodeIdx]
		nodeName = n.Name
		if n.Mesh != nil && *n.Mesh >= 0 && *n.Mesh < len(doc.Meshes) {
			mesh := doc.Meshes[*n.Mesh]
			if len(mesh.Extras.TargetNames) > 0 {
				targetNames = append([]string(nil), mesh.Extras.TargetNames...)
			} else if len(mesh.Primitives) > 0 && len(mesh.Primitives[0].Extras.TargetNames) > 0 {
				targetNames = append([]string(nil), mesh.Primitives[0].Extras.TargetNames...)
			}
		}
	}
	return animgraph.MorphTrack{
		Node:          nodeName,
		TargetNames:   targetNames,
		TargetCount:   targetCount,
		Interpolation: interp,
		Times:         times,
		Values:        values,
	}, true, nil
}

func readDocScalars(doc *document, index int, buffers [][]byte) ([]float64, error) {
	if index < 0 || index >= len(doc.Accessors) {
		return nil, fmt.Errorf("accessor %d out of range", index)
	}
	a := doc.Accessors[index]
	if a.BufferView == nil || *a.BufferView < 0 || *a.BufferView >= len(doc.BufferViews) {
		return nil, errors.New("morph accessor has no bufferView")
	}
	v := doc.BufferViews[*a.BufferView]
	if v.Buffer < 0 || v.Buffer >= len(buffers) || buffers[v.Buffer] == nil {
		return nil, errors.New("morph accessor buffer is not embedded")
	}
	buf := buffers[v.Buffer]
	elemSize := 4
	switch a.Component {
	case 5120, 5121:
		elemSize = 1
	case 5122, 5123:
		elemSize = 2
	case 5126:
		elemSize = 4
	default:
		return nil, fmt.Errorf("unsupported scalar componentType %d", a.Component)
	}
	stride := v.ByteStride
	if stride == 0 {
		stride = elemSize
	}
	if err := checkedAccessorSpan(a.Count, elemSize, stride, a.ByteOffset, v.ByteOffset, v.ByteLength, len(buf)); err != nil {
		return nil, err
	}
	out := make([]float64, 0, a.Count)
	for i := 0; i < a.Count; i++ {
		at := v.ByteOffset + a.ByteOffset + i*stride
		if at < 0 || at+elemSize > len(buf) {
			return nil, errors.New("morph accessor runs past buffer")
		}
		var val float64
		switch a.Component {
		case 5126:
			val = float64(math.Float32frombits(binary.LittleEndian.Uint32(buf[at:])))
		case 5120:
			raw := int8(buf[at])
			if a.Normalized {
				val = math.Max(float64(raw)/127.0, -1.0)
			} else {
				val = float64(raw)
			}
		case 5121:
			raw := buf[at]
			if a.Normalized {
				val = float64(raw) / 255.0
			} else {
				val = float64(raw)
			}
		case 5122:
			raw := int16(binary.LittleEndian.Uint16(buf[at:]))
			if a.Normalized {
				val = math.Max(float64(raw)/32767.0, -1.0)
			} else {
				val = float64(raw)
			}
		case 5123:
			raw := binary.LittleEndian.Uint16(buf[at:])
			if a.Normalized {
				val = float64(raw) / 65535.0
			} else {
				val = float64(raw)
			}
		}
		out = append(out, val)
	}
	return out, nil
}

type rootDoc struct {
	Nodes []struct {
		Name        string    `json:"name"`
		Children    []int     `json:"children"`
		Translation []float64 `json:"translation"`
		Rotation    []float64 `json:"rotation"`
		Scale       []float64 `json:"scale"`
		Matrix      []float64 `json:"matrix"`
	} `json:"nodes"`
	Accessors []struct {
		BufferView *int   `json:"bufferView"`
		ByteOffset int    `json:"byteOffset"`
		Count      int    `json:"count"`
		Component  int    `json:"componentType"`
		Type       string `json:"type"`
	} `json:"accessors"`
	BufferViews []struct {
		Buffer     int `json:"buffer"`
		ByteOffset int `json:"byteOffset"`
		ByteLength int `json:"byteLength"`
		ByteStride int `json:"byteStride"`
	} `json:"bufferViews"`
	Animations []struct {
		Name     string `json:"name"`
		Channels []struct {
			Sampler int `json:"sampler"`
			Target  struct {
				Node *int   `json:"node"`
				Path string `json:"path"`
			} `json:"target"`
		} `json:"channels"`
		Samplers []struct {
			Input         int    `json:"input"`
			Output        int    `json:"output"`
			Interpolation string `json:"interpolation"`
		} `json:"samplers"`
	} `json:"animations"`
}

// rootParents builds each node's parent index and rejects cyclic
// hierarchies, which the world-transform walks below cannot traverse.
func rootParents(doc *rootDoc) ([]int, error) {
	parent := make([]int, len(doc.Nodes))
	for i := range parent {
		parent[i] = -1
	}
	for i, n := range doc.Nodes {
		for _, c := range n.Children {
			if c >= 0 && c < len(parent) {
				parent[c] = i
			}
		}
	}
	for i := range parent {
		steps := 0
		for p := i; p >= 0; p = parent[p] {
			steps++
			if steps > len(parent) {
				return nil, errors.New("gltfclip: node hierarchy contains a cycle")
			}
		}
	}
	return parent, nil
}

// rootSampleTimes returns sample timestamps from the first key time at hz
// intervals, never past the last key time, plus the exact endpoint when it
// falls between regular samples.
func rootSampleTimes(times []float64, hz float64) ([]float64, error) {
	if len(times) == 0 {
		return nil, errors.New("gltfclip: root track is empty")
	}
	start, end := times[0], times[len(times)-1]
	if math.IsNaN(start) || math.IsInf(start, 0) || math.IsNaN(end) || math.IsInf(end, 0) {
		return nil, errors.New("gltfclip: root track times must be finite")
	}
	if end < start {
		return nil, errors.New("gltfclip: root track end precedes its start")
	}
	if !(hz > 0) || math.IsInf(hz, 0) {
		return nil, errors.New("gltfclip: root sample rate must be finite and positive")
	}
	span := end - start
	if math.IsNaN(span) || math.IsInf(span, 0) {
		return nil, errors.New("gltfclip: root track span is not finite")
	}
	intervals := math.Floor(span*hz + 1e-9)
	const maxInt = int(^uint(0) >> 1)
	if math.IsNaN(intervals) || math.IsInf(intervals, 0) || intervals > float64(maxInt-1) {
		return nil, errors.New("gltfclip: root sample count is not representable")
	}
	count := int(intervals) + 1
	out := make([]float64, 0, count+1)
	for k := 0; k < count; k++ {
		out = append(out, start+float64(k)/hz)
	}
	// Preserve the existing near-grid tolerance for float32 glTF times, but
	// keep a distinct endpoint when the clip has no regular sample after start.
	const endpointTolerance = 1e-6
	last := len(out) - 1
	if count > 1 && math.Abs(end-out[last]) <= endpointTolerance {
		out[last] = end
	} else if end > out[last] {
		out = append(out, end)
	}
	return out, nil
}

// RootPath reads the authored ground-plane path of a clip's root bone from a
// GLB, for animgraph paired clips: the bone's position in the model's space
// (its parents' rest transforms applied, so an armature's 0.01 scale or axis
// rotation is accounted for), sampled hz times per second over the clip.
// node names the bone; empty picks the shallowest node with a translation
// track. clip matches the animation name or the part after "|". Cubic-spline
// tracks are sampled linearly between their keys.
func RootPath(data []byte, clip, node string, hz float64) ([]animgraph.RootKey, error) {
	if len(data) < 12 || binary.LittleEndian.Uint32(data) != 0x46546C67 {
		return nil, errors.New("gltfclip: RootPath needs GLB bytes")
	}
	jsonChunk, bin, err := splitGLB(data)
	if err != nil {
		return nil, err
	}
	var doc rootDoc
	if err := json.Unmarshal(jsonChunk, &doc); err != nil {
		return nil, fmt.Errorf("gltfclip: parse glTF JSON: %w", err)
	}
	if !(hz > 0) {
		hz = 30
	}
	anim := -1
	for i, a := range doc.Animations {
		name := a.Name
		if bar := strings.LastIndexByte(name, '|'); bar >= 0 && name != clip {
			name = name[bar+1:]
		}
		if a.Name == clip || name == clip {
			anim = i
			break
		}
	}
	if anim < 0 {
		return nil, fmt.Errorf("gltfclip: no animation named %q", clip)
	}
	parent, err := rootParents(&doc)
	if err != nil {
		return nil, err
	}
	depth := func(i int) int {
		d := 0
		for p := parent[i]; p >= 0 && d < len(parent); p = parent[p] {
			d++
		}
		return d
	}
	channel := -1
	a := doc.Animations[anim]
	for i, ch := range a.Channels {
		if ch.Target.Path != "translation" || ch.Target.Node == nil || *ch.Target.Node < 0 || *ch.Target.Node >= len(doc.Nodes) {
			continue
		}
		n := *ch.Target.Node
		if node != "" {
			if doc.Nodes[n].Name == node {
				channel = i
				break
			}
			continue
		}
		if channel < 0 || depth(n) < depth(*a.Channels[channel].Target.Node) {
			channel = i
		}
	}
	if channel < 0 {
		return nil, fmt.Errorf("gltfclip: animation %q has no translation track for %q", clip, node)
	}
	ch := a.Channels[channel]
	if ch.Sampler < 0 || ch.Sampler >= len(a.Samplers) {
		return nil, errors.New("gltfclip: channel sampler out of range")
	}
	sampler := a.Samplers[ch.Sampler]
	times, err := readFloats(&doc, sampler.Input, 1, bin)
	if err != nil {
		return nil, err
	}
	values, err := readFloats(&doc, sampler.Output, 3, bin)
	if err != nil {
		return nil, err
	}
	stride, offset := 3, 0
	if sampler.Interpolation == "CUBICSPLINE" {
		stride, offset = 9, 3
	}
	if len(times) == 0 || len(values) < len(times)*stride {
		return nil, errors.New("gltfclip: root track is empty or short")
	}
	world := identity4()
	for p := parent[*ch.Target.Node]; p >= 0; p = parent[p] {
		world = mul4(nodeMatrix(&doc, p), world)
	}
	step := sampler.Interpolation == "STEP"
	sampleTimes, err := rootSampleTimes(times, hz)
	if err != nil {
		return nil, err
	}
	keys := make([]animgraph.RootKey, 0, len(sampleTimes))
	sample := func(t float64) {
		i := 0
		for i < len(times)-1 && times[i+1] <= t {
			i++
		}
		v := [3]float64{}
		for k := 0; k < 3; k++ {
			v[k] = values[i*stride+offset+k]
			if !step && i < len(times)-1 && t > times[i] {
				f := (t - times[i]) / (times[i+1] - times[i])
				v[k] += (values[(i+1)*stride+offset+k] - v[k]) * f
			}
		}
		x := world[0]*v[0] + world[4]*v[1] + world[8]*v[2] + world[12]
		z := world[2]*v[0] + world[6]*v[1] + world[10]*v[2] + world[14]
		keys = append(keys, animgraph.RootKey{T: t, X: x, Z: z})
	}
	for _, t := range sampleTimes {
		sample(t)
	}
	return keys, nil
}

// RootMotion reads the authored model-space trajectory (X, Y, Z, Yaw) of a
// clip's root bone from a GLB, sampled hz times per second over the clip.
// Yaw is unwrapped continuously across consecutive samples.
func RootMotion(data []byte, clip, node string, hz float64) ([]animgraph.RootMotionKey, error) {
	if len(data) < 12 || binary.LittleEndian.Uint32(data) != 0x46546C67 {
		return nil, errors.New("gltfclip: RootMotion needs GLB bytes")
	}
	jsonChunk, bin, err := splitGLB(data)
	if err != nil {
		return nil, err
	}
	var doc rootDoc
	if err := json.Unmarshal(jsonChunk, &doc); err != nil {
		return nil, fmt.Errorf("gltfclip: parse glTF JSON: %w", err)
	}
	if !(hz > 0) {
		hz = 30
	}
	anim := -1
	for i, a := range doc.Animations {
		name := a.Name
		if bar := strings.LastIndexByte(name, '|'); bar >= 0 && name != clip {
			name = name[bar+1:]
		}
		if a.Name == clip || name == clip {
			anim = i
			break
		}
	}
	if anim < 0 {
		return nil, fmt.Errorf("gltfclip: no animation named %q", clip)
	}
	parent, err := rootParents(&doc)
	if err != nil {
		return nil, err
	}
	depth := func(i int) int {
		d := 0
		for p := parent[i]; p >= 0 && d < len(parent); p = parent[p] {
			d++
		}
		return d
	}
	channel := -1
	a := doc.Animations[anim]
	for i, ch := range a.Channels {
		if ch.Target.Path != "translation" || ch.Target.Node == nil || *ch.Target.Node < 0 || *ch.Target.Node >= len(doc.Nodes) {
			continue
		}
		n := *ch.Target.Node
		if node != "" {
			if doc.Nodes[n].Name == node {
				channel = i
				break
			}
			continue
		}
		if channel < 0 || depth(n) < depth(*a.Channels[channel].Target.Node) {
			channel = i
		}
	}
	if channel < 0 {
		return nil, fmt.Errorf("gltfclip: animation %q has no translation track for %q", clip, node)
	}
	targetNode := *a.Channels[channel].Target.Node
	ch := a.Channels[channel]
	if ch.Sampler < 0 || ch.Sampler >= len(a.Samplers) {
		return nil, errors.New("gltfclip: channel sampler out of range")
	}
	sampler := a.Samplers[ch.Sampler]
	times, err := readFloats(&doc, sampler.Input, 1, bin)
	if err != nil {
		return nil, err
	}
	values, err := readFloats(&doc, sampler.Output, 3, bin)
	if err != nil {
		return nil, err
	}
	stride, offset := 3, 0
	if sampler.Interpolation == "CUBICSPLINE" {
		stride, offset = 9, 3
	}
	if len(times) == 0 || len(values) < len(times)*stride {
		return nil, errors.New("gltfclip: root track is empty or short")
	}
	// Optional rotation channel on the same root node.
	var rotTimes, rotValues []float64
	var rotStep bool
	rotStride, rotOff := 4, 0
	for _, rch := range a.Channels {
		if rch.Target.Path == "rotation" && rch.Target.Node != nil && *rch.Target.Node == targetNode && rch.Sampler >= 0 && rch.Sampler < len(a.Samplers) {
			rs := a.Samplers[rch.Sampler]
			rt, errT := readFloats(&doc, rs.Input, 1, bin)
			rv, errV := readFloats(&doc, rs.Output, 4, bin)
			if errT == nil && errV == nil {
				if rs.Interpolation == "CUBICSPLINE" {
					rotStride, rotOff = 12, 4
				}
				if len(rt) > 0 && len(rv) >= len(rt)*rotStride {
					rotTimes, rotValues = rt, rv
					rotStep = rs.Interpolation == "STEP"
				}
			}
			break
		}
	}
	world := identity4()
	for p := parent[targetNode]; p >= 0; p = parent[p] {
		world = mul4(nodeMatrix(&doc, p), world)
	}
	restRot := [4]float64{0, 0, 0, 1}
	if len(doc.Nodes[targetNode].Rotation) == 4 {
		copy(restRot[:], doc.Nodes[targetNode].Rotation)
	}
	step := sampler.Interpolation == "STEP"
	sampleTimes, err := rootSampleTimes(times, hz)
	if err != nil {
		return nil, err
	}
	keys := make([]animgraph.RootMotionKey, 0, len(sampleTimes))
	prevYaw := 0.0
	hasPrevYaw := false
	sample := func(t float64) {
		i := 0
		for i < len(times)-1 && times[i+1] <= t {
			i++
		}
		v := [3]float64{}
		for k := 0; k < 3; k++ {
			v[k] = values[i*stride+offset+k]
			if !step && i < len(times)-1 && t > times[i] {
				f := (t - times[i]) / (times[i+1] - times[i])
				v[k] += (values[(i+1)*stride+offset+k] - v[k]) * f
			}
		}
		x := world[0]*v[0] + world[4]*v[1] + world[8]*v[2] + world[12]
		y := world[1]*v[0] + world[5]*v[1] + world[9]*v[2] + world[13]
		z := world[2]*v[0] + world[6]*v[1] + world[10]*v[2] + world[14]

		q := restRot
		if len(rotTimes) > 0 {
			ri := 0
			for ri < len(rotTimes)-1 && rotTimes[ri+1] <= t {
				ri++
			}
			var q0, q1 [4]float64
			for k := 0; k < 4; k++ {
				q0[k] = rotValues[ri*rotStride+rotOff+k]
			}
			if !rotStep && ri < len(rotTimes)-1 && t > rotTimes[ri] {
				for k := 0; k < 4; k++ {
					q1[k] = rotValues[(ri+1)*rotStride+rotOff+k]
				}
				f := (t - rotTimes[ri]) / (rotTimes[ri+1] - rotTimes[ri])
				q = quatNlerpRM(q0, q1, f)
			} else {
				q = quatNormRM(q0)
			}
		}
		localMat := quatMat4RM(q)
		wm := mul4(world, localMat)
		rawYaw := det.Atan2(wm[8], wm[10])
		yaw := rawYaw
		if hasPrevYaw {
			d := det.Mod(rawYaw-prevYaw, 2*det.Pi)
			if d > det.Pi {
				d -= 2 * det.Pi
			} else if d <= -det.Pi {
				d += 2 * det.Pi
			}
			yaw = prevYaw + d
		}
		prevYaw = yaw
		hasPrevYaw = true
		keys = append(keys, animgraph.RootMotionKey{T: t, X: x, Y: y, Z: z, Yaw: yaw})
	}
	for _, t := range sampleTimes {
		sample(t)
	}
	return keys, nil
}

func quatNormRM(q [4]float64) [4]float64 {
	l := math.Sqrt(q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3])
	if l < 1e-12 {
		return [4]float64{0, 0, 0, 1}
	}
	return [4]float64{q[0] / l, q[1] / l, q[2] / l, q[3] / l}
}

func quatNlerpRM(a, b [4]float64, t float64) [4]float64 {
	dot := a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3]
	if dot < 0 {
		b = [4]float64{-b[0], -b[1], -b[2], -b[3]}
	}
	return quatNormRM([4]float64{
		a[0] + (b[0]-a[0])*t,
		a[1] + (b[1]-a[1])*t,
		a[2] + (b[2]-a[2])*t,
		a[3] + (b[3]-a[3])*t,
	})
}

func quatMat4RM(q [4]float64) [16]float64 {
	x, y, z, w := q[0], q[1], q[2], q[3]
	return [16]float64{
		1 - 2*(y*y+z*z), 2 * (x*y + w*z), 2 * (x*z - w*y), 0,
		2 * (x*y - w*z), 1 - 2*(x*x+z*z), 2 * (y*z + w*x), 0,
		2 * (x*z + w*y), 2 * (y*z - w*x), 1 - 2*(x*x+y*y), 0,
		0, 0, 0, 1,
	}
}

func readFloats(doc *rootDoc, index, width int, bin []byte) ([]float64, error) {
	if index < 0 || index >= len(doc.Accessors) {
		return nil, fmt.Errorf("gltfclip: accessor %d out of range", index)
	}
	a := doc.Accessors[index]
	if a.Component != 5126 || a.BufferView == nil || *a.BufferView < 0 || *a.BufferView >= len(doc.BufferViews) || bin == nil {
		return nil, errors.New("gltfclip: root tracks must be float accessors in the GLB binary chunk")
	}
	v := doc.BufferViews[*a.BufferView]
	stride := v.ByteStride
	if stride == 0 {
		stride = 4 * width
	}
	if err := checkedAccessorSpan(a.Count, 4*width, stride, a.ByteOffset, v.ByteOffset, v.ByteLength, len(bin)); err != nil {
		return nil, err
	}
	out := make([]float64, 0, a.Count*width)
	for i := 0; i < a.Count; i++ {
		at := v.ByteOffset + a.ByteOffset + i*stride
		if at < 0 || at+4*width > len(bin) {
			return nil, errors.New("gltfclip: accessor runs past the binary chunk")
		}
		for k := 0; k < width; k++ {
			out = append(out, float64(math.Float32frombits(binary.LittleEndian.Uint32(bin[at+4*k:]))))
		}
	}
	return out, nil
}

func identity4() [16]float64 {
	return [16]float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}
}

func nodeMatrix(doc *rootDoc, i int) [16]float64 {
	n := doc.Nodes[i]
	if len(n.Matrix) == 16 {
		var m [16]float64
		copy(m[:], n.Matrix)
		return m
	}
	t, r, s := [3]float64{}, [4]float64{0, 0, 0, 1}, [3]float64{1, 1, 1}
	copy(t[:], n.Translation)
	copy(r[:], n.Rotation)
	copy(s[:], n.Scale)
	x, y, z, w := r[0], r[1], r[2], r[3]
	return [16]float64{
		(1 - 2*(y*y+z*z)) * s[0], 2 * (x*y + w*z) * s[0], 2 * (x*z - w*y) * s[0], 0,
		2 * (x*y - w*z) * s[1], (1 - 2*(x*x+z*z)) * s[1], 2 * (y*z + w*x) * s[1], 0,
		2 * (x*z + w*y) * s[2], 2 * (y*z - w*x) * s[2], (1 - 2*(x*x+y*y)) * s[2], 0,
		t[0], t[1], t[2], 1,
	}
}

func mul4(a, b [16]float64) [16]float64 {
	var out [16]float64
	for c := 0; c < 4; c++ {
		for r := 0; r < 4; r++ {
			out[c*4+r] = a[r]*b[c*4] + a[4+r]*b[c*4+1] + a[8+r]*b[c*4+2] + a[12+r]*b[c*4+3]
		}
	}
	return out
}

package gltfclip

import (
	"encoding/binary"
	"encoding/json"
	"math"
	"testing"

	"m31labs.dev/gosx/internal/humanoidtest"
)

func TestReadHumanoidGLB(t *testing.T) {
	data, err := humanoidtest.Build(humanoidtest.Options{Scheme: humanoidtest.Mixamo})
	if err != nil {
		t.Fatal(err)
	}
	infos, err := Read(data)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]float64{
		"Armature|Idle": 2, "Armature|Walk": 1, "Armature|Run": 0.6, "Armature|Aim": 1, "Armature|Jump": 0.8,
		"Armature|PairA": 1.2, "Armature|PairB": 1.2, "Armature|Waddle": 1, "Armature|Bounce": 1,
	}
	if len(infos) != len(want) {
		t.Fatalf("infos = %+v", infos)
	}
	for _, info := range infos {
		if d, ok := want[info.Name]; !ok || math.Abs(info.Duration-d) > 1e-6 || info.Channels < 50 {
			t.Fatalf("info %+v, want duration %v and a channel per animated bone", info, d)
		}
	}
	clips := Clips(infos, func(name string) bool { return name != "Jump" })
	if clips[1].Name != "Walk" || !clips[1].Loop || clips[4].Name != "Jump" || clips[4].Loop {
		t.Fatalf("clips = %+v", clips)
	}
}

func TestReadFallsBackToBinaryKeysWithoutMax(t *testing.T) {
	json := `{"asset":{"version":"2.0"},"accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"SCALAR"}],` +
		`"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":12}],"buffers":[{"byteLength":12}],` +
		`"animations":[{"name":"Wave","channels":[{}],"samplers":[{"input":0}]}]}`
	for len(json)%4 != 0 {
		json += " "
	}
	bin := make([]byte, 12)
	for i, v := range []float32{0, 0.5, 1.25} {
		binary.LittleEndian.PutUint32(bin[i*4:], math.Float32bits(v))
	}
	glb := binary.LittleEndian.AppendUint32(nil, 0x46546C67)
	glb = binary.LittleEndian.AppendUint32(glb, 2)
	glb = binary.LittleEndian.AppendUint32(glb, uint32(12+8+len(json)+8+len(bin)))
	glb = binary.LittleEndian.AppendUint32(glb, uint32(len(json)))
	glb = binary.LittleEndian.AppendUint32(glb, 0x4E4F534A)
	glb = append(glb, json...)
	glb = binary.LittleEndian.AppendUint32(glb, uint32(len(bin)))
	glb = binary.LittleEndian.AppendUint32(glb, 0x004E4942)
	glb = append(glb, bin...)
	infos, err := Read(glb)
	if err != nil {
		t.Fatal(err)
	}
	if len(infos) != 1 || infos[0].Duration != 1.25 {
		t.Fatalf("infos = %+v", infos)
	}
	if _, err := Read([]byte(`{"accessors":[{"count":2}],"animations":[{"samplers":[{"input":0}]}]}`)); err == nil {
		t.Fatal("glTF JSON without max or a binary chunk was accepted")
	}
}

func TestRootPathReadsTheAuthoredRootInModelSpace(t *testing.T) {
	for _, scale := range []float64{1, 0.01} {
		data, err := humanoidtest.Build(humanoidtest.Options{Scheme: humanoidtest.Mixamo, ArmatureScale: scale})
		if err != nil {
			t.Fatal(err)
		}
		keys, err := RootPath(data, "PairA", "", 30)
		if err != nil {
			t.Fatal(err)
		}
		// 1.2 s at 30 Hz: keys at 0, 1/30, ..., 1.2 (37 keys). PairA's
		// root moves 1.1 m forward by the 0.5 s contact, 1.6 m by the end;
		// the armature's 0.01 scale must not change that.
		if len(keys) != 37 || keys[0].T != 0 || math.Abs(keys[36].T-1.2) > 1e-6 {
			t.Fatalf("scale %v: %d keys from %v to %v", scale, len(keys), keys[0].T, keys[len(keys)-1].T)
		}
		if math.Abs(keys[0].Z) > 1e-5 || math.Abs(keys[15].Z-1.1) > 1e-4 || math.Abs(keys[36].Z-1.6) > 1e-4 || math.Abs(keys[15].X) > 1e-6 {
			t.Fatalf("scale %v: path start %+v contact %+v end %+v", scale, keys[0], keys[15], keys[36])
		}
	}
	data, _ := humanoidtest.Build(humanoidtest.Options{Scheme: humanoidtest.Mixamo})
	if _, err := RootPath(data, "Nope", "", 30); err == nil {
		t.Fatal("unknown clip accepted")
	}
	if _, err := RootPath(data, "Walk", "mixamorig:Nobody", 30); err == nil {
		t.Fatal("unknown node accepted")
	}
}

func glbFromDoc(t *testing.T, doc map[string]any, bin []byte) []byte {
	t.Helper()
	jsonBytes, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal glTF JSON: %v", err)
	}
	for len(jsonBytes)%4 != 0 {
		jsonBytes = append(jsonBytes, ' ')
	}
	total := 12 + 8 + len(jsonBytes) + 8 + len(bin)
	glb := make([]byte, 0, total)
	glb = binary.LittleEndian.AppendUint32(glb, 0x46546C67)
	glb = binary.LittleEndian.AppendUint32(glb, 2)
	glb = binary.LittleEndian.AppendUint32(glb, uint32(total))
	glb = binary.LittleEndian.AppendUint32(glb, uint32(len(jsonBytes)))
	glb = binary.LittleEndian.AppendUint32(glb, 0x4E4F534A)
	glb = append(glb, jsonBytes...)
	glb = binary.LittleEndian.AppendUint32(glb, uint32(len(bin)))
	glb = binary.LittleEndian.AppendUint32(glb, 0x004E4942)
	glb = append(glb, bin...)
	return glb
}

func float32Bin(floats []float32) []byte {
	bin := make([]byte, len(floats)*4)
	for i, f := range floats {
		binary.LittleEndian.PutUint32(bin[i*4:], math.Float32bits(f))
	}
	return bin
}

// buildRootTestGLB builds a one-node GLB with a translation track. A zero
// outputCount uses len(values)/3; any other value (including negative) is
// written into the output accessor verbatim.
func buildRootTestGLB(t *testing.T, times, values []float32, children []int, outputCount int) []byte {
	t.Helper()
	floats := append(append([]float32{}, times...), values...)
	bin := float32Bin(floats)
	node := map[string]any{"name": "hips"}
	if children != nil {
		node["children"] = children
	}
	oc := len(values) / 3
	if outputCount != 0 {
		oc = outputCount
	}
	doc := map[string]any{
		"asset":       map[string]any{"version": "2.0"},
		"nodes":       []any{node},
		"bufferViews": []any{map[string]any{"buffer": 0, "byteOffset": 0, "byteLength": len(bin)}},
		"buffers":     []any{map[string]any{"byteLength": len(bin)}},
		"accessors": []any{
			map[string]any{"bufferView": 0, "byteOffset": 0, "componentType": 5126, "count": len(times), "type": "SCALAR", "max": []float64{float64(times[len(times)-1])}},
			map[string]any{"bufferView": 0, "byteOffset": len(times) * 4, "componentType": 5126, "count": oc, "type": "VEC3"},
		},
		"animations": []any{map[string]any{
			"name":     "Move",
			"samplers": []any{map[string]any{"input": 0, "output": 1}},
			"channels": []any{map[string]any{"sampler": 0, "target": map[string]any{"node": 0, "path": "translation"}}},
		}},
	}
	return glbFromDoc(t, doc, bin)
}

func TestCheckedAccessorSpanRejectsBadSpans(t *testing.T) {
	cases := []struct {
		name                                            string
		count, item, stride, accOff, viewOff, view, buf int
		wantErr                                         bool
	}{
		{name: "negative count", count: -1, item: 4, stride: 4, buf: 16, wantErr: true},
		{name: "stride below element", count: 3, item: 12, stride: 4, buf: 64, wantErr: true},
		{name: "past buffer", count: 4, item: 4, stride: 4, buf: 12, wantErr: true},
		{name: "past view", count: 4, item: 4, stride: 4, view: 8, buf: 64, wantErr: true},
		{name: "negative offset", count: 2, item: 4, stride: 4, accOff: -4, buf: 64, wantErr: true},
		{name: "overflow", count: math.MaxInt / 2, item: 4, stride: 8, buf: 64, wantErr: true},
		{name: "valid interleaved", count: 4, item: 4, stride: 8, buf: 64},
		{name: "valid in view", count: 2, item: 4, stride: 4, accOff: 4, viewOff: 8, view: 16, buf: 64},
	}
	for _, tc := range cases {
		err := checkedAccessorSpan(tc.count, tc.item, tc.stride, tc.accOff, tc.viewOff, tc.view, tc.buf)
		if tc.wantErr && err == nil {
			t.Errorf("%s: accepted, want error", tc.name)
		}
		if !tc.wantErr && err != nil {
			t.Errorf("%s: rejected: %v", tc.name, err)
		}
	}
}

func buildWeightsTestGLB(t *testing.T, floats []float32, outputCount, outputOffset, stride int) []byte {
	t.Helper()
	bin := float32Bin(floats)
	view := map[string]any{"buffer": 0, "byteOffset": 0, "byteLength": len(bin)}
	if stride > 0 {
		view["byteStride"] = stride
	}
	doc := map[string]any{
		"asset":       map[string]any{"version": "2.0"},
		"nodes":       []any{map[string]any{"name": "Head", "mesh": 0}},
		"meshes":      []any{map[string]any{"name": "HeadMesh"}},
		"bufferViews": []any{view},
		"buffers":     []any{map[string]any{"byteLength": len(bin)}},
		"accessors": []any{
			map[string]any{"bufferView": 0, "byteOffset": 0, "componentType": 5126, "count": 2, "type": "SCALAR", "max": []float64{1}},
			map[string]any{"bufferView": 0, "byteOffset": outputOffset, "componentType": 5126, "count": outputCount, "type": "SCALAR"},
		},
		"animations": []any{map[string]any{
			"name":     "Facial",
			"samplers": []any{map[string]any{"input": 0, "output": 1, "interpolation": "LINEAR"}},
			"channels": []any{map[string]any{"sampler": 0, "target": map[string]any{"node": 0, "path": "weights"}}},
		}},
	}
	return glbFromDoc(t, doc, bin)
}

func TestMorphTracksRejectsBadAccessorSpans(t *testing.T) {
	negative := buildWeightsTestGLB(t, []float32{0, 1, 0, 0}, -1, 8, 0)
	if _, err := MorphTracks(negative, "Facial"); err == nil {
		t.Fatal("morph accessor with negative count was accepted")
	}
	short := buildWeightsTestGLB(t, []float32{0, 1, 0, 0}, 100000, 8, 0)
	if _, err := MorphTracks(short, "Facial"); err == nil {
		t.Fatal("morph accessor past its buffer was accepted")
	}
	// Valid interleaved accessor: values stride past junk floats.
	interleaved := buildWeightsTestGLB(t, []float32{0, 1, 0, 9, 0.2, 9, 1, 9, 0.8, 9}, 4, 8, 8)
	tracks, err := MorphTracks(interleaved, "Facial")
	if err != nil {
		t.Fatalf("MorphTracks interleaved: %v", err)
	}
	if len(tracks) != 1 || tracks[0].TargetCount != 2 || len(tracks[0].Values) != 4 {
		t.Fatalf("interleaved track = %+v", tracks)
	}
	for i, want := range []float64{0, 0.2, 1, 0.8} {
		if math.Abs(tracks[0].Values[i]-want) > 1e-6 {
			t.Fatalf("value %d = %v, want %v", i, tracks[0].Values[i], want)
		}
	}
	// The float root reader shares the same validation.
	badRoot := buildRootTestGLB(t, []float32{0, 1}, []float32{0, 0, 0, 0, 0, 1}, nil, -1)
	if _, err := RootPath(badRoot, "Move", "", 30); err == nil {
		t.Fatal("root accessor with negative count was accepted")
	}
}

func TestRootParentsRejectsCycles(t *testing.T) {
	for name, js := range map[string]string{
		"self": `{"nodes":[{"name":"a","children":[0]}]}`,
		"pair": `{"nodes":[{"name":"a","children":[1]},{"name":"b","children":[0]}]}`,
	} {
		var doc rootDoc
		if err := json.Unmarshal([]byte(js), &doc); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if _, err := rootParents(&doc); err == nil {
			t.Errorf("%s cycle accepted", name)
		}
	}
	var doc rootDoc
	if err := json.Unmarshal([]byte(`{"nodes":[{"children":[1]},{"children":[2]},{}]}`), &doc); err != nil {
		t.Fatal(err)
	}
	parent, err := rootParents(&doc)
	if err != nil {
		t.Fatalf("valid chain rejected: %v", err)
	}
	if len(parent) != 3 || parent[0] != -1 || parent[1] != 0 || parent[2] != 1 {
		t.Fatalf("parents = %v, want [-1 0 1]", parent)
	}

	cyclic := buildRootTestGLB(t, []float32{1, 2}, []float32{0, 0, 0, 0, 0, 2}, []int{0}, 0)
	if _, err := RootPath(cyclic, "Move", "", 30); err == nil {
		t.Fatal("RootPath accepted a self-parenting node")
	}
	if _, err := RootMotion(cyclic, "Move", "", 30); err == nil {
		t.Fatal("RootMotion accepted a self-parenting node")
	}
}

func TestRootSampleTimesStayInsideTrack(t *testing.T) {
	short, err := rootSampleTimes([]float64{0, 1e-7}, 1)
	if err != nil {
		t.Fatalf("short rootSampleTimes: %v", err)
	}
	if len(short) != 2 || short[0] != 0 || short[1] != 1e-7 {
		t.Fatalf("short rootSampleTimes = %v, want [0 1e-7]", short)
	}
	shortAfterOffset, err := rootSampleTimes([]float64{1, float64(float32(1.0000001))}, 1)
	if err != nil {
		t.Fatalf("offset short rootSampleTimes: %v", err)
	}
	if len(shortAfterOffset) != 2 || shortAfterOffset[0] != 1 || shortAfterOffset[1] != float64(float32(1.0000001)) {
		t.Fatalf("offset short rootSampleTimes = %v, want start and exact end", shortAfterOffset)
	}

	gridEnd := float64(float32(1.2))
	onGrid, err := rootSampleTimes([]float64{0, gridEnd}, 30)
	if err != nil {
		t.Fatalf("on-grid rootSampleTimes: %v", err)
	}
	if len(onGrid) != 37 || onGrid[35] != 35.0/30 || onGrid[36] != gridEnd {
		t.Fatalf("on-grid rootSampleTimes = %v, want 37 samples ending exactly at %v", onGrid, gridEnd)
	}

	cases := []struct {
		name  string
		times []float32
		want  []float64
	}{
		{name: "endpoint on sample", times: []float32{1, 2}, want: []float64{1, 1.5, 2}},
		{name: "endpoint between samples", times: []float32{1, 1.75}, want: []float64{1, 1.5, 1.75}},
	}
	for _, tc := range cases {
		values := make([]float32, 0, len(tc.times)*3)
		for i := range tc.times {
			values = append(values, 0, 0, float32(i))
		}
		data := buildRootTestGLB(t, tc.times, values, nil, 0)

		path, err := RootPath(data, "Move", "", 2)
		if err != nil {
			t.Fatalf("%s RootPath: %v", tc.name, err)
		}
		if len(path) != len(tc.want) {
			t.Fatalf("%s RootPath keys = %+v, want times %v", tc.name, path, tc.want)
		}
		for i, want := range tc.want {
			if math.Abs(path[i].T-want) > 1e-9 {
				t.Fatalf("%s RootPath key %d T = %v, want %v (all %+v)", tc.name, i, path[i].T, want, path)
			}
		}

		motion, err := RootMotion(data, "Move", "", 2)
		if err != nil {
			t.Fatalf("%s RootMotion: %v", tc.name, err)
		}
		if len(motion) != len(tc.want) {
			t.Fatalf("%s RootMotion keys = %+v, want times %v", tc.name, motion, tc.want)
		}
		for i, want := range tc.want {
			if math.Abs(motion[i].T-want) > 1e-9 {
				t.Fatalf("%s RootMotion key %d T = %v, want %v (all %+v)", tc.name, i, motion[i].T, want, motion)
			}
		}
	}
}

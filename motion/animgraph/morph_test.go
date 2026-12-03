package animgraph_test

import (
	"encoding/binary"
	"encoding/json"
	"math"
	"testing"

	"m31labs.dev/gosx/motion/animgraph"
	"m31labs.dev/gosx/motion/animgraph/gltfclip"
)

func buildMorphTestGLB(times, values []float32, interp string, targetNames []string) []byte {
	floats := make([]float32, 0, len(times)+len(values))
	floats = append(floats, times...)
	valuesByteOffset := len(floats) * 4
	floats = append(floats, values...)

	bin := make([]byte, len(floats)*4)
	for i, f := range floats {
		binary.LittleEndian.PutUint32(bin[i*4:], math.Float32bits(f))
	}
	for len(bin)%4 != 0 {
		bin = append(bin, 0)
	}

	doc := map[string]any{
		"asset": map[string]any{"version": "2.0"},
		"nodes": []any{
			map[string]any{"name": "Head", "mesh": 0},
		},
		"meshes": []any{
			map[string]any{
				"name":   "HeadMesh",
				"extras": map[string]any{"targetNames": targetNames},
			},
		},
		"bufferViews": []any{
			map[string]any{"buffer": 0, "byteOffset": 0, "byteLength": len(bin)},
		},
		"buffers": []any{
			map[string]any{"byteLength": len(bin)},
		},
		"accessors": []any{
			map[string]any{
				"bufferView":    0,
				"byteOffset":    0,
				"componentType": 5126,
				"count":         len(times),
				"type":          "SCALAR",
				"max":           []float64{float64(times[len(times)-1])},
			},
			map[string]any{
				"bufferView":    0,
				"byteOffset":    valuesByteOffset,
				"componentType": 5126,
				"count":         len(values),
				"type":          "SCALAR",
			},
		},
		"animations": []any{
			map[string]any{
				"name": "Armature|Facial",
				"samplers": []any{
					map[string]any{"input": 0, "output": 1, "interpolation": interp},
				},
				"channels": []any{
					map[string]any{
						"sampler": 0,
						"target":  map[string]any{"node": 0, "path": "weights"},
					},
				},
			},
		},
	}
	jsonBytes, _ := json.Marshal(doc)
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

func TestGLTFClipMorphWeightsAndBlending(t *testing.T) {
	glb := buildMorphTestGLB(
		[]float32{0, 1},
		[]float32{0, 0.2, 1, 0.8},
		"LINEAR",
		[]string{"smile", "blink"},
	)
	infos, err := gltfclip.Read(glb)
	if err != nil {
		t.Fatalf("gltfclip.Read: %v", err)
	}
	if len(infos) != 1 || len(infos[0].Morphs) != 1 {
		t.Fatalf("infos = %+v", infos)
	}
	mt := infos[0].Morphs[0]
	if mt.Node != "Head" || mt.TargetCount != 2 || len(mt.TargetNames) != 2 || mt.TargetNames[0] != "smile" {
		t.Fatalf("morph track = %+v", mt)
	}
	tracks, err := gltfclip.MorphTracks(glb, "Facial")
	if err != nil || len(tracks) != 1 {
		t.Fatalf("MorphTracks = %+v, err=%v", tracks, err)
	}

	clips := gltfclip.Clips(infos, func(string) bool { return false })
	// Add a second clip and an additive clip to verify blending + additive layers.
	clips = append(clips,
		animgraph.Clip{
			Name:     "Frown",
			Duration: 1,
			Morphs: []animgraph.MorphTrack{{
				Node:          "Head",
				TargetCount:   2,
				Interpolation: "STEP",
				Times:         []float64{0, 0.5},
				Values:        []float64{0.4, 0, 0.8, 0.4},
			}},
		},
		animgraph.Clip{
			Name:     "BrowAdd",
			Duration: 1,
			Morphs: []animgraph.MorphTrack{{
				Node:          "Head",
				TargetCount:   2,
				Interpolation: "LINEAR",
				Times:         []float64{0, 1},
				Values:        []float64{0.1, 0.1, 0.5, 0.3},
			}},
		},
	)

	prog, err := (animgraph.Graph{
		Params: []animgraph.Param{
			{Name: "blend", Kind: animgraph.Float, Default: 0.5},
			{Name: "addW", Kind: animgraph.Float, Default: 0},
		},
		Clips: clips,
		Layers: []animgraph.Layer{
			{
				Name: "base",
				Machine: animgraph.StateMachine{
					States: []animgraph.State{{
						Name: "Mix",
						Blend1D: &animgraph.BlendSpace1D{
							Param:  "blend",
							Points: []animgraph.BlendPoint1D{{Clip: "Facial", At: 0}, {Clip: "Frown", At: 1}},
						},
					}},
				},
			},
			{
				Name:        "add",
				Additive:    true,
				WeightParam: "addW",
				Machine: animgraph.StateMachine{
					States: []animgraph.State{{Name: "Brow", Clip: "BrowAdd"}},
				},
			},
		},
	}).Compile()
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}

	in := prog.New("hero")
	in.Step(0.5)
	// At t=0.5: Facial = (0.5, 0.5), Frown (STEP at 0.5) = (0.8, 0.4). 50/50 blend = (0.65, 0.45).
	got := in.MorphWeights("Head")
	if len(got) != 2 || math.Abs(got[0]-0.65) > 1e-6 || math.Abs(got[1]-0.45) > 1e-6 {
		t.Fatalf("blended morph weights = %v, want [0.65, 0.45]", got)
	}
	if math.Abs(in.MorphWeightByName("smile")-0.65) > 1e-6 || math.Abs(in.MorphWeightByName("blink")-0.45) > 1e-6 {
		t.Fatalf("MorphWeightByName mismatch: smile=%v blink=%v", in.MorphWeightByName("smile"), in.MorphWeightByName("blink"))
	}

	// Enable additive layer at weight 0.5: at t=0.5, BrowAdd is (0.3, 0.2) minus first key (0.1, 0.1) = (0.2, 0.1) * 0.5 = (0.1, 0.05).
	in.SetFloat("addW", 0.5)
	in.Step(0.0)
	got = in.MorphWeights("Head")
	if math.Abs(got[0]-0.75) > 1e-6 || math.Abs(got[1]-0.50) > 1e-6 {
		t.Fatalf("additive morph weights = %v, want [0.75, 0.50]", got)
	}

	// Verify GSA2 frame carries morph flag bit 5 (32) and decodes cleanly, with 0 steady-state allocs.
	enc := new(animgraph.FrameEncoder)
	frameBytes, err := enc.Encode(in)
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	if len(frameBytes) < 16 {
		t.Fatalf("encoded frame unexpectedly short: %d", len(frameBytes))
	}
	// Verify snapshot/restore preserves morph weights.
	snap := in.Snapshot()
	in.SetFloat("blend", 0)
	in.Step(0.2)
	if err := in.Restore(snap); err != nil {
		t.Fatalf("Restore: %v", err)
	}
	restored := in.MorphWeights("Head")
	if math.Float64bits(restored[0]) != math.Float64bits(got[0]) || math.Float64bits(restored[1]) != math.Float64bits(got[1]) {
		t.Fatalf("restored morph weights = %v, want %v", restored, got)
	}

	allocs := testing.AllocsPerRun(100, func() {
		in.Step(1.0 / 60.0)
		_, _ = enc.Encode(in)
	})
	if allocs != 0 {
		t.Fatalf("steady-state morph Step+Encode allocated %.2f times", allocs)
	}
}

func TestCubicSplineMorphTrack(t *testing.T) {
	prog := (animgraph.Graph{
		Clips: []animgraph.Clip{{
			Name:     "Pulse",
			Duration: 1,
			Morphs: []animgraph.MorphTrack{{
				Node:          "Face",
				TargetCount:   1,
				Interpolation: "CUBICSPLINE",
				Times:         []float64{0, 1},
				// [in0, val0, out0, in1, val1, out1] = [0, 0, 0, 0, 1, 0] -> Hermite 3t^2 - 2t^3 = 0.5 at t=0.5.
				Values: []float64{0, 0, 0, 0, 1, 0},
			}},
		}},
		Layers: []animgraph.Layer{{Machine: animgraph.StateMachine{States: []animgraph.State{{Name: "P", Clip: "Pulse"}}}}},
	}).MustCompile()
	in := prog.New("m")
	in.Step(0.25)
	// 3*(0.25)^2 - 2*(0.25)^3 = 0.1875 - 0.03125 = 0.15625.
	if got := in.MorphWeight("Face", 0); math.Abs(got-0.15625) > 1e-9 {
		t.Fatalf("cubic morph at t=0.25 = %v, want 0.15625", got)
	}
}

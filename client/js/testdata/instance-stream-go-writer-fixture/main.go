// Command instance-stream-go-writer-fixture writes real
// scene.InstanceStreamFrame.Encode() output as base64 JSON on stdout, so the
// JS decoder (client/runtime/scene3d/instance-stream.ts) can be tested
// against bytes the real Go encoder produced instead of a JS-side
// reimplementation of the wire format that could share the same bug.
package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"

	"m31labs.dev/gosx/scene"
)

type fixture struct {
	Name  string `json:"name"`
	Bytes string `json:"bytes"`
	// Decoded is the Go reference decode of a quantized frame, which the JS
	// decoder and the GPU expansion must match.
	Decoded []scene.InstanceTRS `json:"decoded,omitempty"`
	// Inputs are the instances the quantized frame was built from. The bench
	// script's JS encoder must produce the same bytes from them.
	Inputs []scene.InstanceTRS `json:"inputs,omitempty"`
}

func main() {
	frames := []struct {
		name  string
		frame scene.InstanceStreamFrame
	}{
		{
			// A 12-byte id: already 4-byte aligned, so the encoder adds no id
			// padding. Two instances of InstanceStreamTransform (16 floats each).
			name: "aligned-id-transform",
			frame: scene.InstanceStreamFrame{
				BatchID:  "crowd-actors",
				Revision: 3,
				Kind:     scene.InstanceStreamTransform,
				Count:    2,
				Data:     sequentialFloats(2 * scene.InstanceStreamTransform.Stride()),
			},
		},
		{
			// A 2-byte id: NOT 4-byte aligned, so the JS decoder must skip the
			// encoder's 2 zero pad bytes to find the payload.
			name: "padded-id-transform-color",
			frame: scene.InstanceStreamFrame{
				BatchID:  "ab",
				Revision: 9001,
				Kind:     scene.InstanceStreamTransformColor,
				Count:    1,
				Data:     sequentialFloats(scene.InstanceStreamTransformColor.Stride()),
			},
		},
		{
			// Zero instances: a valid, empty frame (a batch that streams but
			// currently has nothing to draw).
			name: "zero-count-skinned-pose",
			frame: scene.InstanceStreamFrame{
				BatchID:  "crowd",
				Revision: 1,
				Kind:     scene.InstanceStreamSkinnedPose,
				Count:    0,
				Data:     nil,
			},
		},
	}
	for i, count := range []int{2, 1, 0, 3, 2} {
		frame := scene.InstanceStreamFrame{BatchID: "tinted", Revision: uint64(i + 1)}
		instances := make([]scene.InstanceTransformColor, count)
		for n := range instances {
			instances[n].Transform = [16]float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, float32(n) * 2, float32(i), 0, 1}
			instances[n].Color = [4]float32{float32(n) * .25, float32(i) * .2, .5, 1}
		}
		frame.SetTransformColors(instances)
		frames = append(frames, struct {
			name  string
			frame scene.InstanceStreamFrame
		}{fmt.Sprintf("tinted-%d", i+1), frame})
	}

	quantizedInputs := []scene.InstanceTRS{
		{Position: [3]float32{-12.5, 3, 40}, Rotation: [4]float32{0, 0.7071068, 0, 0.7071068}, Scale: [3]float32{1, 2, 0.5}, Color: [4]float32{1, 0.5, 0.25, 1}},
		{Position: [3]float32{100, -7.25, 0.125}, Rotation: [4]float32{0.5, -0.5, 0.5, 0.5}, Scale: [3]float32{0.25, 0.25, 0.25}, Color: [4]float32{0, 0, 0, 0.5}},
		{Position: [3]float32{0, 0, 0}, Rotation: [4]float32{0.3, 0.1, -0.9, 0.3}, Scale: [3]float32{3, 3, 3}, Color: [4]float32{0.1, 0.9, 0.3, 1}},
	}
	quantized := scene.InstanceStreamFrame{BatchID: "swarm", Revision: 4}
	if err := quantized.SetQuantizedTRS(quantizedInputs); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	decoded, err := quantized.QuantizedTRS()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	frames = append(frames, struct {
		name  string
		frame scene.InstanceStreamFrame
	}{"quantized-trs", quantized})

	out := make([]fixture, 0, len(frames))
	for _, f := range frames {
		encoded, err := f.frame.Encode()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		entry := fixture{Name: f.name, Bytes: base64.StdEncoding.EncodeToString(encoded)}
		if f.name == "quantized-trs" {
			entry.Decoded = decoded
			entry.Inputs = quantizedInputs
		}
		out = append(out, entry)
	}

	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func sequentialFloats(n int) []float32 {
	data := make([]float32, n)
	for i := range data {
		data[i] = float32(i) * 0.5
	}
	return data
}

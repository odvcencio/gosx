package scene

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestSplatStreamEncodingAndIRMapping(t *testing.T) {
	visible := false
	opacity := .5
	tint := [3]float64{.1, .2, .3}
	stream := &SplatStreamConfig{Manifest: "index.json", Budget: ResidencyBudget{MaxResidentBytes: 12}, MinPixelRadius: 2, Segments: []SplatSegment{{SegmentID: 7, Edit: SplatSegmentEdit{Visible: &visible, Opacity: &opacity, Tint: &tint}}}}
	data, err := json.Marshal(stream)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"manifest":"index.json"`, `"budget":{"maxResidentBytes":12}`, `"minPixelRadius":2`, `"segmentId":7`, `"visible":false`, `"opacity":0.5`, `"tint":[0.1,0.2,0.3]`} {
		if !strings.Contains(string(data), want) {
			t.Fatalf("encoding %s missing %s", data, want)
		}
	}
	record := SplatIR{ID: "s", Src: "pages.bin", Stream: stream, Relight: &SplatRelightConfig{Model: "model"}}
	node := splatToIRNode(record)
	if node.Splat.Stream != stream || node.Splat.Relight != record.Relight {
		t.Fatalf("stream/relight not preserved: %+v", node.Splat)
	}
}

func TestSplatStreamValidation(t *testing.T) {
	valid := func() IRSplatNode {
		return IRSplatNode{Src: "pages.bin", Stream: &SplatStreamConfig{Manifest: "manifest.json"}}
	}
	cases := []struct {
		name   string
		mutate func(*IRSplatNode)
	}{
		{"missing manifest", func(s *IRSplatNode) { s.Stream.Manifest = " " }},
		{"negative radius", func(s *IRSplatNode) { s.Stream.MinPixelRadius = -1 }},
		{"nan radius", func(s *IRSplatNode) { s.Stream.MinPixelRadius = math.NaN() }},
		{"infinite radius", func(s *IRSplatNode) { s.Stream.MinPixelRadius = math.Inf(1) }},
		{"deformable", func(s *IRSplatNode) { s.Deformable = &SplatDeformConfig{Enabled: true} }},
		{"opacity", func(s *IRSplatNode) {
			v := 1.1
			s.Stream.Segments = []SplatSegment{{Edit: SplatSegmentEdit{Opacity: &v}}}
		}},
		{"tint", func(s *IRSplatNode) {
			v := [3]float64{0, math.NaN(), 1}
			s.Stream.Segments = []SplatSegment{{Edit: SplatSegmentEdit{Tint: &v}}}
		}},
		{"duplicate IDs", func(s *IRSplatNode) { s.Stream.Segments = []SplatSegment{{SegmentID: 2}, {SegmentID: 2}} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := valid()
			tc.mutate(&s)
			if err := ValidateSplat(s); err == nil {
				t.Fatal("expected validation failure")
			}
		})
	}
	good := valid()
	good.Relight = &SplatRelightConfig{Model: "model"}
	if err := ValidateSplat(good); err != nil {
		t.Fatalf("relighting rejected: %v", err)
	}
}

func TestSplatStreamDiffVersusTransform(t *testing.T) {
	a := SplatIR{ID: "s", Src: "pages.bin", Stream: &SplatStreamConfig{Manifest: "a.json"}}
	b := a
	b.X = 1
	if _, ok := splatTransformPatch(&a, &b); !ok {
		t.Fatal("transform-only change not recognized")
	}
	b = a
	b.Stream = &SplatStreamConfig{Manifest: "b.json"}
	if _, ok := splatTransformPatch(&a, &b); ok {
		t.Fatal("stream config change treated as transform-only")
	}
}

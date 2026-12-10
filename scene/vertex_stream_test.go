package scene

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

// Vertex streams go on the wire at float32 precision: every value reads back
// as the float32 the browser uploads, the JSON is far smaller than float64
// digits, and both vertex encoders (the typed IR and the legacy props map)
// write the same thing.
func TestVertexStreamsWriteFloat32Precision(t *testing.T) {
	values := make([]float64, 0, 3000)
	for i := 0; i < 3000; i++ {
		values = append(values, 0.052+0.0205*math.Cos(float64(i)*0.37))
	}
	v := &MeshVertices{Positions: values, Normals: values, Count: len(values) / 3}

	typed, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	legacy, err := json.Marshal(legacyMeshVertices(v))
	if err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string][]byte{"typed": typed, "legacy": legacy} {
		var back struct {
			Positions []float64 `json:"positions"`
			Normals   []float64 `json:"normals"`
		}
		if err := json.Unmarshal(data, &back); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if len(back.Positions) != len(values) || len(back.Normals) != len(values) {
			t.Fatalf("%s: read back %d positions and %d normals, want %d", name, len(back.Positions), len(back.Normals), len(values))
		}
		for i, want := range values {
			if float32(back.Positions[i]) != float32(want) {
				t.Fatalf("%s: position %d reads back as %v, want the float32 %v", name, i, back.Positions[i], float32(want))
			}
		}
	}
	full, _ := json.Marshal(map[string][]float64{"positions": values, "normals": values})
	if len(typed) > len(full)*7/10 {
		t.Errorf("float32 streams take %d bytes against %d at float64 precision; want at least 30%% smaller", len(typed), len(full))
	}
}

func TestVertexStreamEdgeValues(t *testing.T) {
	data, err := json.Marshal(vertexStream{0.1, 1e-9, 1, -2.5})
	if err != nil {
		t.Fatal(err)
	}
	if got := string(data); got != "[0.1,1e-9,1,-2.5]" {
		t.Errorf("stream encodes as %s, want [0.1,1e-9,1,-2.5]", got)
	}
	// Beyond float32's range the value keeps float64 precision instead of
	// turning into an infinity.
	data, err = json.Marshal(vertexStream{1, 1e300})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "1e+300") {
		t.Errorf("an out-of-range value encodes as %s; it must keep its float64 value", data)
	}
	if _, err := json.Marshal(vertexStream{math.NaN()}); err == nil {
		t.Error("NaN encoded without an error; it must fail as encoding/json does")
	}
	if data, _ := json.Marshal(struct {
		S vertexStream `json:"s,omitempty"`
	}{}); string(data) != "{}" {
		t.Errorf("an empty stream with omitempty encodes as %s, want {}", data)
	}
}

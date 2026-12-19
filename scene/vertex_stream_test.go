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

func TestVertexStreamMeshWireParity(t *testing.T) {
	legacyEncode := func(v MeshVertices) ([]byte, error) {
		type fields MeshVertices
		return json.Marshal(struct {
			Positions vertexStream `json:"positions,omitempty"`
			Normals   vertexStream `json:"normals,omitempty"`
			UVs       vertexStream `json:"uvs,omitempty"`
			Tangents  vertexStream `json:"tangents,omitempty"`
			*fields
		}{v.Positions, v.Normals, v.UVs, v.Tangents, (*fields)(&v)})
	}
	revision := uint64(17)
	cases := []struct {
		name string
		mesh MeshVertices
	}{
		{name: "zero struct"},
		{
			name: "nonnil empty streams",
			mesh: MeshVertices{
				Positions: []float64{}, Normals: []float64{},
				UVs: []float64{}, Tangents: []float64{},
			},
		},
		{
			name: "all streams and retained metadata",
			mesh: MeshVertices{
				Positions: []float64{0.1, -2.5, 1e-9},
				Normals:   []float64{0, 1, 0},
				UVs:       []float64{0.25, 0.75},
				Tangents:  []float64{1, 0, 0, 1},
				Indices:   []uint32{0, 1, 2},
				Count:     3,
				Immutable: true,
				Revision:  &revision,
			},
		},
		{
			name: "float32 boundaries and tiny values",
			mesh: MeshVertices{
				Positions: []float64{float64(math.Nextafter32(math.MaxFloat32, 0)), 1e-40, 1e-300},
				Count:     1,
			},
		},
		{
			name: "finite float32 overflow fallback",
			mesh: MeshVertices{Positions: []float64{float64(math.MaxFloat32) * 2}, Count: 1},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := json.Marshal(tc.mesh)
			if err != nil {
				t.Fatalf("marshal current mesh: %v", err)
			}
			want, err := legacyEncode(tc.mesh)
			if err != nil {
				t.Fatalf("marshal legacy mesh: %v", err)
			}
			if string(got) != string(want) {
				t.Errorf("mesh JSON differs from legacy encoding:\n got: %s\nwant: %s", got, want)
			}
		})
	}

	for _, tc := range []struct {
		name  string
		value vertexStream
		want  string
	}{
		{name: "nil", value: nil, want: "null"},
		{name: "empty", value: vertexStream{}, want: "[]"},
	} {
		data, err := json.Marshal(tc.value)
		if err != nil {
			t.Fatalf("marshal standalone %s stream: %v", tc.name, err)
		}
		legacy, err := json.Marshal([]float64(tc.value))
		if err != nil {
			t.Fatalf("marshal legacy standalone %s stream: %v", tc.name, err)
		}
		if string(data) != tc.want || string(data) != string(legacy) {
			t.Errorf("standalone %s stream encodes as %s, want legacy %s", tc.name, data, legacy)
		}
	}

	for _, value := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		mesh := MeshVertices{Positions: []float64{value}, Count: 1}
		if _, err := json.Marshal(mesh); err == nil {
			t.Errorf("current mesh encoder accepted non-finite value %v", value)
		}
		if _, err := legacyEncode(mesh); err == nil {
			t.Errorf("legacy mesh encoder accepted non-finite value %v", value)
		}
	}
}

func BenchmarkVertexStreamMesh(b *testing.B) {
	const vertices = 4096
	mesh := MeshVertices{
		Positions: make([]float64, vertices*3),
		Normals:   make([]float64, vertices*3),
		UVs:       make([]float64, vertices*2),
		Tangents:  make([]float64, vertices*4),
		Indices:   make([]uint32, vertices/3*3),
		Count:     vertices,
	}
	for i := 0; i < vertices; i++ {
		mesh.Positions[i*3] = float64(i) * 0.125
		mesh.Positions[i*3+1] = float64(i%17) * -0.25
		mesh.Positions[i*3+2] = float64(i%31) * 0.5
		mesh.Normals[i*3+1] = 1
		mesh.UVs[i*2] = float64(i%64) / 64
		mesh.UVs[i*2+1] = float64(i%32) / 32
		mesh.Tangents[i*4] = 1
		mesh.Tangents[i*4+3] = 1
		if i < len(mesh.Indices) {
			mesh.Indices[i] = uint32(i)
		}
	}

	b.ReportAllocs()
	b.SetBytes(int64(vertices*12*4 + len(mesh.Indices)*4))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := json.Marshal(mesh); err != nil {
			b.Fatal(err)
		}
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

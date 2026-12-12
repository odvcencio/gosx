package scene

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestSceneGeometryHashKeepsAssetIdentity(t *testing.T) {
	legacy := func(v *MeshVertices) string {
		var stream bytes.Buffer
		for _, values := range [][]float64{v.Positions, v.Normals, v.UVs, v.Tangents} {
			binary.Write(&stream, binary.LittleEndian, uint64(len(values)))
			binary.Write(&stream, binary.LittleEndian, values)
		}
		binary.Write(&stream, binary.LittleEndian, uint64(len(v.Indices)))
		for _, index := range v.Indices {
			binary.Write(&stream, binary.LittleEndian, uint64(index))
		}
		binary.Write(&stream, binary.LittleEndian, uint64(v.Count))
		for _, enabled := range []bool{v.Immutable, v.Dynamic, v.Revision != nil} {
			binary.Write(&stream, binary.LittleEndian, enabled)
		}
		if v.Revision != nil {
			binary.Write(&stream, binary.LittleEndian, *v.Revision)
		}
		hash := sha256.Sum256(stream.Bytes())
		return hex.EncodeToString(hash[:]) + ".json"
	}
	for _, size := range []int{0, 1, 506, 507, 508, 509, 510, 511, 512, 513, 4096} {
		v := &MeshVertices{Count: size, Indices: []uint32{0, 17, math.MaxUint32}, Tangents: []float64{math.Copysign(0, -1), math.Inf(1), math.Float64frombits(0x7ff8000000000001)}}
		for i := 0; i < size; i++ {
			v.Positions = append(v.Positions, float64(i)/7)
		}
		for _, mode := range []int{0, 1, 2} {
			v.Immutable, v.Dynamic = mode == 1, mode == 2
			if mode != 0 {
				revision := uint64(math.MaxUint64)
				v.Revision = &revision
			}
			if got, want := GeometryHash(v), legacy(v); got != want {
				t.Fatalf("size=%d mode=%d: hash %s, want %s", size, mode, got, want)
			}
		}
	}
}

// Props.GeometryAssets takes large immutable vertex data out of the page:
// the instanced mesh carries a verticesURL the store serves, a small mesh
// stays inline, dynamic geometry stays inline, and the props are not
// changed.
func TestPropsGeometryAssetsExternaliseLargeImmutableMeshes(t *testing.T) {
	big := BufferGeometry{Immutable: true, Revision: 1}
	for i := 0; i < 3000; i++ {
		f := float64(i)
		big.Positions = append(big.Positions, f*0.001, f*0.002, f*0.003)
		big.Normals = append(big.Normals, 0, 1, 0)
	}
	small := BufferGeometry{Immutable: true, Revision: 1, Positions: []float64{0, 0, 0, 1, 0, 0, 0, 1, 0}}
	dynamic := big
	dynamic.Immutable, dynamic.Dynamic, dynamic.Revision = false, true, 0
	assets := NewGeometryAssets("/gosx/geometry", 64<<20)
	props := Props{
		GeometryAssets: assets,
		Graph: NewGraph(
			InstancedMesh{ID: "big", Count: 1, Geometry: big, Material: StandardMaterial{Color: "#fff"}},
			InstancedMesh{ID: "small", Count: 1, Geometry: small, Material: StandardMaterial{Color: "#fff"}},
			InstancedMesh{ID: "moving", Count: 1, Geometry: dynamic, Material: StandardMaterial{Color: "#fff"}},
		),
	}
	data, err := props.MarshalJSON()
	if err != nil {
		t.Fatal(err)
	}
	var page struct {
		Scene struct {
			InstancedMeshes []struct {
				ID          string          `json:"id"`
				Vertices    json.RawMessage `json:"vertices"`
				VerticesURL string          `json:"verticesURL"`
			} `json:"instancedMeshes"`
		} `json:"scene"`
	}
	if err := json.Unmarshal(data, &page); err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for i, m := range page.Scene.InstancedMeshes {
		got[m.ID] = i
	}
	bigIR := page.Scene.InstancedMeshes[got["big"]]
	if bigIR.VerticesURL == "" || len(bigIR.Vertices) != 0 {
		t.Fatalf("large immutable mesh: url %q, %d inline bytes; want a URL and no inline data", bigIR.VerticesURL, len(bigIR.Vertices))
	}
	if !strings.HasPrefix(bigIR.VerticesURL, "/gosx/geometry/") {
		t.Fatalf("url %q is not under the store's prefix", bigIR.VerticesURL)
	}
	for _, id := range []string{"small", "moving"} {
		m := page.Scene.InstancedMeshes[got[id]]
		if m.VerticesURL != "" || len(m.Vertices) == 0 {
			t.Errorf("%s: url %q, %d inline bytes; want it inline", id, m.VerticesURL, len(m.Vertices))
		}
	}
	// The store holds the data the URL names. (ServeHTTP is not built for
	// js/wasm, so the test reads the store directly.)
	assets.mu.Lock()
	entry, ok := assets.geometry[strings.TrimPrefix(bigIR.VerticesURL, assets.Prefix())]
	assets.mu.Unlock()
	if !ok || !strings.Contains(string(entry.data), `"count":3000`) {
		t.Fatalf("store holds %v for %s; want the mesh's vertex data", ok, bigIR.VerticesURL)
	}
	if again, _ := props.MarshalJSON(); string(again) != string(data) {
		t.Error("a second marshal differs: externalising changed the props")
	}
}

func TestCachedSmallMeshStaysInline(t *testing.T) {
	a := NewGeometryAssets("/gosx/geometry", 1<<20)
	v := &MeshVertices{Positions: []float64{0, 0, 0, 1, 0, 0, 0, 1, 0}, Count: 3, Immutable: true}
	if u, _ := a.Intern(v); u == "" {
		t.Fatal("expected retained geometry")
	}
	if u := a.internLarge(v); u != "" {
		t.Fatal("small retained mesh externalized", u)
	}
}

func TestCheckedGeometryDelivery(t *testing.T) {
	g := BufferGeometry{Immutable: true, Revision: 1, Positions: make([]float64, 9000)}
	p := Props{Graph: NewGraph(Mesh{ID: "static", Geometry: g, Material: StandardMaterial{}}), GeometryAssets: NewGeometryAssets("/gosx/geometry", 1<<20)}
	checked, err := p.CheckedSpreadProps()
	if err != nil {
		t.Fatal(err)
	}
	got := string(checked["scene"].(json.RawMessage))
	if !strings.Contains(got, "verticesURL") || strings.Contains(got, "positions") {
		t.Fatal("checked spread inlined external geometry")
	}
	if want := string(p.GoSXSpreadProps()["scene"].(json.RawMessage)); got != want {
		t.Fatal("checked and fast geometry delivery differ")
	}
}

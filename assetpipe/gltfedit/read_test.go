package gltfedit

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/meshopt"
)

// packedDocument returns a triangle whose positions and indices are compressed.
func packedDocument(t *testing.T, positions []float64, indices []uint32, patch func(extension map[string]any)) *Document {
	t.Helper()
	doc := New("test")
	raw, err := doc.AddAccessor(positions, "VEC3", ComponentFloat, false, 0)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := doc.BufferViewBytes(*doc.Accessors[raw].BufferView)
	if err != nil {
		t.Fatal(err)
	}
	vertices, err := meshopt.EncodeVertexBuffer(slices.Clone(plain), len(positions)/3, 12)
	if err != nil {
		t.Fatal(err)
	}
	triangles, err := meshopt.EncodeIndexBuffer(indices, len(positions)/3)
	if err != nil {
		t.Fatal(err)
	}
	pack := func(data []byte, count, stride int, mode string) int {
		view := doc.AddBufferView(data, 0)
		extension := map[string]any{"buffer": 0, "byteOffset": doc.BufferViews[view].ByteOffset, "byteLength": len(data),
			"byteStride": stride, "count": count, "mode": mode}
		if patch != nil {
			patch(extension)
		}
		encoded, err := json.Marshal(map[string]any{MeshoptExtension: extension})
		if err != nil {
			t.Fatal(err)
		}
		doc.BufferViews[view].Extensions = encoded
		doc.BufferViews[view].ByteLength = count * stride
		return view
	}
	view, order := pack(vertices, len(positions)/3, 12, "ATTRIBUTES"), pack(triangles, len(indices), 2, "TRIANGLES")
	doc.Accessors = append(doc.Accessors,
		Accessor{BufferView: &view, ComponentType: ComponentFloat, Count: len(positions) / 3, Type: "VEC3"},
		Accessor{BufferView: &order, ComponentType: ComponentUnsignedShort, Count: len(indices), Type: "SCALAR"})
	return doc
}

func TestDecodeCompressedViews(t *testing.T) {
	positions, indices := []float64{0, 0, 0, 1.5, 0, 0, 0, 2.25, 0, 1, 1, -3}, []uint32{0, 1, 2, 2, 1, 3}
	doc := packedDocument(t, positions, indices, nil)
	if err := doc.DecodeCompressedViews(); err != nil {
		t.Fatal(err)
	}
	got, _, err := doc.ReadAccessor(1)
	if err != nil || !slices.Equal(got, positions) {
		t.Errorf("positions %v, %v; want %v", got, err, positions)
	}
	order, err := doc.ReadIndices(2)
	if err != nil || len(order) != 6 {
		t.Fatalf("indices %v, %v", order, err)
	}
	// The encoder may rotate a triangle.
	for i := 0; i < 6; i += 3 {
		turns := []string{fmt.Sprint(order[i : i+3]), fmt.Sprint([]uint32{order[i+1], order[i+2], order[i]}), fmt.Sprint([]uint32{order[i+2], order[i], order[i+1]})}
		if !slices.Contains(turns, fmt.Sprint(indices[i:i+3])) {
			t.Errorf("triangle %d is %v, want %v", i/3, order[i:i+3], indices[i:i+3])
		}
	}
}

func TestDecodeCompressedViewsRejectsBadInput(t *testing.T) {
	for name, tc := range map[string]struct {
		patch func(map[string]any)
		want  error
	}{
		"filter":       {func(e map[string]any) { e["filter"] = "OCTAHEDRAL" }, ErrUnsupported},
		"mode":         {func(e map[string]any) { e["mode"] = "INDICES" }, ErrUnsupported},
		"huge count":   {func(e map[string]any) { e["count"] = 1 << 40 }, ErrFormat},
		"no stride":    {func(e map[string]any) { delete(e, "byteStride") }, ErrFormat},
		"past the end": {func(e map[string]any) { e["byteOffset"] = 1 << 20 }, ErrFormat},
		"cut short":    {func(e map[string]any) { e["byteLength"] = 5 }, nil},
	} {
		doc := packedDocument(t, make([]float64, 12), []uint32{0, 1, 2}, tc.patch)
		err := doc.DecodeCompressedViews()
		if err == nil || tc.want != nil && !errors.Is(err, tc.want) {
			t.Errorf("%s: error %v, want %v", name, err, tc.want)
		}
	}
}

func TestBufferViewBytes(t *testing.T) {
	doc := New("test")
	view := doc.AddBufferView(binary.LittleEndian.AppendUint32(nil, 0xfeedbeef), 0)
	if data, err := doc.BufferViewBytes(view); err != nil || string(data) != "\xef\xbe\xed\xfe" {
		t.Errorf("bytes %x, %v", data, err)
	}
	if _, err := doc.BufferViewBytes(7); err == nil || !strings.Contains(err.Error(), "bufferView 7") {
		t.Errorf("a missing view gave %v", err)
	}
}

// TestParseReadsADocumentWithoutData covers a file that holds only nodes, which
// WriteGLB writes with an empty buffer.
func TestParseReadsADocumentWithoutData(t *testing.T) {
	doc := New("test")
	doc.AddNode(Node{Name: "empty"})
	data, err := doc.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}
	if got, err := Parse(data, nil); err != nil || len(got.Nodes) != 1 {
		t.Errorf("Parse gave %+v, %v", got, err)
	}
}

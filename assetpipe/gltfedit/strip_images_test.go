package gltfedit

import (
	"testing"
)

func TestStripEmbeddedImagesRemovesBinaryViewAndSetsURI(t *testing.T) {
	d := New("strip-test")
	pos, err := d.AddAccessor([]float64{0, 0, 0, 1, 0, 0, 0, 1, 0}, "VEC3", ComponentFloat, false, TargetArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	idx, err := d.AddAccessorInts([]int32{0, 1, 2}, "SCALAR", ComponentUnsignedShort, false, TargetElementArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	d.Meshes = []Mesh{{Primitives: []Primitive{{Attributes: map[string]int{"POSITION": pos}, Indices: &idx}}}}
	zero := 0
	d.AddNode(Node{Name: "tri", Mesh: &zero})
	d.Scenes = []Scene{{Nodes: []int{0}}}
	d.MarkScenesChanged()

	embeddedPayload := make([]byte, 4096)
	view := d.AddBufferView(embeddedPayload, 0)
	if err := d.SetSection("images", []map[string]any{
		{"name": "albedo", "bufferView": view, "mimeType": "image/png"},
	}); err != nil {
		t.Fatal(err)
	}

	before, err := d.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}
	doc, err := Parse(before, nil)
	if err != nil {
		t.Fatal(err)
	}
	strippedCount, err := doc.StripEmbeddedImages(func(i int, mimeType, name string) (string, string, bool) {
		return "textures/albedo.ktx2", "image/ktx2", true
	})
	if err != nil {
		t.Fatalf("StripEmbeddedImages failed: %v", err)
	}
	if strippedCount != 1 {
		t.Fatalf("strippedCount = %d, want 1", strippedCount)
	}
	doc.DeclareExtension("KHR_texture_basisu")
	after, err := doc.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}
	if len(after) >= len(before)-2000 {
		t.Fatalf("expected stripped GLB (%d) to drop embedded payload compared to %d", len(after), len(before))
	}

	round, err := Parse(after, nil)
	if err != nil {
		t.Fatal(err)
	}
	var images []struct {
		URI        string `json:"uri"`
		MimeType   string `json:"mimeType"`
		BufferView *int   `json:"bufferView"`
	}
	if ok, err := round.Section("images", &images); err != nil || !ok || len(images) != 1 {
		t.Fatalf("roundtrip images: ok=%v err=%v len=%d", ok, err, len(images))
	}
	if images[0].URI != "textures/albedo.ktx2" || images[0].MimeType != "image/ktx2" || images[0].BufferView != nil {
		t.Fatalf("unexpected stripped image record: %+v", images[0])
	}
}

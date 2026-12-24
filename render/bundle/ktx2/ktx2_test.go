package ktx2_test

import (
	"bytes"
	"errors"
	"testing"

	moved "m31labs.dev/gosx/assetpipe/ktx2"
	"m31labs.dev/gosx/render/bundle/ktx2"
)

// TestOldImportPathSharesTypesAndErrors mixes the two import paths, as an app
// does while it moves to assetpipe/ktx2.
func TestOldImportPathSharesTypesAndErrors(t *testing.T) {
	pixels := []byte{1, 2, 3, 4}
	data, err := moved.Encode(&ktx2.Image{
		Format: ktx2.VkFormatR8G8B8A8Unorm, Width: 1, Height: 1, Depth: 1, Layers: 1, Faces: 1,
		Levels: []ktx2.Level{{Width: 1, Height: 1, Depth: 1, Layers: 1, Faces: 1, Bytes: pixels}},
	}, ktx2.EncodeOptions{Supercompression: ktx2.SupercompressionZlib, KeyValues: map[string]string{"k": "v"}})
	if err != nil {
		t.Fatal(err)
	}
	var img *moved.Image
	if img, err = ktx2.Parse(data); err != nil {
		t.Fatal(err)
	}
	if img.Format != moved.VkFormatR8G8B8A8Unorm || !bytes.Equal(img.Levels[0].Bytes, pixels) {
		t.Fatalf("parsed %+v, want the encoded pixel", img)
	}
	if values, err := ktx2.KeyValues(data); err != nil || values["k"] != "v" {
		t.Fatalf("KeyValues = %v, %v; want k=v", values, err)
	}
	if _, err := moved.Parse(nil); !errors.Is(err, ktx2.ErrTruncated) {
		t.Fatalf("Parse(nil) = %v, want the ErrTruncated of the old path", err)
	}
}

type transcoder struct{}

func (transcoder) Transcode([]byte, int, int, int) ([]byte, error) { return []byte{9, 9, 9, 9}, nil }

// TestOldImportPathSharesTheTranscoder registers through the old path and
// parses through the new one: there must be one registration, not two.
func TestOldImportPathSharesTheTranscoder(t *testing.T) {
	data, err := moved.Encode(&moved.Image{
		Format: moved.VkFormatR8G8B8A8Unorm, Width: 1, Height: 1,
		Levels: []moved.Level{{Width: 1, Height: 1, Bytes: []byte{1, 2, 3, 4}}},
	}, moved.EncodeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	const supercompressionScheme, basisLZ = 44, 1 // header offset and value
	data[supercompressionScheme] = basisLZ
	if _, err := moved.Parse(data); !errors.Is(err, moved.ErrUnsupportedScheme) {
		t.Fatalf("Parse without a transcoder = %v, want ErrUnsupportedScheme", err)
	}
	ktx2.RegisterBasisTranscoder(transcoder{})
	defer ktx2.RegisterBasisTranscoder(nil)
	img, err := moved.Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	if got := img.Levels[0].Bytes; !bytes.Equal(got, []byte{9, 9, 9, 9}) {
		t.Fatalf("level bytes = %v, want the transcoder's", got)
	}
}

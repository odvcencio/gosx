//go:build !js || !wasm

package scene

import (
	"bytes"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"io"
	"math/rand"
	"reflect"
	"testing"
)

func TestDecodeHeightmapPNGKeepsSixteenBits(t *testing.T) {
	img := image.NewGray16(image.Rect(0, 0, 3, 2))
	values := []uint16{0, 1, 65535, 1234, 40000, 65534}
	for i, value := range values {
		img.SetGray16(i%3, i/3, color.Gray16{Y: value})
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	h, err := DecodeHeightmapPNG(&buf)
	if err != nil {
		t.Fatal(err)
	}
	if h.Columns != 3 || h.Rows != 2 || !reflect.DeepEqual(h.Data, values) {
		t.Fatalf("decoded %dx%d %v, want 3x2 %v", h.Columns, h.Rows, h.Data, values)
	}

	gray := image.NewGray(image.Rect(0, 0, 2, 2))
	gray.SetGray(1, 1, color.Gray{Y: 255})
	buf.Reset()
	if err := png.Encode(&buf, gray); err != nil {
		t.Fatal(err)
	}
	h8, err := DecodeHeightmapPNG(&buf)
	if err != nil {
		t.Fatal(err)
	}
	if h8.Data[3] != 65535 || h8.Data[0] != 0 {
		t.Fatalf("8-bit PNG did not scale to 16 bits: %v", h8.Data)
	}
}

type countingReader struct {
	r     io.Reader
	bytes int
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.bytes += n
	return n, err
}

func TestDecodeHeightmapPNGRejectsOversizedBeforePixelData(t *testing.T) {
	// A 512x512 noise PNG is ~256 KiB of pixel data. Patch its IHDR to
	// 8192x8192 (with a corrected CRC) so only the header is oversized.
	img := image.NewGray(image.Rect(0, 0, 512, 512))
	rnd := rand.New(rand.NewSource(1))
	for i := range img.Pix {
		img.Pix[i] = byte(rnd.Intn(256))
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	data := buf.Bytes()
	if len(data) < 33 {
		t.Fatalf("encoded PNG too short: %d bytes", len(data))
	}
	binary.BigEndian.PutUint32(data[16:20], 8192)
	binary.BigEndian.PutUint32(data[20:24], 8192)
	crc := crc32.NewIEEE()
	_, _ = crc.Write(data[12:29])
	binary.BigEndian.PutUint32(data[29:33], crc.Sum32())

	reader := &countingReader{r: bytes.NewReader(data)}
	_, err := DecodeHeightmapPNG(reader)
	if !errors.Is(err, errHeightmapSize) {
		t.Fatalf("oversized PNG error = %v, want errHeightmapSize", err)
	}
	if reader.bytes > 4096 {
		t.Fatalf("decoder read %d bytes before rejecting oversized PNG, want header only", reader.bytes)
	}
}

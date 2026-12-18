package imagepipe

import (
	"bytes"
	"errors"
	"testing"
)

func TestProcessEachStreamsInInputOrder(t *testing.T) {
	path := writeTestPNG(t, t.TempDir(), "stream", 56, 32)
	widths := []int{18, 8, 32, 4, 56}
	formats := []Format{FormatPNG, FormatJPEG}
	img, _, err := Decode(path)
	if err != nil {
		t.Fatal(err)
	}
	var got []Variant
	dims, err := ProcessEach(path, widths, formats, EncodeOptions{}, func(v Variant) error {
		got = append(got, v)
		return nil
	})
	if err != nil || dims.Width != 56 || dims.Height != 32 || len(got) != len(widths)*len(formats) {
		t.Fatalf("dims=%v n=%d err=%v", dims, len(got), err)
	}
	for i, w := range widths {
		src, err := Resize(img, w)
		if err != nil {
			t.Fatal(err)
		}
		for j, f := range formats {
			v := got[i*len(formats)+j]
			want, err := Encode(src, f, EncodeOptions{})
			if err != nil || w != v.Width || f != v.Format || !bytes.Equal(want, v.Data) {
				t.Fatalf("variant %d %s mismatch, err=%v", w, f, err)
			}
		}
	}
}

func TestProcessEachStopsBeforeRemainingWidths(t *testing.T) {
	path := writeTestPNG(t, t.TempDir(), "stop", 56, 32)
	stop := errors.New("writer full")
	count := 0
	// The invalid third width must never be resized after the first error.
	_, err := ProcessEach(path, []int{4, 16, -1}, []Format{FormatJPEG, FormatPNG}, EncodeOptions{}, func(v Variant) error {
		count++
		return stop
	})
	if !errors.Is(err, stop) || count != 1 {
		t.Fatalf("callbacks=%d err=%v", count, err)
	}
}

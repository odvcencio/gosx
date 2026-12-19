package imagepipe

import (
	"bytes"
	"errors"
	"sync/atomic"
	"testing"
	"time"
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

func TestProcessEachCallbacksAreSerialized(t *testing.T) {
	path := writeTestPNG(t, t.TempDir(), "serialized", 96, 64)
	var active atomic.Int32
	var callbacks atomic.Int32
	var concurrent atomic.Bool

	_, err := ProcessEach(path, []int{80, 64, 48, 32, 16}, []Format{FormatPNG, FormatJPEG}, EncodeOptions{}, func(v Variant) error {
		if active.Add(1) != 1 {
			concurrent.Store(true)
		}
		defer active.Add(-1)
		if len(v.Data) == 0 {
			return errors.New("empty encoded variant")
		}
		callbacks.Add(1)
		// Keep the callback occupied while encoders work on later variants;
		// callback concurrency would be observable under the race detector.
		time.Sleep(100 * time.Microsecond)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if concurrent.Load() || callbacks.Load() != 10 {
		t.Fatalf("callbacks=%d concurrent=%v", callbacks.Load(), concurrent.Load())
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

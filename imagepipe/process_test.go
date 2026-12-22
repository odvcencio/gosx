package imagepipe

import (
	"context"
	"encoding/binary"
	"hash/crc32"
	"image"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func writeHeaderOnlyPNG(t *testing.T, width, height int) string {
	t.Helper()
	data := make([]byte, 33)
	copy(data[:8], []byte{137, 80, 78, 71, 13, 10, 26, 10})
	binary.BigEndian.PutUint32(data[8:12], 13)
	copy(data[12:16], "IHDR")
	binary.BigEndian.PutUint32(data[16:20], uint32(width))
	binary.BigEndian.PutUint32(data[20:24], uint32(height))
	data[24], data[25] = 8, 6 // 8-bit RGBA
	binary.BigEndian.PutUint32(data[29:33], crc32.ChecksumIEEE(data[12:29]))
	path := filepath.Join(t.TempDir(), "header-only.png")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestProcessRejectsOversizedImageBeforeDecodingPixels(t *testing.T) {
	tests := []struct {
		name          string
		width, height int
		want          string
	}{
		{name: "dimension", width: MaxImageDimension + 1, height: 1, want: "maximum dimension"},
		{name: "pixel count", width: 8192, height: 8192, want: "maximum pixel count"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := writeHeaderOnlyPNG(t, tt.width, tt.height)
			if _, _, err := Process(path, []int{1}, []Format{FormatPNG}, EncodeOptions{}); err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("Process error = %v, want an early rejection mentioning %q", err, tt.want)
			}
		})
	}
}

func TestProcessWithLimitsRejectsConfiguredDimensionAndPixelCaps(t *testing.T) {
	path := writeTestPNG(t, t.TempDir(), "limited-source", 20, 10)
	for _, limits := range []Limits{
		{MaxDimension: 10},
		{MaxDimension: 100, MaxPixels: 100},
	} {
		if _, _, err := ProcessWithLimits(path, []int{10}, []Format{FormatPNG}, EncodeOptions{}, limits); err == nil {
			t.Errorf("ProcessWithLimits accepted image under limits %+v", limits)
		}
	}
}

func TestProcessEachWithBudgetBoundsConcurrentWorkers(t *testing.T) {
	t.Cleanup(func() { UnregisterEncoder(FormatWebP) })
	budget := NewWorkerBudget(2)
	var active, maxActive atomic.Int32
	// Every encoder waits until two have run at once, so a slow machine cannot
	// miss the overlap. Workers that never overlap give up after the deadline.
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	overlapped := make(chan struct{})
	var once sync.Once
	encoder := EncoderFunc(func(image.Image, EncodeOptions) ([]byte, error) {
		current := active.Add(1)
		for old := maxActive.Load(); current > old && !maxActive.CompareAndSwap(old, current); old = maxActive.Load() {
		}
		if current >= 2 {
			once.Do(func() { close(overlapped) })
		}
		select {
		case <-overlapped:
			time.Sleep(10 * time.Millisecond) // time for a third encoder to break the limit
		case <-ctx.Done():
		}
		active.Add(-1)
		return []byte("webp"), nil
	})
	if err := RegisterEncoder(FormatWebP, encoder); err != nil {
		t.Fatalf("RegisterEncoder: %v", err)
	}
	path := writeTestPNG(t, t.TempDir(), "concurrent-source", 32, 32)

	var wg sync.WaitGroup
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			release := budget.Acquire()
			defer release()
			if _, err := ProcessEachWithBudgetSlot(path, []int{16, 32}, []Format{FormatWebP}, EncodeOptions{}, budget, func(Variant) error { return nil }); err != nil {
				t.Errorf("ProcessEachWithBudgetSlot: %v", err)
			}
		}()
	}
	wg.Wait()
	if got := maxActive.Load(); got > int32(budget.Limit()) {
		t.Fatalf("maximum concurrent encoders = %d, budget limit = %d", got, budget.Limit())
	}
	if got := maxActive.Load(); got < 2 {
		t.Fatalf("maximum concurrent encoders = %d, want concurrent use of both budget slots", got)
	}
}

// The caller encodes the first format, so a call with one format has no work
// for a second worker and must leave its slot to another image.
func TestProcessEachReservesOnlyTheSlotsItUses(t *testing.T) {
	t.Cleanup(func() { UnregisterEncoder(FormatWebP) })
	budget := NewWorkerBudget(2)
	encoded, blocked := 0, 0
	if err := RegisterEncoder(FormatWebP, EncoderFunc(func(image.Image, EncodeOptions) ([]byte, error) {
		encoded++
		if release, ok := budget.tryAcquire(); ok {
			release()
		} else {
			blocked++
		}
		return []byte("webp"), nil
	})); err != nil {
		t.Fatalf("RegisterEncoder: %v", err)
	}
	path := writeTestPNG(t, t.TempDir(), "one-format-source", 32, 32)
	if _, err := ProcessEachWithBudget(path, []int{16, 32}, []Format{FormatWebP}, EncodeOptions{}, budget, func(Variant) error { return nil }); err != nil {
		t.Fatalf("ProcessEachWithBudget: %v", err)
	}
	if encoded != 2 || blocked != 0 {
		t.Fatalf("%d of %d encodes had no free slot beside them, want 0 of 2", blocked, encoded)
	}
}

func TestProcessReturnsIntrinsicDimensionsAndOneVariantPerWidthFormatPair(t *testing.T) {
	dir := t.TempDir()
	path := writeTestPNG(t, dir, "source", 1200, 800)

	widths := Ladder(1200, gosxDefaultCandidates)
	formats := []Format{FormatJPEG, FormatPNG}

	dims, variants, err := Process(path, widths, formats, EncodeOptions{})
	if err != nil {
		t.Fatalf("Process: %v", err)
	}
	if dims != (Dimensions{Width: 1200, Height: 800}) {
		t.Fatalf("dims = %+v, want {1200 800}", dims)
	}
	if len(variants) != len(widths)*len(formats) {
		t.Fatalf("got %d variants, want %d (%d widths x %d formats)", len(variants), len(widths)*len(formats), len(widths), len(formats))
	}

	seen := make(map[[2]any]bool, len(variants))
	for _, v := range variants {
		key := [2]any{v.Width, v.Format}
		if seen[key] {
			t.Fatalf("duplicate variant for width=%d format=%s", v.Width, v.Format)
		}
		seen[key] = true
		if v.Width > dims.Width {
			t.Errorf("variant width %d exceeds intrinsic width %d", v.Width, dims.Width)
		}
		if len(v.Data) == 0 {
			t.Errorf("variant width=%d format=%s has no data", v.Width, v.Format)
		}
	}
	for _, width := range widths {
		for _, format := range formats {
			if !seen[[2]any{width, format}] {
				t.Errorf("missing variant width=%d format=%s", width, format)
			}
		}
	}
}

func TestProcessNeverUpscalesEvenWhenCallerPassesAWidthAboveIntrinsic(t *testing.T) {
	dir := t.TempDir()
	path := writeTestPNG(t, dir, "small-source", 300, 200)

	// A caller that forgot to run its widths through Ladder first should
	// get a clear error, not a silently upscaled image.
	_, _, err := Process(path, []int{300, 600}, []Format{FormatPNG}, EncodeOptions{})
	if err == nil {
		t.Fatal("expected Process to error on a width above the source's intrinsic width")
	}
}

func TestProcessRejectsUnreadableSource(t *testing.T) {
	if _, _, err := Process("/nonexistent/source.png", []int{100}, []Format{FormatPNG}, EncodeOptions{}); err == nil {
		t.Fatal("expected an error for a nonexistent source path")
	}
}

func TestProcessSingleWidthMatchingIntrinsicProducesOneVariantPerFormat(t *testing.T) {
	dir := t.TempDir()
	path := writeTestJPEG(t, dir, "same-width", 500, 500)

	dims, variants, err := Process(path, []int{500}, []Format{FormatPNG, FormatJPEG}, EncodeOptions{})
	if err != nil {
		t.Fatalf("Process: %v", err)
	}
	if dims.Width != 500 || dims.Height != 500 {
		t.Fatalf("dims = %+v, want 500x500", dims)
	}
	if len(variants) != 2 {
		t.Fatalf("got %d variants, want 2", len(variants))
	}
}

// TestProcessFailsOnAFormatWithNoRegisteredEncoder proves Process (via
// Encode) never silently drops or substitutes an unproducible format: with
// no Encoder registered for FormatWebP, a caller that asks Process for it
// gets a clear error, not a shorter variants slice.
func TestProcessFailsOnAFormatWithNoRegisteredEncoder(t *testing.T) {
	dir := t.TempDir()
	path := writeTestPNG(t, dir, "no-webp-encoder", 100, 100)

	_, _, err := Process(path, []int{100}, []Format{FormatWebP}, EncodeOptions{})
	if err == nil {
		t.Fatal("expected Process to error on FormatWebP with no registered encoder")
	}
}

// TestProcessUsesARegisteredEncoderForANonBuiltInFormat proves Process
// routes a non-built-in format through Encode's own RegisterEncoder
// registry exactly as a direct Encode call would -- the pluggable seam
// works through Process, not just through Encode in isolation.
func TestProcessUsesARegisteredEncoderForANonBuiltInFormat(t *testing.T) {
	t.Cleanup(func() { UnregisterEncoder(FormatWebP) })
	if err := RegisterEncoder(FormatWebP, EncoderFunc(func(image.Image, EncodeOptions) ([]byte, error) {
		return []byte("stub-webp-bytes"), nil
	})); err != nil {
		t.Fatalf("RegisterEncoder: %v", err)
	}

	dir := t.TempDir()
	path := writeTestPNG(t, dir, "with-webp-encoder", 100, 100)

	_, variants, err := Process(path, []int{100}, []Format{FormatWebP}, EncodeOptions{})
	if err != nil {
		t.Fatalf("Process with a registered webp encoder: %v", err)
	}
	if len(variants) != 1 || string(variants[0].Data) != "stub-webp-bytes" {
		t.Fatalf("variants = %+v, want one FormatWebP variant with the registered encoder's own bytes", variants)
	}
}

package textlayout

import (
	"slices"
	"testing"
)

type glyphRecorder struct{ texts []string }

func (r *glyphRecorder) MeasureBatch(_ string, texts []string) ([]float64, error) {
	r.texts = append(r.texts, texts...)
	w := make([]float64, len(texts))
	for i := range w {
		w[i] = 1
	}
	return w, nil
}

func TestOneShotLayoutOnlyMeasuresEllipsisForClampedEllipsis(t *testing.T) {
	for _, opts := range []LayoutOptions{{}, {MaxLines: 1}, {Overflow: OverflowEllipsis}, {MaxLines: 1, Overflow: OverflowEllipsis}} {
		r := &glyphRecorder{}
		_, e1 := LayoutText("one two", r, "", PrepareOptions{}, opts)
		_, e2 := LayoutTextMetrics("one two", r, "", PrepareOptions{}, opts)
		_, e3 := LayoutTextRanges("one two", r, "", PrepareOptions{}, opts)
		if e1 != nil || e2 != nil || e3 != nil {
			t.Fatalf("layout errors: %v %v %v", e1, e2, e3)
		}
		count := 0
		for _, s := range r.texts {
			if s == "…" {
				count++
			}
		}
		want := 0
		if opts.MaxLines > 0 && opts.Overflow == OverflowEllipsis {
			want = 3
		}
		if count != want {
			t.Fatalf("%+v measured ellipsis %d times, want %d", opts, count, want)
		}
	}
	r := &glyphRecorder{}
	m, err := Measure(Prepare("one two", PrepareOptions{}), r, "")
	if err != nil || m.EllipsisWidth != 1 || !slices.Contains(r.texts, "…") {
		t.Fatalf("reusable measure lost ellipsis: %v %v", m, err)
	}
}

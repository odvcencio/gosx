package capability

import (
	"errors"
	"io"
	"strings"
	"testing"
)

type failWriter struct{ err error }

func (w failWriter) Write([]byte) (int, error) { return 0, w.err }

func TestWriteSupportTable(t *testing.T) {
	var first, second strings.Builder
	if err := WriteSupportTable(&first); err != nil {
		t.Fatal(err)
	}
	if err := WriteSupportTable(&second); err != nil {
		t.Fatal(err)
	}
	if first.String() != second.String() {
		t.Fatal("table output is not deterministic")
	}
	text := first.String()
	if strings.Contains(text, "test/") || strings.Contains(text, "CI") {
		t.Fatal("table includes internal test or CI status")
	}
	for _, want := range []string{"exact", "approximate", "unsupported", "| Feature |"} {
		if !strings.Contains(text, want) {
			t.Errorf("table missing %q", want)
		}
	}
	for f := range Matrix {
		want := "\n| " + string(f) + " |"
		for _, b := range allBackends {
			if Supports(b, f) {
				want += " supported |"
			} else {
				want += " unsupported |"
			}
		}
		if strings.Count(text, want+"\n") != 1 {
			t.Errorf("missing renderer row %q", want)
		}
	}
	for _, lobe := range AllLobes {
		if strings.Count(text, "\n| "+string(lobe)+" | web") != 2 {
			t.Errorf("lobe %q not represented once per GPU backend", lobe)
		}
	}
}

func TestMarkdownCellEscapesSeparators(t *testing.T) {
	if got, want := markdownCell("a|b\\c\nd"), "a\\|b\\\\c<br>d"; got != want {
		t.Fatalf("markdownCell() = %q, want %q", got, want)
	}
}

func TestWriteSupportTablePropagatesWriterError(t *testing.T) {
	want := errors.New("write failed")
	if err := WriteSupportTable(failWriter{want}); !errors.Is(err, want) {
		t.Fatalf("WriteSupportTable() error = %v, want %v", err, want)
	}
}

var _ io.Writer = failWriter{}

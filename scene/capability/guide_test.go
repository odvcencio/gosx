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
		note, ok := Native[f]
		if !ok {
			t.Errorf("Native has no row for %q", f)
		}
		want += " " + string(note.Level) + " |"
		if (note.Level == NativeSupported) != (note.Why == "") {
			t.Errorf("Native[%q] = %+v; a gap needs a reason and a supported feature has none", f, note)
		}
		if strings.Count(text, want+"\n") != 1 {
			t.Errorf("missing renderer row %q", want)
		}
	}
	if len(Native) != len(Matrix) {
		t.Errorf("Native has %d rows and Matrix has %d", len(Native), len(Matrix))
	}
	for name, why := range NativeGaps {
		if strings.Count(text, "\n| "+name+" | unsupported | "+why+" |\n") != 1 {
			t.Errorf("missing native gap row %q", name)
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

// TestPublishedSupportTableIsCurrent fails when docs/scene3d-renderers.md is
// older than the tables. Run go generate ./scene/capability to update it.
func TestPublishedSupportTableIsCurrent(t *testing.T) {
	var want strings.Builder
	if err := WriteSupportTable(&want); err != nil {
		t.Fatal(err)
	}
	page := mustRead(t, "../../docs/scene3d-renderers.md")
	if !strings.HasSuffix(page, want.String()) {
		t.Error("docs/scene3d-renderers.md does not match the tables; run go generate ./scene/capability")
	}
}

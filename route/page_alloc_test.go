package route

import (
	"os"
	"path/filepath"
	"testing"
)

// A page render must not allocate per element or per start tag. The 100-item
// page of BenchmarkGSXPage100Items costs a few dozen allocations; one per
// element would be hundreds.
func TestPageAllocationsStayFlat(t *testing.T) {
	t.Setenv("GOSX_ENV", "production")
	path := writePageSource(t, benchGSXListSource)
	items := benchGSXItems(100)
	ctx := &RouteContext{Data: map[string]any{"title": "Bench", "show": true, "label": "visible", "items": items}}
	page := FilePage{FilePath: path, Pattern: "/", Source: "page.gsx"}
	render := func() {
		if _, err := DefaultFileRenderer(ctx, page); err != nil {
			t.Fatal(err)
		}
	}
	render()
	const limit = 80
	if got := testing.AllocsPerRun(50, render); got > limit {
		t.Errorf("100-item page: %.0f allocations, limit %d", got, limit)
	}
}

func writePageSource(t *testing.T, source string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "page.gsx")
	if err := os.WriteFile(path, []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

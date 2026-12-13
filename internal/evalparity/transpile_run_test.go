package evalparity

import (
	"sync"
	"testing"
)

func TestTranspileModulesAreIsolated(t *testing.T) {
	m1 := setupTranspileModule(t)
	m2 := setupTranspileModule(t)
	if m1.dir == m2.dir {
		t.Fatalf("two transpile modules share dir %q", m1.dir)
	}
	prog := func(marker string) string {
		return "package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Print(\"" + marker + "\") }\n"
	}
	var wg sync.WaitGroup
	results := make([]string, 2)
	errs := make([]string, 2)
	for i, tc := range []struct {
		m      *transpileModule
		marker string
	}{{m1, "marker-one"}, {m2, "marker-two"}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			out, buildErr, runErr := tc.m.buildAndRun(prog(tc.marker))
			results[i] = out
			errs[i] = buildErr + runErr
		}()
	}
	wg.Wait()
	for i, want := range []string{"marker-one", "marker-two"} {
		if errs[i] != "" {
			t.Fatalf("module %d failed: %s", i, errs[i])
		}
		if results[i] != want {
			t.Fatalf("module %d output = %q, want %q", i, results[i], want)
		}
	}
}

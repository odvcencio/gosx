package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/perf/bench"
)

func TestPerfCompareReadsBenchReports(t *testing.T) {
	paths := []string{filepath.Join(t.TempDir(), "before.json"), filepath.Join(t.TempDir(), "after.json")}
	for i, path := range paths {
		report := &bench.Report{Schema: bench.Schema, Mode: "quick", CreatedAt: "2026-01-01T00:00:00Z"}
		report.Add(bench.Row{Part: bench.PartServer, Name: "route Render", Metric: "allocs/op", Kind: bench.Count, Samples: []float64{float64(10 + 10*i)}})
		if err := bench.Save(path, report); err != nil {
			t.Fatal(err)
		}
	}
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	args, stdout := os.Args, os.Stdout
	t.Cleanup(func() { os.Args, os.Stdout = args, stdout })
	os.Args, os.Stdout = []string{"gosx", "perf", "compare", paths[0], paths[1]}, write
	// A count rose, and the command still returns: nothing exits on a bench report.
	cmdPerfCompare()
	write.Close()
	out, err := io.ReadAll(read)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), "+10 (+100.0%)") {
		t.Fatalf("comparison table:\n%s", out)
	}
}

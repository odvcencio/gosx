package selenabuild

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCheckParallelReportsDriftInSourceOrder(t *testing.T) {
	root := writeTree(t, map[string]string{
		"a.sel": litSource,
		"b.sel": litSource,
		"c.sel": litSource,
	})
	if _, err := Build(root, Options{}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"a.sel", "b.sel", "c.sel"} {
		path := filepath.Join(root, name)
		body, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		body = []byte(strings.Replace(string(body), "0.7", "0.9", 1))
		if err := os.WriteFile(path, body, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	err := Check(root, Options{})
	var drift *DriftError
	if !errors.As(err, &drift) {
		t.Fatalf("Check = %v, want a DriftError", err)
	}
	got := make([]string, len(drift.Problems))
	for i, problem := range drift.Problems {
		got[i] = problem.Source
	}
	want := []string{"a.sel", "b.sel", "c.sel"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("drift source order = %v, want %v", got, want)
	}
}

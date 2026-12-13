//go:build !tinygo && !js

package ir

import (
	"errors"
	"slices"
	"testing"
)

func fakeResolver(calls *int, failFirst bool) islandImportResolver {
	return func(dir string, imports []string) (map[string]string, error) {
		*calls++
		if failFirst && *calls == 1 {
			return nil, errors.New("boom")
		}
		out := map[string]string{}
		for _, p := range imports {
			out[p] = dir + ":" + p
		}
		return out, nil
	}
}

func TestIslandImportMemoSharingAndKeying(t *testing.T) {
	calls := 0
	memo := &islandImportMemo{}
	delegate := fakeResolver(&calls, false)
	first := []string{"a", "b"} // resolve expects sorted imports (checkIslandSource sorts)
	a, err := memo.resolve("/d", first, delegate)
	if err != nil {
		t.Fatal(err)
	}
	first[0] = "mutated"                                       // caller mutation must not disturb the cached key
	b, err := memo.resolve("/d", []string{"a", "b"}, delegate) // same sorted imports: cache hit
	if err != nil {
		t.Fatal(err)
	}
	if calls != 1 || !slices.Equal([]string{"a", "b"}, memo.imports) {
		t.Fatalf("calls=%d imports=%v, want 1 shared call", calls, memo.imports)
	}
	if a["a"] != b["a"] || a["b"] != "/d:b" {
		t.Fatalf("exports %v %v", a, b)
	}
	if _, err := memo.resolve("/d", []string{"a"}, delegate); err != nil { // different imports
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("different imports: calls=%d want 2", calls)
	}
	if _, err := memo.resolve("/other", []string{"a"}, delegate); err != nil { // different dir
		t.Fatal(err)
	}
	if calls != 3 {
		t.Fatalf("different dir: calls=%d want 3", calls)
	}
	// Nil memo delegates directly without caching.
	var nilMemo *islandImportMemo
	if _, err := nilMemo.resolve("/d", []string{"a"}, delegate); err != nil {
		t.Fatal(err)
	}
	if _, err := nilMemo.resolve("/d", []string{"a"}, delegate); err != nil {
		t.Fatal(err)
	}
	if calls != 5 {
		t.Fatalf("nil memo: calls=%d want 5", calls)
	}
}

func TestIslandImportMemoErrorNotCachedAndFreshSession(t *testing.T) {
	calls := 0
	memo := &islandImportMemo{}
	delegate := fakeResolver(&calls, true)
	if _, err := memo.resolve("/d", []string{"a"}, delegate); err == nil {
		t.Fatal("expected error")
	}
	if _, err := memo.resolve("/d", []string{"a"}, delegate); err != nil {
		t.Fatalf("retry after error: %v", err)
	}
	if calls != 2 {
		t.Fatalf("error must not be memoized: calls=%d want 2", calls)
	}
	// Fresh memo (fresh session) does not leak/reuse previous session cache.
	fresh := &islandImportMemo{}
	if _, err := fresh.resolve("/d", []string{"a"}, delegate); err != nil {
		t.Fatal(err)
	}
	if calls != 3 {
		t.Fatalf("fresh session: calls=%d want 3", calls)
	}
}

func TestNewIslandLoweringSessionCopiesBindings(t *testing.T) {
	prog := &Program{aotBindings: &aotSourceBindings{}}
	orig := prog.aotBindings
	lower := NewIslandLoweringSession(prog)
	if lower == nil {
		t.Fatal("nil session")
	}
	// Shared/cached IR untouched: no memo installed on the original.
	if prog.aotBindings != orig || prog.aotBindings.importMemo != nil {
		t.Fatalf("original bindings mutated: %+v", prog.aotBindings)
	}
	// Session on a bogus index errors without mutating the original.
	if _, err := lower(0); err == nil {
		t.Fatal("expected out-of-range error")
	}
	if prog.aotBindings.importMemo != nil {
		t.Fatal("original bindings mutated by session call")
	}
	if _, err := NewIslandLoweringSession(nil)(0); err == nil {
		t.Fatal("expected nil-program error")
	}
}

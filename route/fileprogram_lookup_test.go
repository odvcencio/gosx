package route

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"
	"weak"

	"m31labs.dev/gosx/ir"
)

func TestFileProgramLookupReuse(t *testing.T) {
	prog := &ir.Program{Components: []ir.Component{{Name: "Page"}}}
	first := newFileProgramRenderer(prog, fileRenderOptions{})
	second := newFileProgramRenderer(prog, fileRenderOptions{})
	if first.components["Page"] != second.components["Page"] || first.componentIndex["Page"] != second.componentIndex["Page"] {
		t.Fatal("lookup was not reused")
	}
}

func TestFileProgramLookupEvictionAndRebuild(t *testing.T) {
	programs := make([]*ir.Program, fileProgramLookupLimit+1)
	for i := range programs {
		programs[i] = &ir.Program{Components: []ir.Component{{Name: fmt.Sprintf("Page%d", i)}}}
		newFileProgramRenderer(programs[i], fileRenderOptions{})
	}
	if _, ok := fileProgramLookups.Load(programs[0]); ok {
		t.Fatal("oldest lookup was not evicted")
	}
	if _, ok := fileProgramLookups.Load(programs[len(programs)-1]); !ok {
		t.Fatal("newest lookup was not retained")
	}
	renderer := newFileProgramRenderer(programs[0], fileRenderOptions{})
	if renderer.components["Page0"] == nil {
		t.Fatal("evicted lookup did not rebuild")
	}
}

// TestReplacedProgramIsFreed edits a page that reads a Go struct of its folder.
// Nothing may hold the old program once its lookup has made room.
func TestReplacedProgramIsFreed(t *testing.T) {
	dir := t.TempDir()
	write := func(name, source string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(source), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	page := filepath.Join(dir, "page.gsx")
	write("card.go", "package main\n\ntype CardProps struct {\n\tTitle string\n}\n")
	load := func(text string) *ir.Program {
		write("page.gsx", "package main\n\ncomponent Card(props: CardProps) {\n\treturn <b>{props.Title}</b>\n}\n\nfunc Page() Node {\n\treturn <p title={data.title}>"+text+"</p>\n}\n")
		prog, err := loadCachedGSXProgram(page)
		if err != nil {
			t.Fatal(err)
		}
		if prog.GoStructSchemas == nil {
			t.Fatal("the page has no Go struct, so it takes the path of the compile cache")
		}
		newFileProgramRenderer(prog, fileRenderOptions{})
		return prog
	}
	old := weak.Make(load("before"))
	current := load("after the edit")
	for range fileProgramLookupLimit {
		newFileProgramRenderer(&ir.Program{}, fileRenderOptions{})
	}
	// The table goes a moment after the program, because the runtime removes it on
	// another goroutine.
	tableOfOld := func() bool { _, ok := fileProgramExprTables.Load(old); return ok }
	for deadline := time.Now().Add(5 * time.Second); (old.Value() != nil || tableOfOld()) && time.Now().Before(deadline); {
		runtime.GC()
		time.Sleep(time.Millisecond)
	}
	if old.Value() != nil {
		t.Error("the program of the replaced page is still in memory")
	}
	if tableOfOld() {
		t.Error("the expression table of the replaced page is still in memory")
	}
	runtime.KeepAlive(current)
}

func TestFileProgramLookupConcurrentHits(t *testing.T) {
	prog := &ir.Program{Components: []ir.Component{{Name: "Page"}}}
	want := newFileProgramRenderer(prog, fileRenderOptions{}).components["Page"]
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				got := newFileProgramRenderer(prog, fileRenderOptions{}).components["Page"]
				if got != want {
					t.Errorf("lookup hit returned a different component pointer")
					return
				}
			}
		}()
	}
	wg.Wait()
}

var _ = ir.Program{}

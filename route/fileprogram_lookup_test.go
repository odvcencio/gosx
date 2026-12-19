package route

import (
	"fmt"
	"sync"
	"testing"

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

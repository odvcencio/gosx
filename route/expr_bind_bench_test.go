package route

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"m31labs.dev/gosx"
)

const (
	preboundExprSource     = "value * 3 + 2"
	preboundExprReadSource = "value"
)

var preboundExprBenchmarkSink atomic.Int64

func newPreboundExprEnv() fileRenderEnv {
	return fileRenderEnv{
		values: map[string]any{"value": 7},
		fileExprs: &fileProgramExprTable{bySource: map[string]fileExprFunc{
			preboundExprSource:     lowerFileExprSource(preboundExprSource),
			preboundExprReadSource: lowerFileExprSource(preboundExprReadSource),
		}},
	}
}

func TestPreboundExprEvalConcurrentAndAllocationFree(t *testing.T) {
	env := newPreboundExprEnv()
	if got := int(numericValue(evalFileExpr(preboundExprSource, env))); got != 23 {
		t.Fatalf("pre-bound expression result = %v, want 23", got)
	}

	// The pre-bound table is the hot path inside a template loop: changing the
	// local binding must change the result without reparsing the expression.
	for value := 0; value < 1000; value++ {
		env.values["value"] = value
		if got, want := int(numericValue(evalFileExpr(preboundExprSource, env))), value*3+2; got != want {
			t.Fatalf("loop value %d: expression result = %v, want %d", value, got, want)
		}
	}

	allocs := testing.AllocsPerRun(1000, func() {
		preboundExprBenchmarkSink.Store(int64(evalFileExpr(preboundExprReadSource, env).(int)))
	})
	if allocs != 0 {
		t.Fatalf("pre-bound expression evaluation allocated %.2f objects per evaluation, want 0", allocs)
	}

	const (
		workers    = 16
		iterations = 1000
	)
	var wg sync.WaitGroup
	errs := make(chan string, workers)
	for worker := 0; worker < workers; worker++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			local := newPreboundExprEnv()
			for i := 0; i < iterations; i++ {
				value := worker*iterations + i
				local.values["value"] = value
				if got, want := int(numericValue(evalFileExpr(preboundExprSource, local))), value*3+2; got != want {
					errs <- "concurrent evaluator returned an unexpected value"
					return
				}
			}
		}(worker)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
}

// TestRenderReadsExpressionsFromTheProgramTable renders after the process-wide
// cache is emptied. An expression that a render reads from the table of its own
// program puts nothing back into that cache.
func TestRenderReadsExpressionsFromTheProgramTable(t *testing.T) {
	dir := t.TempDir()
	for name, source := range map[string]string{
		"page.gsx": `package main

func Card(props CardProps) Node {
	return <p class={props.kind}>{props.text}{children}</p>
}

func Page() Node {
	return <main title={data.title}>
		<If when={data.show}>{data.title + "!"}</If>
		<Each of={data.rows} as="row" index="i"><b id={i} {...data.rest}>{row * 2}</b></Each>
		<Card kind="wide" text={data.title}>{data.rows[0]}</Card>
		<Badge label="new" />
		<ui.Mark />
	</main>
}
`,
		"badge.gsx": `package main

type BadgeProps struct {
	Label string
}

component Badge(props: BadgeProps) {
	return <i>{props.Label + "?"}</i>
}
`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(source), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	prog, err := LoadFileProgram(filepath.Join(dir, "page.gsx"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(resetFileExprCache)
	env := ProgramRenderEnv{Values: map[string]any{
		"data": map[string]any{"title": "Rows", "show": true, "rows": []int{1, 2}, "rest": map[string]any{"lang": "en"}},
		"ui":   map[string]any{"Mark": func() gosx.Node { return gosx.El("hr") }},
	}}
	for range 2 {
		out, err := RenderProgramComponent(prog, "Page", env)
		if err != nil {
			t.Fatal(err)
		}
		const want = `<main title="Rows"> Rows! <b id="0" lang="en">2</b><b id="1" lang="en">4</b> <p class="wide">Rows1</p> <i>new?</i> <hr /> </main>`
		if got := strings.Join(strings.Fields(out), " "); got != want {
			t.Fatalf("rendered %s\nwant     %s", got, want)
		}
		resetFileExprCache()
	}
	if _, err := RenderProgramComponent(prog, "Page", env); err != nil {
		t.Fatal(err)
	}
	fileExprCacheMu.RLock()
	defer fileExprCacheMu.RUnlock()
	for source := range fileExprCache {
		t.Errorf("a render put %s into the process-wide cache", source)
	}
}

func BenchmarkPreboundExprEval(b *testing.B) {
	b.ReportAllocs()
	b.RunParallel(func(pb *testing.PB) {
		env := newPreboundExprEnv()
		value := 0
		var result int
		for pb.Next() {
			env.values["value"] = value
			result = evalFileExpr(preboundExprReadSource, env).(int)
			value++
		}
		preboundExprBenchmarkSink.Store(int64(result))
	})
}

func BenchmarkExprCacheLookup(b *testing.B) {
	// Warm once so the measured operation is the concurrent cache lookup plus
	// evaluation, rather than lowering the expression.
	compiledFileExpr(preboundExprReadSource)
	b.ReportAllocs()
	b.RunParallel(func(pb *testing.PB) {
		env := newPreboundExprEnv()
		var result int
		for pb.Next() {
			evaluator := compiledFileExpr(preboundExprReadSource)
			result = evaluator(env).(int)
		}
		preboundExprBenchmarkSink.Store(int64(result))
	})
}

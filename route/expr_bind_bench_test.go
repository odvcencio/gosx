package route

import (
	"sync"
	"sync/atomic"
	"testing"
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

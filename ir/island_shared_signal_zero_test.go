//go:build !tinygo && !js

package ir_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/island/program"
)

func lowerSharedSignalIsland(t *testing.T, siblings map[string]string, source string) *program.Program {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "page.gsx"), []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	for name, body := range siblings {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	p, err := gosx.Compile([]byte(source))
	if err != nil {
		t.Fatal(err)
	}
	p.Dir, p.PackagePath = dir, "example.test/app"
	got, err := ir.LowerIsland(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// A shared signal that nobody has set yet holds its declared initial value.
// Fields the initializer leaves out must read as the Go zero value of their
// declared type, not as the untyped "0" of a missing field.
func TestSharedSignalFieldsReadTypedZeroBeforeFirstSet(t *testing.T) {
	const source = `package app
import "m31labs.dev/gosx/signal"
type Inner struct{ Label string; On bool }
type T struct {
	S string
	N int
	F float64
	B bool
	In Inner
	L []string
}
//gosx:island
func Panel() Node {
	x := signal.NewShared("x", T{})
	set := func() { x.Set(T{S: "hi", N: 3, F: 1.5, B: true, In: Inner{Label: "in", On: true}}) }
	return <section hidden={x.Get().N == 0}>
		<p data-b={x.Get().B} data-n={x.Get().N} data-on={x.Get().In.On}>{x.Get().S}</p>
		<i>{x.Get().In.Label}</i>
		<b>{x.Get().F}</b>
		<em>{len(x.Get().L)}</em>
		<button onClick={set}>go</button>
	</section>
}
`
	prog := lowerSharedSignalIsland(t, nil, source)

	isl := vm.NewIsland(prog, "{}")
	if isl == nil {
		t.Fatal("island did not start")
	}
	before := island.RenderResolvedHTML(prog, isl.CurrentTree())
	for _, want := range []string{
		`hidden`,
		`data-b="false"`,
		`data-n="0"`,
		`data-on="false"`,
		`<p data-b="false" data-n="0" data-on="false"></p>`,
		`<i></i>`,
		`<em>0</em>`,
	} {
		if !strings.Contains(before, want) {
			t.Errorf("before first Set: missing %q in %s", want, before)
		}
	}
	if strings.Contains(before, `"0"></p>`) || strings.Contains(before, "<i>0</i>") || strings.Contains(before, `data-b="0"`) {
		t.Errorf("before first Set: untyped zero leaked into %s", before)
	}

	isl.Dispatch("set", "{}")
	after := island.RenderResolvedHTML(prog, isl.CurrentTree())
	if strings.Contains(after, "hidden") {
		t.Errorf("after Set: hidden must be cleared in %s", after)
	}
	for _, want := range []string{`data-b="true"`, `data-n="3"`, `data-on="true"`, `>hi</p>`, `<i>in</i>`, `<b>1.5</b>`} {
		if !strings.Contains(after, want) {
			t.Errorf("after Set: missing %q in %s", want, after)
		}
	}
}

// The struct type may live in a sibling file, and the initializer may name
// some fields; the others still take their typed zero.
func TestSharedSignalPartialInitializerKeepsGivenFields(t *testing.T) {
	const source = `package app
import "m31labs.dev/gosx/signal"
//gosx:island
func Panel() Node {
	x := signal.NewShared("x", T{N: 7})
	return <p data-b={x.Get().B}>{x.Get().S}|{x.Get().N}</p>
}
`
	prog := lowerSharedSignalIsland(t, map[string]string{"types.go": "package app\ntype T struct{ S string; N int; B bool }\n"}, source)
	isl := vm.NewIsland(prog, "{}")
	got := island.RenderResolvedHTML(prog, isl.CurrentTree())
	if want := `<p data-b="false">|7</p>`; !strings.Contains(got, want) {
		t.Fatalf("rendered %s, want it to contain %s", got, want)
	}
}

// A local signal with a struct value follows the same rule.
func TestLocalSignalStructFieldsReadTypedZero(t *testing.T) {
	const source = `package app
import "m31labs.dev/gosx/signal"
type T struct{ S string; B bool }
//gosx:island
func Panel() Node {
	x := signal.New(T{})
	return <p data-b={x.Get().B}>{x.Get().S}</p>
}
`
	prog := lowerSharedSignalIsland(t, nil, source)
	got := island.RenderResolvedHTML(prog, vm.ResolveInitialTree(prog, "{}"))
	if want := `<p data-b="false"></p>`; !strings.Contains(got, want) {
		t.Fatalf("rendered %s, want it to contain %s", got, want)
	}
}

// Signals declared with `var` receive the same typed Go zero fields as `:=`.
func TestVarDeclaredSharedAndLocalSignalFieldsReadTypedZero(t *testing.T) {
	const source = `package app
import "m31labs.dev/gosx/signal"
type T struct{ S string; N int; B bool }
//gosx:island
func Panel() Node {
	var x = signal.NewShared("x", T{})
	var (
		y = signal.Shared("y", T{N: 7})
		z = signal.New(T{})
	)
	return <section hidden={x.Get().N == 0}>
		<p data-b={x.Get().B}>{x.Get().S}</p>
		<span data-b={y.Get().B}>{y.Get().S}|{y.Get().N}</span>
		<em data-b={z.Get().B}>{z.Get().S}</em>
	</section>
}
`
	prog := lowerSharedSignalIsland(t, nil, source)
	got := island.RenderResolvedHTML(prog, vm.ResolveInitialTree(prog, "{}"))
	for _, want := range []string{
		`hidden`,
		`<p data-b="false"></p>`,
		`<span data-b="false">|7</span>`,
		`<em data-b="false"></em>`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("rendered %s, want it to contain %s", got, want)
		}
	}
}

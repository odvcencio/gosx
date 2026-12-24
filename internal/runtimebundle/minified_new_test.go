package runtimebundle

import (
	"slices"
	"testing"

	"github.com/tdewolff/parse/v2"
	"github.com/tdewolff/parse/v2/js"
)

// `new (f().C)()` creates a C. esbuild writes it as `new(f()).C`, and the second
// minifier, tdewolff v2.24.13, then drops the brackets. `new f().C` creates an f
// and only reads its C. The page gets a class where it expects an object, and no
// test that reads the sources can see it.
//
// TestSecondMinifierKeepsNewTargets compares what every bundle creates before
// and after that pass. To fix a failure, give the class a name first:
//
//	const Class = f().C;
//	return new Class();
func TestSecondMinifierKeepsNewTargets(t *testing.T) {
	dir, err := findClientJS("")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range slices.Concat(outputs, inlineAssets) {
		if !compactSceneRelease(entry.name) {
			continue
		}
		t.Run(entry.name, func(t *testing.T) {
			t.Parallel()
			built, err := buildCompactedBundleWithMap(dir, entry, false)
			if err != nil {
				t.Fatal(err)
			}
			first, err := minifyESBuildWithMap(entry, built, false)
			if err != nil {
				t.Fatal(err)
			}
			second, err := minifyTdewolff(first.code)
			if err != nil {
				t.Fatal(err)
			}
			for _, target := range lostNewTargets(t, first.code, second) {
				t.Errorf("the second minifier changes what `new (%s)()` creates; give the class a name first", target)
			}
		})
	}
}

func TestLostNewTargets(t *testing.T) {
	for _, c := range []struct {
		before, after string
		want          []string
	}{
		{`x=new(f()).C`, `x=new f().C`, []string{"_().C"}},
		{`x=new(f())[k]`, `x=new f()[k]`, []string{"_()[]"}},
		{`x=new(f().C()).D`, `x=new f().C().D`, []string{"_().C().D"}},
		{`g(new(this.f()).C,new B)`, `g(new this.f().C,new B)`, []string{"this.f().C"}},
		{`x=new(f()).C;y=new(f()).C`, `y=new(e()).C;x=new e().C`, []string{"_().C"}},
		{`x=new(f()).C(1)`, `x=new(e()).C(1)`, nil},
		{`x=new(f())`, `x=new(e())`, nil},
		{`x=new(a.B)`, `x=new a.B`, nil},
		{`x=new a["B"]`, `x=new a.B`, nil},
		{`x=(new A).b`, `x=new A().b`, nil},
	} {
		if got := lostNewTargets(t, c.before, c.after); !slices.Equal(got, c.want) {
			t.Errorf("%s -> %s: got %q, want %q", c.before, c.after, got, c.want)
		}
	}
}

// lostNewTargets returns what before creates with `new` and after does not.
// Variables have no name in it, because minifiers rename them.
func lostNewTargets(t *testing.T, before, after string) []string {
	t.Helper()
	left, lost := newTargets(t, after), []string(nil)
	for _, target := range newTargets(t, before) {
		if i := slices.Index(left, target); i >= 0 {
			left = slices.Delete(left, i, i+1)
			continue
		}
		lost = append(lost, target)
	}
	return lost
}

type newTargetVisitor struct{ targets []string }

func (v *newTargetVisitor) Enter(n js.INode) js.IVisitor {
	if n, ok := n.(*js.NewExpr); ok {
		v.targets = append(v.targets, newTarget(n.X))
	}
	return v
}

func (v *newTargetVisitor) Exit(js.INode) {}

func newTargets(t *testing.T, code string) []string {
	t.Helper()
	ast, err := js.Parse(parse.NewInputString(code), js.Options{})
	if err != nil {
		t.Fatal(err)
	}
	v := &newTargetVisitor{}
	js.Walk(v, ast)
	return v.targets
}

func newTarget(e js.IExpr) string {
	switch e := e.(type) {
	case *js.GroupExpr:
		return newTarget(e.X)
	case *js.DotExpr:
		return newTarget(e.X) + "." + e.Y.String()
	case *js.IndexExpr:
		if name, ok := e.Y.(*js.LiteralExpr); ok && name.TokenType == js.StringToken {
			return newTarget(e.X) + "." + string(name.Data[1:len(name.Data)-1])
		}
		return newTarget(e.X) + "[]"
	case *js.CallExpr:
		return newTarget(e.X) + "()"
	case *js.NewExpr:
		return "new " + newTarget(e.X) + "()"
	case *js.LiteralExpr:
		return string(e.Data)
	case *js.Var:
		return "_"
	}
	return "?"
}

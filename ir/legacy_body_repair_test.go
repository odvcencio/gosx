package ir_test

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/ir"
)

func lowerForRepair(t *testing.T, body string) *ir.Program {
	t.Helper()
	prog, err := parse(t, []byte("package page\n\nimport \"m31labs.dev/gosx/signal\"\n\n"+body))
	if err != nil {
		t.Fatalf("Lower: %v", err)
	}
	return prog
}

func TestLegacyUnrenderedFunctionsAreRecorded(t *testing.T) {
	for name, src := range map[string]string{
		"Page parens":   "func Page() Node {\n\treturn (<p>a</p>)\n}\n",
		"Page call":     "func Page() Node {\n\treturn Account()\n}\n",
		"Page var func": "var Page = func() Node {\n\treturn <p>a</p>\n}\n",
		"Page method":   "type T struct{}\n\nfunc (T) Page() Node {\n\treturn <p>a</p>\n}\n",
		"Guard text":    "func Guard() gosx.Node {\n\treturn gosx.Text(\"no\")\n}\n",
		"Home parens":   "func Home() Node {\n\treturn (<p>a</p>)\n}\n",
	} {
		t.Run(name, func(t *testing.T) {
			prog := lowerForRepair(t, src)
			if len(prog.Components) != 0 {
				t.Fatalf("components = %+v", prog.Components)
			}
			if len(prog.Unrendered) != 1 || !prog.Unrendered[0].Entry || prog.Unrendered[0].Diagnostic.Span.StartLine == 0 {
				t.Fatalf("Unrendered = %+v", prog.Unrendered)
			}
		})
	}
	prog := lowerForRepair(t, "func isGuest(role string) bool {\n\treturn role == \"guest\"\n}\n\nconst locked = true\n")
	for _, decl := range prog.Unrendered {
		if decl.Entry {
			t.Errorf("%s cannot be a page: %+v", decl.Name, decl)
		}
	}
	if len(prog.Unrendered) != 2 {
		t.Fatalf("Unrendered = %+v", prog.Unrendered)
	}
	if got := strings.Join(prog.GoDecls, ","); got != "isGuest,locked" {
		t.Fatalf("GoDecls = %q", got)
	}
}

// A compiled Page replaces the page through Render, another component is bound,
// and nothing runs a compiled Layout.
func TestLegacyHintNamesTheOptionThatRunsCompiledGo(t *testing.T) {
	const early = "() Node {\n\tif data.a {\n\t\treturn <p>a</p>\n\t}\n\treturn <p>b</p>\n}\n"
	const parens = "() Node {\n\treturn (<p>a</p>)\n}\n"
	for name, want := range map[string]string{"Page": "FileModuleOptions.Render", "Card": "FileModuleOptions.Bindings", "Layout": ""} {
		hints := []string{lowerForRepair(t, "func "+name+early).Components[0].UnexecutedBody[0].Hint, lowerForRepair(t, "func "+name+parens).Unrendered[0].Diagnostic.Hint}
		for _, hint := range hints {
			if got := strings.Contains(hint, "gosx compile"); got != (want != "") || !strings.Contains(hint, want) {
				t.Errorf("%s: %s", name, hint)
			}
		}
	}
}

func TestLegacyBodyKeepsStatementsWithoutEffect(t *testing.T) {
	for name, src := range map[string]string{
		"comment after return":     "func Page() Node {\n\treturn /* c */ <p>ok</p>\n}\n",
		"comment in assignment":    "//gosx:island\nfunc Page() Node {\n\tcount, step := signal.New(0), /* s */ signal.New(1)\n\tinc := func() { count.Set(count.Get() + step.Get()) }\n\treturn <b onClick={inc}>{count.Get()}</b>\n}\n",
		"blank assignment":         "func Page(props any) Node {\n\t_ = props\n\t_ = data\n\treturn <p>ok</p>\n}\n",
		"blank in island":          "//gosx:island\nfunc Page() Node {\n\tcount, _ := signal.New(0), 0\n\tdoubled := signal.Derive(func() int { return count.Get() * 2 })\n\t_ = doubled\n\treturn <b>{count.Get()}</b>\n}\n",
		"local type":               "//gosx:island\nfunc Page() Node {\n\ttype row struct{ Name string }\n\trows := signal.New([]row{})\n\treturn <b>{len(rows.Get())}</b>\n}\n",
		"unused const and empties": "func Page() Node {\n\tconst unused = 1\n\tvar ()\n\t{\n\t}\n\treturn <p>ok</p>\n}\n",
		"empty if and range":       "func Page(props any) Node {\n\tif props.Guest {\n\t\tconst n = 1\n\t} else {\n\t}\n\tfor range props.Items {\n\t}\n\treturn <p>{n}</p>\n}\n",
		"nil error result":         "func Page() (Node, error) {\n\treturn <p>ok</p>, nil\n}\n",
	} {
		t.Run(name, func(t *testing.T) {
			prog := lowerForRepair(t, src)
			if len(prog.Components) != 1 || len(prog.Components[0].UnexecutedBody) != 0 {
				t.Fatalf("UnexecutedBody = %+v", prog.Components)
			}
		})
	}
	for name, src := range map[string]string{
		"used const":      "func Page() Node {\n\tconst n = 1\n\treturn <p>{n}</p>\n}\n",
		"blank call":      "func Page() Node {\n\t_ = audit()\n\treturn <p>ok</p>\n}\n",
		"blank assertion": "func Page(props any) Node {\n\t_ = props.(string)\n\treturn <p>ok</p>\n}\n",
		"non-nil result":  "func Page() (Node, error) {\n\treturn <p>ok</p>, denied\n}\n",
		"used type":       "func Page() Node {\n\ttype Guard struct{}\n\treturn <Guard>ok</Guard>\n}\n",
		"used via letter": "func Page() Node {\n\té := 1\n\treturn <p>{é}</p>\n}\n",
		"field write":     "func Page(props any) Node {\n\tprops.Phone = \"\"\n\treturn <p>{props.Phone}</p>\n}\n",
		"key write":       "func Page(props any) Node {\n\tprops[\"phone\"] = \"\"\n\treturn <p>ok</p>\n}\n",
		"compound blank":  "func Page() Node {\n\t_ += 1\n\treturn <p>ok</p>\n}\n",
		"if with a call":  "func Page() Node {\n\tif audit() {\n\t}\n\treturn <p>ok</p>\n}\n",
		"if that returns": "func Page(props any) Node {\n\tif props.Guest {\n\t\treturn <p>no</p>\n\t}\n\treturn <p>ok</p>\n}\n",
		"if with init":    "func Page() Node {\n\tif err := check(); err != nil {\n\t}\n\treturn <p>ok</p>\n}\n",
		"range writes":    "func Page(props any) Node {\n\tfor _, props.Phone = range props.Items {\n\t}\n\treturn <p>{props.Phone}</p>\n}\n",
		"write in a loop": "func Page(props any) Node {\n\tfor range props.Items {\n\t\tprops.Phone = \"\"\n\t}\n\treturn <p>ok</p>\n}\n",
		"endless loop":    "func Page() Node {\n\tfor {\n\t}\n\treturn <p>ok</p>\n}\n",
	} {
		t.Run("still refused "+name, func(t *testing.T) {
			prog := lowerForRepair(t, src)
			if len(prog.Components) != 1 || len(prog.Components[0].UnexecutedBody) == 0 {
				t.Fatalf("expected UnexecutedBody: %+v", prog.Components)
			}
		})
	}
}

func TestLegacyIslandAndSurfaceLoweringRefuseDroppedStatements(t *testing.T) {
	t.Run("island", func(t *testing.T) {
		prog := lowerForRepair(t, "type PanelProps struct {\n\tSignedIn bool\n\tPhone string\n}\n\n//gosx:island\nfunc Panel(props PanelProps) Node {\n\tif !props.SignedIn {\n\t\tprops.Phone = \"hidden\"\n\t}\n\treturn <p>SECRET {props.Phone}</p>\n}\n")
		prog.PackagePath, prog.Dir = "example.test/page", t.TempDir()
		for name, lower := range map[string]func() error{
			"LowerIsland":    func() error { _, err := ir.LowerIsland(prog, 0); return err },
			"LowerIslandAOT": func() error { _, err := ir.LowerIslandAOT(prog, 0); return err },
		} {
			if err := lower(); err == nil || !strings.Contains(err.Error(), "statement before return") {
				t.Fatalf("%s error = %v", name, err)
			}
		}
	})
	t.Run("engine surface", func(t *testing.T) {
		prog := lowerForRepair(t, "//gosx:engine surface\n//gosx:caps canvas\nfunc Board(props any) Node {\n\tif props.SignedIn {\n\t\treturn <canvas id=\"SECRET\" onMount={A}></canvas>\n\t}\n\treturn <canvas id=\"public\" onMount={B}></canvas>\n}\n")
		if _, err := ir.LowerEngineSurface(prog, 0); err == nil || !strings.Contains(err.Error(), "conditional or early return") {
			t.Fatalf("LowerEngineSurface error = %v", err)
		}
	})
}

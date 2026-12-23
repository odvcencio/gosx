package ir_test

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx/ir"
)

func TestLegacyBodyDetectsEarlyAndConditionalReturns(t *testing.T) {
	tests := []struct {
		name     string
		source   string
		wantLine int
		wantHint string
	}{
		{
			name: "if early return",
			source: `package page

func Page() Node {
	if data.signedIn {
		return <p>Secret</p>
	}
	return <p>Sign in</p>
}
`,
			wantLine: 4,
			wantHint: "gosx compile",
		},
		{
			name: "reversed guard",
			source: `package page

func Page() Node {
	if !data.signedIn {
		return <p>Sign in</p>
	}
	return <p>Secret</p>
}
`,
			wantLine: 4,
			wantHint: "gosx compile",
		},
		{
			name: "non-GSX early return",
			source: `package page

func Page() Node {
	if !data.signedIn {
		return Node{}
	}
	return <p>Secret</p>
}
`,
			wantLine: 4,
			wantHint: "gosx compile",
		},
		{
			name: "if else with no top-level return",
			source: `package page

func Page() Node {
	if data.signedIn {
		return <p>Secret</p>
	} else {
		return <p>Sign in</p>
	}
}
`,
			wantLine: 4,
			wantHint: "gosx compile",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			prog, err := parse(t, []byte(tc.source))
			if err != nil {
				t.Fatalf("Lower failed: %v", err)
			}
			if len(prog.Components) != 1 {
				t.Fatalf("got %d components, want 1", len(prog.Components))
			}
			comp := prog.Components[0]
			if !comp.HasUnexecutedReturn {
				t.Fatalf("HasUnexecutedReturn = false, want true (UnexecutedBody=%+v)", comp.UnexecutedBody)
			}
			if len(comp.UnexecutedBody) != 1 {
				t.Fatalf("got %d UnexecutedBody diagnostics, want 1: %+v", len(comp.UnexecutedBody), comp.UnexecutedBody)
			}
			diag := comp.UnexecutedBody[0]
			if diag.Span.StartLine != tc.wantLine {
				t.Fatalf("Span.StartLine = %d, want %d (%+v)", diag.Span.StartLine, tc.wantLine, diag)
			}
			if !strings.Contains(diag.Hint, tc.wantHint) {
				t.Fatalf("Hint = %q, want to contain %q", diag.Hint, tc.wantHint)
			}
		})
	}
}

func TestLegacyBodyDetectsPreReturnDefaultsAndLocals(t *testing.T) {
	tests := []struct {
		name   string
		source string
	}{
		{
			name: "pre-return default if",
			source: `package page

type Props struct {
	Title string
}

func Page(props Props) Node {
	if props.Title == "" {
		props.Title = "Default"
	}
	return <p>{props.Title}</p>
}
`,
		},
		{
			name: "pre-return local var",
			source: `package page

type Props struct {
	Title string
}

func Page(props Props) Node {
	title := props.Title
	if title == "" {
		title = "Default"
	}
	return <p>{title}</p>
}
`,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			prog, err := parse(t, []byte(tc.source))
			if err != nil {
				t.Fatalf("Lower failed: %v", err)
			}
			comp := prog.Components[0]
			if len(comp.UnexecutedBody) == 0 {
				t.Fatalf("expected UnexecutedBody diagnostics, got none")
			}
			if comp.HasUnexecutedReturn {
				t.Fatalf("HasUnexecutedReturn = true, want false (UnexecutedBody=%+v)", comp.UnexecutedBody)
			}
		})
	}
}

func TestLegacyBodyAllowsCommentsAndValidIslands(t *testing.T) {
	t.Run("comments around return", func(t *testing.T) {
		src := `package page

func Page() Node {
	// leading comment
	return <p>ok</p>
	// trailing comment
}
`
		prog, err := parse(t, []byte(src))
		if err != nil {
			t.Fatalf("Lower failed: %v", err)
		}
		if len(prog.Components[0].UnexecutedBody) != 0 || prog.Components[0].HasUnexecutedReturn {
			t.Fatalf("unexpected UnexecutedBody: %+v", prog.Components[0].UnexecutedBody)
		}
	})

	t.Run("valid legacy island with handler control flow and factory", func(t *testing.T) {
		src := `package page

import "m31labs.dev/gosx/signal"

//gosx:island
func Counter() Node {
	// signal state
	count := signal.New(0)
	var doubled = signal.Derive(func() int { return count.Get() * 2 })
	inc := func() {
		if count.Get() >= 10 {
			return
		}
		count.Set(count.Get() + 1)
	}
	setBy := func(v int) func() {
		return func() {
			count.Set(v)
		}
	}
	return <div>
		<button onClick={inc}>{doubled}</button>
		<button onClick={setBy(0)}>Reset</button>
	</div>
}
`
		prog, err := parse(t, []byte(src))
		if err != nil {
			t.Fatalf("Lower failed: %v", err)
		}
		comp := prog.Components[0]
		if len(comp.UnexecutedBody) != 0 || comp.HasUnexecutedReturn {
			t.Fatalf("unexpected UnexecutedBody for valid island: %+v", comp.UnexecutedBody)
		}
		if _, err := ir.LowerIsland(prog, 0); err != nil {
			t.Fatalf("LowerIsland failed on valid island: %v", err)
		}
	})
}

func TestLegacyIslandEarlyReturnRejectedByLowerIsland(t *testing.T) {
	src := `package page

//gosx:island
func Secret() Node {
	if data.signedIn {
		return <p>Secret</p>
	}
	return <p>Sign in</p>
}
`
	prog, err := parse(t, []byte(src))
	if err != nil {
		t.Fatalf("Lower failed: %v", err)
	}
	comp := prog.Components[0]
	if !comp.HasUnexecutedReturn {
		t.Fatalf("expected HasUnexecutedReturn=true, got false (UnexecutedBody=%+v)", comp.UnexecutedBody)
	}
	if _, err := ir.LowerIsland(prog, 0); err == nil || !strings.Contains(err.Error(), "conditional or early return") {
		t.Fatalf("LowerIsland error = %v, want conditional or early return error", err)
	}
}

func TestLegacyBodyJSONBackwardCompatibility(t *testing.T) {
	var comp ir.Component
	if err := json.Unmarshal([]byte(`{"Name":"Page","Syntax":0,"Root":0}`), &comp); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if comp.UnexecutedBody != nil || comp.HasUnexecutedReturn {
		t.Fatalf("expected nil/false for older JSON, got %+v / %v", comp.UnexecutedBody, comp.HasUnexecutedReturn)
	}
}

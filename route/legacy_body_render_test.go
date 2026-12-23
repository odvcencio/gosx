package route

import (
	"errors"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

func TestRenderProgramComponentRejectsLegacyEarlyReturn(t *testing.T) {
	prog, err := gosx.Compile([]byte(`package page

func Page() gosx.Node {
	if data.signedIn {
		return <p>Secret</p>
	}
	return <p>Sign in</p>
}
`))
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}

	for _, signedIn := range []bool{false, true} {
		html, err := RenderProgramComponent(prog, "Page", ProgramRenderEnv{
			Values: map[string]any{"data": map[string]any{"signedIn": signedIn}},
		})
		if err == nil {
			t.Fatalf("signedIn=%v: expected error, got HTML %q", signedIn, html)
		}
		if html != "" {
			t.Fatalf("signedIn=%v: expected empty HTML on error, got %q", signedIn, html)
		}
		var renderErr *RenderError
		if !errors.As(err, &renderErr) {
			t.Fatalf("signedIn=%v: expected *RenderError, got %T: %v", signedIn, err, err)
		}
		if renderErr.Span.StartLine != 4 {
			t.Fatalf("signedIn=%v: Span.StartLine = %d, want 4", signedIn, renderErr.Span.StartLine)
		}
		if !strings.Contains(err.Error(), "conditional or early return") {
			t.Fatalf("signedIn=%v: unexpected error %v", signedIn, err)
		}
	}
}

func TestRenderProgramComponentRejectsLegacyPreReturnDefaults(t *testing.T) {
	prog, err := gosx.Compile([]byte(`package page

type Props struct {
	Title string
}

func Page(props Props) gosx.Node {
	if props.Title == "" {
		props.Title = "Default Title"
	}
	return <p>{props.Title}</p>
}
`))
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}

	html, err := RenderProgramComponent(prog, "Page", ProgramRenderEnv{})
	if err == nil {
		t.Fatalf("expected error, got HTML %q", html)
	}
	if html != "" {
		t.Fatalf("expected empty HTML on error, got %q", html)
	}
	var renderErr *RenderError
	if !errors.As(err, &renderErr) {
		t.Fatalf("expected *RenderError, got %T: %v", err, err)
	}
	if !strings.Contains(err.Error(), "statement before return") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestRenderProgramComponentRejectsNestedLegacyEarlyReturn(t *testing.T) {
	prog, err := gosx.Compile([]byte(`package page

func SecretPanel() gosx.Node {
	if data.signedIn {
		return <p>Secret</p>
	}
	return <p>Sign in</p>
}

func Page() gosx.Node {
	return <main><SecretPanel /></main>
}
`))
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}

	html, err := RenderProgramComponent(prog, "Page", ProgramRenderEnv{
		Values: map[string]any{"data": map[string]any{"signedIn": false}},
	})
	if err == nil {
		t.Fatalf("expected error for nested legacy early return, got HTML %q", html)
	}
	if html != "" {
		t.Fatalf("expected empty HTML on error, got %q", html)
	}
	if !strings.Contains(err.Error(), "conditional or early return") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestRenderProgramComponentRejectsLegacyIslandEarlyReturn(t *testing.T) {
	t.Run("early return rejected at compile time", func(t *testing.T) {
		_, err := gosx.Compile([]byte(`package page

//gosx:island
func Counter() gosx.Node {
	if data.signedIn {
		return <p>Secret</p>
	}
	return <p>Sign in</p>
}

func Page() gosx.Node {
	return <main><Counter /></main>
}
`))
		if err == nil || !strings.Contains(err.Error(), "conditional or early return") {
			t.Fatalf("Compile error = %v, want conditional or early return error", err)
		}
	})

	t.Run("pre-return statement rejected at render time", func(t *testing.T) {
		prog, err := gosx.Compile([]byte(`package page

//gosx:island
func Counter(label string) gosx.Node {
	if label == "" {
		label = "Default"
	}
	return <p>{label}</p>
}

func Page() gosx.Node {
	return <main><Counter /></main>
}
`))
		if err != nil {
			t.Fatalf("Compile: %v", err)
		}

		html, err := RenderProgramComponent(prog, "Page", ProgramRenderEnv{})
		if err == nil {
			t.Fatalf("expected error for legacy island pre-return statement, got HTML %q", html)
		}
		if html != "" {
			t.Fatalf("expected empty HTML on error, got %q", html)
		}
		if !strings.Contains(err.Error(), "statement before return") {
			t.Fatalf("unexpected error: %v", err)
		}
	})
}

func TestRenderProgramComponentAllowsLegacyComments(t *testing.T) {
	prog, err := gosx.Compile([]byte(`package page

func Page() gosx.Node {
	// leading comment
	return <p>Hello</p>
}
`))
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}

	html, err := RenderProgramComponent(prog, "Page", ProgramRenderEnv{})
	if err != nil {
		t.Fatalf("RenderProgramComponent: %v", err)
	}
	if html != "<p>Hello</p>" {
		t.Fatalf("html = %q, want %q", html, "<p>Hello</p>")
	}
}

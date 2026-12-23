package route

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

// Go code that renders a func component passes its props with
// ProgramRenderEnv.Props, so a guard in the component must see them.
func TestCallerPropsReachAFuncComponent(t *testing.T) {
	prog, err := gosx.Compile([]byte(`package app

func Card(props any) Node {
	return <div title={props.Label}>
		<b>{props.Label}</b>
		<If when={!props.Banned}><i>SECRET</i></If>
		<Line {...props} />
	</div>
}

func Line(props any) Node {
	return <u>{props.Label}</u>
}
`))
	if err != nil {
		t.Fatal(err)
	}
	type cardProps struct {
		Label  string
		Banned bool
	}
	for _, mode := range []string{"development", "production"} {
		for name, props := range map[string]any{
			"map":     map[string]any{"Label": "value", "Banned": true},
			"struct":  cardProps{Label: "value", Banned: true},
			"pointer": &cardProps{Label: "value", Banned: true},
		} {
			t.Run(mode+"/"+name, func(t *testing.T) {
				t.Setenv("GOSX_ENV", mode)
				got, err := RenderProgramComponent(prog, "Card", ProgramRenderEnv{Props: props})
				if err != nil {
					t.Fatal(err)
				}
				for _, want := range []string{`<div title="value">`, "<b>value</b>", "<u>value</u>"} {
					if !strings.Contains(got, want) {
						t.Errorf("missing %q in %s", want, got)
					}
				}
				if strings.Contains(got, "SECRET") {
					t.Errorf("a guard did not see the caller's props: %s", got)
				}
			})
		}
	}
}

// Without props the guard has nothing to decide on.
func TestFuncComponentWithoutCallerPropsIsRefused(t *testing.T) {
	prog, err := gosx.Compile([]byte("package app\n\nfunc Card(props any) Node {\n\treturn <If when={!props.Banned}><i>SECRET</i></If>\n}\n"))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("GOSX_ENV", "production")
	got, err := RenderProgramComponent(prog, "Card", ProgramRenderEnv{})
	if err == nil || got != "" {
		t.Fatalf("rendered %q, err %v; want an error", got, err)
	}
}

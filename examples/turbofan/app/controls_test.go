package app

import (
	"encoding/json"
	"os"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/client/bridge"
	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

func TestTurbofanBoundControls(t *testing.T) {
	source, err := os.ReadFile("page.gsx")
	if err != nil {
		t.Fatal(err)
	}
	compiled, err := gosx.Compile(source)
	if err != nil {
		t.Fatal(err)
	}
	var encoded []byte
	for i, component := range compiled.Components {
		if component.Name != "TurbofanControls" {
			continue
		}
		prog, err := ir.LowerIsland(compiled, i)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err = program.EncodeBinary(prog)
		if err != nil {
			t.Fatal(err)
		}
		break
	}
	if len(encoded) == 0 {
		t.Fatal("missing TurbofanControls program")
	}

	b := bridge.New()
	t.Cleanup(func() { b.DisposeIsland("controls") })
	if err := b.HydrateIsland("controls", "TurbofanControls", `{"View":"perspective","Period":"cutaway"}`, encoded, "bin"); err != nil {
		t.Fatal(err)
	}
	reconciler, ok := b.LookupReconciler("controls")
	if !ok {
		t.Fatal("TurbofanControls did not hydrate")
	}
	island, ok := reconciler.(*vm.Island)
	if !ok {
		t.Fatalf("reconciler is %T, want *vm.Island", reconciler)
	}
	if err := b.SetSharedSignalJSON("$turbofan.presentationState", `{"View":"perspective","Period":"cutaway","Ready":true}`); err != nil {
		t.Fatal(err)
	}

	handlers := map[string]string{}
	nodes := island.CurrentTree().Nodes
	for i := range nodes {
		node := &nodes[i]
		if node.Tag != "button" {
			continue
		}
		label := ""
		for _, childIndex := range node.Children {
			if childIndex >= 0 && childIndex < len(nodes) {
				label = nodes[childIndex].Text
			}
		}
		for _, attr := range node.Attrs {
			if attr.Name == "data-gosx-event-value" {
				t.Errorf("button %q has data-gosx-event-value=%q", label, attr.Value)
			}
		}
		for _, event := range node.Events {
			if event.Name == "onClick" || event.Name == "click" {
				handlers[label] = event.Handler
			}
		}
	}
	tests := []struct {
		label, view, period, event string
	}{
		{"Perspective", "perspective", "", `{}`},
		{"Side", "side", "", `{}`},
		{"Side", "side", "", `{"eventData":"wrong"}`},
		{"Cutaway", "", "cutaway", `{}`},
		{"Exterior", "", "exterior", `{}`},
		{"Intake", "intake", "", `{}`},
	}
	for i, tc := range tests {
		handler, ok := handlers[tc.label]
		if !ok || handler == "" {
			t.Fatalf("button %q has no click handler", tc.label)
		}
		if _, err := b.DispatchAction("controls", handler, tc.event); err != nil {
			t.Fatalf("click %s: %v", tc.label, err)
		}
		raw, err := b.GetSharedSignalJSON("$turbofan.presentation")
		if err != nil {
			t.Fatal(err)
		}
		presentation := struct {
			View     string
			Period   string
			Revision int
		}{}
		if err := json.Unmarshal([]byte(raw), &presentation); err != nil {
			t.Fatalf("presentation %s: %v", raw, err)
		}
		if presentation.View != tc.view || presentation.Period != tc.period || presentation.Revision != i+1 {
			t.Fatalf("after %s click: %+v, want View=%q Period=%q Revision=%d", tc.label, presentation, tc.view, tc.period, i+1)
		}
	}
}

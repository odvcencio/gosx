package scene3d

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx/crdt"
	"m31labs.dev/gosx/scene"
)

// DiffIR writes the same environment slot as DiffProps and has no field for
// most settings, so it must not drop the ones the slot already holds.
func TestDiffIRKeepsSettingsTheCanonicalIRCannotCarry(t *testing.T) {
	doc, err := Bind(crdt.NewDoc(), "merge")
	if err != nil {
		t.Fatal(err)
	}
	first := scene.EnvironmentIR{AmbientIntensity: 0.25, Exposure: 2, StudioIBL: &scene.StudioIBLConfig{Enabled: true}}
	if _, err := doc.Apply([]scene.Command{scene.SetSceneEnvironmentCommand(first)}, "scene"); err != nil {
		t.Fatal(err)
	}
	// Each canonical write must merge again, and its omitted fields are off.
	before := scene.IR{Environment: scene.IREnvironment{AmbientIntensity: 0.25, Exposure: 2}}
	for _, ambient := range []float64{0.75, 0.5} {
		next := scene.IR{Environment: scene.IREnvironment{AmbientIntensity: ambient}}
		if _, _, err := doc.DiffIR(before, next, "ir"); err != nil {
			t.Fatal(err)
		}
		before = next
	}
	commands, err := doc.Commands()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(commands)
	if err != nil {
		t.Fatal(err)
	}
	got := string(raw)
	for _, want := range []string{`"studioIBL"`, `"ambientIntensity":0.5`, `"shape":"sceneIR"`} {
		if !strings.Contains(got, want) {
			t.Errorf("late joiner lacks %s: %s", want, got)
		}
	}
	if strings.Contains(got, `"exposure"`) {
		t.Errorf("late joiner kept an exposure the canonical IR had cleared: %s", got)
	}
}

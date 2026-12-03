//go:build gosx_devinspector

package motion_test

import (
	"crypto/sha256"
	"fmt"
	"os"
	"runtime"
	"strings"
	"testing"

	m "m31labs.dev/gosx/motion"
)

func TestStudioOriginsBuilderCallersAndProgramIdentity(t *testing.T) {
	first := m.NewProgram("shared")
	_, _, scrollLine, _ := runtime.Caller(0)
	first.ScrollProgress("same", "#card", m.AxisY)
	_, _, springLine, _ := runtime.Caller(0)
	first.Spring("spring", 0, m.SpringOptions{Physics: m.Spring{Damping: 20}})
	second := m.NewProgram("shared")
	_, _, secondLine, _ := runtime.Caller(0)
	second.ScrollProgress("same", "#other", m.AxisX)
	a, b := m.StudioOrigins(first), m.StudioOrigins(second)
	if a.Schema != 1 || a.ProgramID != "shared" || !a.Program.Editable || !b.Program.Editable || a.Program.Line == b.Program.Line {
		t.Fatalf("program origins: %+v / %+v", *a.Program, *b.Program)
	}
	_, file, _, _ := runtime.Caller(0)
	src, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	digest := fmt.Sprintf("%x", sha256.Sum256(src))
	for _, check := range []struct {
		origin     m.StudioOrigin
		line       int
		expression string
	}{
		{a.Signals["same"], scrollLine + 1, "first.ScrollProgress"},
		{a.Signals["spring"], springLine + 1, "first.Spring"},
		{b.Signals["same"], secondLine + 1, "second.ScrollProgress"},
	} {
		line := strings.Split(string(src), "\n")[check.line-1]
		col := strings.Index(line, check.expression) + 1
		if check.origin != (m.StudioOrigin{File: "motion/studio_origin_test.go", Line: check.line, Column: col, SHA256: digest, Editable: true}) {
			t.Errorf("%s origin: %+v", check.expression, check.origin)
		}
	}
}

func TestStudioOriginsBareProgramIsPreviewOnlyAfterMutation(t *testing.T) {
	p := &m.Program{ID: "literal", Version: 1, Signals: []m.SignalSpec{{ID: "bare", Kind: m.SignalSpring, Damping: 12}}}
	decoy := &m.Program{ID: "literal", Version: 1, Signals: []m.SignalSpec{{ID: "bare", Kind: m.SignalSpring, Damping: 13}}}
	p.Signals[0].Damping = decoy.Signals[0].Damping
	for _, program := range []*m.Program{p, decoy} {
		origin := m.StudioOrigins(program)
		if origin.Program == nil || *origin.Program != (m.StudioOrigin{}) || origin.Signals["bare"] != (m.StudioOrigin{}) {
			t.Fatalf("uncaptured program exposed source coordinates: %+v, %+v", origin.Program, origin.Signals["bare"])
		}
	}
}

func TestStudioOriginsStagger(t *testing.T) {
	built := m.NewProgram("recipe")
	clock := built.Playhead("time")
	_, _, recipeLine, _ := runtime.Caller(0)
	tracks := m.ExpandStagger(m.Track{Keys: []m.Key{{T: 0, Value: m.ScalarV(0)}, {T: 1, Value: m.ScalarV(1)}}}, []int{4, 8}, m.StaggerSpec{Delay: .1})
	if _, err := built.SampleTrack("offset", clock, tracks[0]); err != nil {
		t.Fatal(err)
	}
	origins := m.StudioOrigins(built)
	if len(origins.Stagger) != 1 {
		t.Fatalf("stagger: %+v", origins)
	}
	stagger := origins.Stagger[0]
	if !stagger.Editable || stagger.Line != recipeLine+1 || stagger.SignalID != "offset" || fmt.Sprint(stagger.TrackIDs) != "[4 8]" {
		t.Fatalf("stagger: %+v", stagger)
	}
	stagger.TrackIDs[0] = -1
	if m.StudioOrigins(built).Stagger[0].TrackIDs[0] != 4 {
		t.Fatal("origin accessor shared mutable storage")
	}
}

func TestStudioOriginsAmbiguousReceiverIsPreviewOnly(t *testing.T) {
	p := m.NewProgram("preview")
	studioComputed(p)
	origin := m.StudioOrigins(p).Signals["computed"]
	if origin.Editable || origin.File != "" || origin.Column != 0 {
		t.Fatalf("ambiguous receiver origin: %+v", origin)
	}
}

func TestStudioOriginsComputedValuesArePreviewOnly(t *testing.T) {
	p := m.NewProgram("computed-values")
	damping := 12.0
	p.Spring("spring", 0, m.SpringOptions{Physics: m.Spring{Damping: damping}})
	if origin := m.StudioOrigins(p).Signals["spring"]; origin.Editable || origin.File != "" {
		t.Fatalf("computed options: %+v", origin)
	}
}

func studioComputed(p *m.Program) {
	p.Spring("computed", 1, m.SpringOptions{})
}

func TestStudioOriginsSameLineConstructorsArePreviewOnly(t *testing.T) {
	// Evaluating both constructors on one line leaves runtime provenance ambiguous.
	programs := []*m.Program{m.NewProgram("first"), m.NewProgram("second")}
	for _, p := range programs {
		if origin := m.StudioOrigins(p).Program; *origin != (m.StudioOrigin{}) {
			t.Fatalf("same-line constructor exposed source coordinates: %+v", origin)
		}
	}
}

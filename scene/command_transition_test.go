package scene

import (
	"encoding/json"
	"math"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestCommandTransitionSharedGoldenAndIndependentSamples(t *testing.T) {
	data, err := os.ReadFile("testdata/command-transition.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct{ From, To, Midpoint []Command }
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	source := CommandTransition{From: fixture.From, To: fixture.To}
	player, err := source.Prepare()
	if err != nil {
		t.Fatal(err)
	}
	mid, err := player.Sample(.5)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(mid, fixture.Midpoint) {
		t.Fatalf("midpoint: %#v", mid)
	}
	mid[0].Data.(map[string]any)["x"] = float64(999)
	fixture.From[0].Data.(map[string]any)["x"] = float64(888)
	for _, at := range []float64{1, 0, .9, .5} {
		got, err := player.Sample(at)
		if err != nil {
			t.Fatal(err)
		}
		if at == .5 && !reflect.DeepEqual(got, fixture.Midpoint) {
			t.Fatal("sample/source mutation or seek order changed the pose")
		}
	}
	for _, at := range []float64{math.NaN(), math.Inf(1)} {
		if _, err := player.Sample(at); err == nil {
			t.Fatal("accepted nonfinite progress")
		}
	}
	a, _ := player.Sample(-1)
	b, _ := player.Sample(0)
	if !reflect.DeepEqual(a, b) {
		t.Fatal("did not clamp negative progress")
	}
}

func TestCommandTransitionGeometryVisibilityAndRewind(t *testing.T) {
	// Canonical IR omits zero coordinates; absolute upserts must restore them.
	label := func(z float64) Command {
		return Command{Kind: CommandCreateObject, ObjectID: "caption", Data: map[string]any{"kind": "label", "props": map[string]any{"text": "route", "z": z}}}
	}
	from := []Command{{Kind: CommandRemoveObject, ObjectID: "caption"}, label(0), {Kind: CommandCreateObject, ObjectID: "edge", Data: map[string]any{"geometry": "lines", "props": map[string]any{"points": []any{map[string]any{"x": 1}}, "lineSegments": [][]int{{0, 1}}}}}}
	to := []Command{label(2), {Kind: CommandRemoveObject, ObjectID: "edge"}}
	p, err := (CommandTransition{From: from, To: to}).Prepare()
	if err != nil {
		t.Fatal(err)
	}
	mid, _ := p.Sample(.5)
	if len(mid) != 2 || mid[0].Data.(map[string]any)["props"].(map[string]any)["z"] != float64(1) || mid[1].Kind != CommandCreateObject {
		t.Fatalf("bad retained pose: %+v", mid)
	}
	end, _ := p.Sample(1)
	if end[1].Kind != CommandRemoveObject {
		t.Fatal("explicit remove did not settle")
	}
	start, _ := p.Sample(0)
	props := start[1].Data.(map[string]any)["props"].(map[string]any)
	if props["z"] != float64(0) || props["scaleX"] != float64(1) || props["points"].([]any)[0].(map[string]any)["z"] != float64(0) {
		t.Fatalf("missing normalized geometry defaults: %+v", props)
	}
	// Geometry types and index topology never become fractional or mixed types.
	a := Command{Kind: CommandCreateObject, ObjectID: "mesh", Data: map[string]any{"geometry": "box", "props": map[string]any{"width": 1}}}
	b := Command{Kind: CommandCreateObject, ObjectID: "mesh", Data: map[string]any{"geometry": "sphere", "props": map[string]any{"radius": 2}}}
	p, err = (CommandTransition{From: []Command{a}, To: []Command{b}}).Prepare()
	if err != nil {
		t.Fatal(err)
	}
	got, _ := p.Sample(.5)
	if got[0].Data.(map[string]any)["geometry"] != "box" {
		t.Fatal("interpolated incompatible object kinds")
	}
}

func TestCommandTransitionRejectsUnmatchedUnsafeAndUnboundedData(t *testing.T) {
	deep := any(float64(1))
	for range 34 {
		deep = []any{deep}
	}
	for _, c := range []Command{
		{Kind: CommandCreateObject, Data: map[string]any{}},
		{Kind: 99, Data: map[string]any{}},
		{Kind: CommandSetCamera, Data: map[string]any{"constructor": map[string]any{"polluted": true}}},
		{Kind: CommandSetCamera, Data: deep},
		{Kind: CommandSetCamera, Data: map[string]any{"z": math.NaN()}},
		{Kind: CommandSetCamera, Data: map[string]any{"text": strings.Repeat("x", 4<<20)}},
	} {
		if _, err := (CommandTransition{To: []Command{c}}).Prepare(); err == nil {
			t.Fatalf("accepted invalid unmatched command: %v", c.Kind)
		}
	}
	if _, err := (CommandTransition{From: make([]Command, 10001)}).Prepare(); err == nil {
		t.Fatal("accepted too many commands")
	}
}

func TestCommandTransitionKinds16To19(t *testing.T) {
	newPatches := func(v float64) []any {
		return []any{map[string]any{
			"target":   "object",
			"id":       "mesh",
			"uniforms": map[string]any{"v": v},
		}}
	}
	from := []Command{
		{Kind: 16, ObjectID: "a", Data: map[string]any{"x": float64(0)}},
		{Kind: 17, ObjectID: "b", Data: map[string]any{"x": float64(10)}},
		{Kind: CommandSetRibbonPoints, ObjectID: "ribbon", Data: map[string]any{"x": float64(0)}},
		{Kind: CommandPatchUniforms, Data: map[string]any{"patches": newPatches(0)}},
	}
	to := []Command{
		{Kind: 16, ObjectID: "a", Data: map[string]any{"x": float64(10)}},
		{Kind: 17, ObjectID: "b", Data: map[string]any{"x": float64(30)}},
		{Kind: CommandSetRibbonPoints, ObjectID: "ribbon", Data: map[string]any{"x": float64(20)}},
		{Kind: CommandPatchUniforms, Data: map[string]any{"patches": newPatches(10)}},
	}
	player, err := (CommandTransition{From: from, To: to}).Prepare()
	if err != nil {
		t.Fatalf("Prepare kinds 16..19: %v", err)
	}
	mid, err := player.Sample(0.5)
	if err != nil {
		t.Fatalf("Sample kinds 16..19: %v", err)
	}
	if len(mid) != 4 {
		t.Fatalf("midpoint commands = %d, want 4: %+v", len(mid), mid)
	}
	wantX := []float64{5, 20, 10}
	for i, want := range wantX {
		data, ok := mid[i].Data.(map[string]any)
		if !ok || data["x"] != want {
			t.Errorf("mid[%d] (kind %v) data = %v, want x=%v", i, mid[i].Kind, mid[i].Data, want)
		}
	}
	if mid[2].Kind != CommandSetRibbonPoints {
		t.Errorf("mid[2].Kind = %v, want CommandSetRibbonPoints", mid[2].Kind)
	}
	if mid[3].Kind != CommandPatchUniforms {
		t.Errorf("mid[3].Kind = %v, want CommandPatchUniforms", mid[3].Kind)
	}
	patches, ok := mid[3].Data.(map[string]any)["patches"].([]any)
	if !ok || len(patches) != 1 {
		t.Fatalf("patch uniforms data = %v, want one patch", mid[3].Data)
	}
	patch, ok := patches[0].(map[string]any)
	if !ok {
		t.Fatalf("patch = %T, want map", patches[0])
	}
	if patch["target"] != "object" || patch["id"] != "mesh" {
		t.Errorf("patch identity = %v/%v, want object/mesh", patch["target"], patch["id"])
	}
	if got := patch["uniforms"].(map[string]any)["v"]; got != float64(5) {
		t.Errorf("patch uniform v = %v, want 5", got)
	}

	// Kinds at or beyond commandKindCount are rejected.
	if _, err := (CommandTransition{To: []Command{{Kind: commandKindCount, Data: map[string]any{"x": float64(1)}}}}).Prepare(); err == nil {
		t.Error("accepted kind == commandKindCount")
	}
	// CommandSetRibbonPoints (18) requires an ObjectID, like the kinds up to
	// CommandSetLight; CommandPatchUniforms (19) must not.
	if _, err := (CommandTransition{To: []Command{{Kind: CommandSetRibbonPoints, Data: map[string]any{"x": float64(1)}}}}).Prepare(); err == nil {
		t.Error("accepted CommandSetRibbonPoints without ObjectID")
	}
	if _, err := (CommandTransition{
		From: []Command{{Kind: CommandSetRibbonPoints, ObjectID: "ribbon", Data: map[string]any{"x": float64(0)}}},
		To:   []Command{{Kind: CommandSetRibbonPoints, Data: map[string]any{"x": float64(1)}}},
	}).Prepare(); err == nil {
		t.Error("accepted CommandSetRibbonPoints without ObjectID in To")
	}
	if _, err := (CommandTransition{To: []Command{{Kind: CommandPatchUniforms, Data: map[string]any{"patches": newPatches(1)}}}}).Prepare(); err != nil {
		t.Errorf("rejected CommandPatchUniforms without ObjectID: %v", err)
	}
}

func TestCommandTransitionDiscreteAndHexInterpolation(t *testing.T) {
	for _, key := range []string{"target", "attachment", "shape"} {
		if !transitionDiscreteFields[key] {
			t.Errorf("transitionDiscreteFields[%q] = false, want true", key)
		}
	}
	mk := func(hex string, custom string) Command {
		return Command{Kind: CommandSetLight, ObjectID: "hemi", Data: map[string]any{
			"color":       hex,
			"groundColor": hex,
			"customTint":  custom,
			"target":      hex,
			"attachment":  hex,
			"shape":       hex,
			"badHex":      "#gggggg",
			"shortHex":    "#fff",
		}}
	}
	from := mk("#000000", "#102030")
	to := mk("#ffffff", "#406080")
	// badHex/shortHex endpoints differ only in validity/length cases above;
	// give them distinct To values so stepping is observable.
	to.Data.(map[string]any)["badHex"] = "#ffffff"
	to.Data.(map[string]any)["shortHex"] = "#000000"

	player, err := (CommandTransition{From: []Command{from}, To: []Command{to}}).Prepare()
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	mid, err := player.Sample(0.5)
	if err != nil {
		t.Fatalf("Sample(0.5): %v", err)
	}
	data, ok := mid[0].Data.(map[string]any)
	if !ok {
		t.Fatalf("midpoint data = %T", mid[0].Data)
	}
	wantMid := map[string]any{
		"color":       "#808080",
		"groundColor": "#808080",
		"customTint":  "#284058",
		// Discrete fields never interpolate, even for #rrggbb-shaped values.
		"target":     "#000000",
		"attachment": "#000000",
		"shape":      "#000000",
		// Invalid or non-7-char hex strings step instead of interpolating.
		"badHex":   "#gggggg",
		"shortHex": "#fff",
	}
	for key, want := range wantMid {
		if data[key] != want {
			t.Errorf("midpoint[%q] = %v, want %v", key, data[key], want)
		}
	}
	end, err := player.Sample(1)
	if err != nil {
		t.Fatalf("Sample(1): %v", err)
	}
	endData := end[0].Data.(map[string]any)
	for _, key := range []string{"target", "attachment", "shape", "groundColor", "customTint"} {
		if endData[key] != to.Data.(map[string]any)[key] {
			t.Errorf("endpoint[%q] = %v, want %v", key, endData[key], to.Data.(map[string]any)[key])
		}
	}
}


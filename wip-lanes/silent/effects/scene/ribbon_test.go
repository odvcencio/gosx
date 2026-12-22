package scene

import (
	"encoding/json"
	"math"
	"reflect"
	"testing"
)

func TestRibbonPointsRoundTripFloat32(t *testing.T) {
	in := []Vector3{{1.5, -2.25, 3}, {0, 0, 0}, {1e-3, 4096.5, -7}}
	out, err := DecodeRibbonPoints(EncodeRibbonPoints(in))
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != len(in) {
		t.Fatalf("got %d points, want %d", len(out), len(in))
	}
	for i := range in {
		for axis, pair := range [][2]float64{{in[i].X, out[i].X}, {in[i].Y, out[i].Y}, {in[i].Z, out[i].Z}} {
			if float32(pair[0]) != float32(pair[1]) {
				t.Fatalf("point %d axis %d: got %v want %v", i, axis, pair[1], float32(pair[0]))
			}
		}
	}
}

func TestRibbonPointsWireIsCompact(t *testing.T) {
	points := make([]Vector3, 8)
	for i := range points {
		points[i] = Vector3{float64(i) * 1.37, 2.5, -3.1}
	}
	raw, err := json.Marshal(SetRibbonPointsCommand("trail", points))
	if err != nil {
		t.Fatal(err)
	}
	// 8 points are 96 bytes of float32, 128 base64 characters, plus a small envelope.
	if len(raw) > 190 {
		t.Fatalf("8-point command is %d bytes of JSON: %s", len(raw), raw)
	}
}

func TestDecodeRibbonPointsRejectsBadData(t *testing.T) {
	if _, err := DecodeRibbonPoints("!!!"); err == nil {
		t.Fatal("want an error for invalid base64")
	}
	if _, err := DecodeRibbonPoints("AAAA"); err == nil { // 3 bytes
		t.Fatal("want an error for a partial triple")
	}
	if _, _, err := DecodeRibbonPointsCommand(Command{Kind: CommandSetTransform}); err == nil {
		t.Fatal("want an error for the wrong command kind")
	}
	bad := SetRibbonPointsCommand("x", []Vector3{{1, 2, 3}})
	bad.Data.(map[string]any)["count"] = 2
	if _, _, err := DecodeRibbonPointsCommand(bad); err == nil {
		t.Fatal("want an error when count and payload disagree")
	}
}

func TestSetRibbonPointsCommandSurvivesJSON(t *testing.T) {
	in := []Vector3{{1, 2, 3}, {4, 5, 6}}
	raw, err := json.Marshal([]Command{SetRibbonPointsCommand("trail", in)})
	if err != nil {
		t.Fatal(err)
	}
	var decoded []Command
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded[0].Kind != 18 {
		t.Fatalf("kind %d, want 18: the number is a wire contract", decoded[0].Kind)
	}
	id, out, err := DecodeRibbonPointsCommand(decoded[0])
	if err != nil || id != "trail" || !reflect.DeepEqual(out, in) {
		t.Fatalf("got %q %v %v", id, out, err)
	}
}

func TestRibbonTrailKeepsNewestFirst(t *testing.T) {
	trail := NewRibbonTrail("t", 3)
	if trail.Len() != 0 {
		t.Fatal("new trail must be empty")
	}
	for i := 1; i <= 5; i++ {
		trail.Push(Vector3{X: float64(i)})
	}
	got := trail.Points(nil)
	want := []Vector3{{X: 5}, {X: 4}, {X: 3}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	trail.Reset()
	if trail.Len() != 0 || len(trail.Points(nil)) != 0 {
		t.Fatal("Reset must empty the trail")
	}
	trail.Push(Vector3{X: 9})
	if got := trail.Points(nil); len(got) != 1 || got[0].X != 9 {
		t.Fatalf("after reset got %v", got)
	}
	_, pts, err := DecodeRibbonPointsCommand(trail.Command())
	if err != nil || len(pts) != 1 {
		t.Fatalf("command: %v %v", pts, err)
	}
}

func TestRibbonTrailDoesNotAllocatePerFrame(t *testing.T) {
	trail := NewRibbonTrail("t", 8)
	scratch := make([]Vector3, 0, 8)
	allocs := testing.AllocsPerRun(100, func() {
		trail.Push(Vector3{X: 1})
		scratch = trail.Points(scratch[:0])
	})
	if allocs != 0 {
		t.Fatalf("Push+Points allocated %v times per run", allocs)
	}
}

func TestRibbonLowersIntoSceneIR(t *testing.T) {
	g := NewGraph(Ribbon{
		ID: "trail", Capacity: 4,
		Points:    []Vector3{{1, 0, 0}, {2, 0, 0}, {3, 0, 0}, {4, 0, 0}, {5, 0, 0}, {math.NaN(), 0, 0}},
		HeadWidth: 0.2, TailWidth: 0.02, WidthMode: RibbonWidthScreen,
		TailAlpha: 0, Color: " #ff8800 ", Blend: "Additive",
	}, Ribbon{ID: "  "}, Ribbon{ID: "plain"})
	ir := g.SceneIR()
	if len(ir.Ribbons) != 3 || ir.Ribbons[1].ID != "scene-ribbon-1" {
		t.Fatalf("got %+v, want 3 ribbons, the one with a blank ID named scene-ribbon-1", ir.Ribbons)
	}
	r := ir.Ribbons[0]
	if r.ID != "trail" || r.Capacity != 4 || r.Count != 4 || r.WidthMode != "screen" || r.Blend != "additive" || r.Color != "#ff8800" || r.HeadAlpha != 1 || r.TailAlpha != 0 {
		t.Fatalf("unexpected record %+v", r)
	}
	points, err := DecodeRibbonPoints(r.Points)
	if err != nil || len(points) != 4 || points[3].X != 4 {
		t.Fatalf("points %v err %v", points, err)
	}
	if p := ir.Ribbons[2]; p.Capacity != RibbonDefaultCapacity || p.Count != 0 || p.Points != "" {
		t.Fatalf("defaults wrong: %+v", p)
	}
	legacy := ir.legacyProps()
	list, _ := legacy["ribbons"].([]map[string]any)
	if len(list) != 3 || list[0]["points"] != r.Points {
		t.Fatalf("legacy props missing ribbons: %v", legacy["ribbons"])
	}
}

func TestRibbonCapacityIsClamped(t *testing.T) {
	if got := NewRibbonTrail("x", 1000).Capacity(); got != RibbonMaxCapacity {
		t.Fatalf("got %d", got)
	}
	if got := NewRibbonTrail("x", 1).Capacity(); got != RibbonMinCapacity {
		t.Fatalf("got %d", got)
	}
	if got := NewRibbonTrail("x", 0).Capacity(); got != RibbonDefaultCapacity {
		t.Fatalf("got %d", got)
	}
}

func TestDiffSceneSendsOnlyPointsForAChangedRibbon(t *testing.T) {
	make3 := func(x float64) SceneIR {
		return NewGraph(Ribbon{ID: "trail", Capacity: 8, Points: []Vector3{{x, 0, 0}, {x - 1, 0, 0}}, HeadWidth: 0.1}).SceneIR()
	}
	diff := DiffScene(make3(1), make3(2), DiffOptions{})
	if len(diff.Commands) != 1 || diff.Commands[0].Kind != CommandSetRibbonPoints || diff.Commands[0].ObjectID != "trail" {
		t.Fatalf("want one CommandSetRibbonPoints, got %+v", diff.Commands)
	}
	if len(diff.RemountFields) != 0 {
		t.Fatalf("remount fields %v", diff.RemountFields)
	}
	if got := DiffScene(make3(1), make3(1), DiffOptions{}).Commands; len(got) != 0 {
		t.Fatalf("identical scenes produced %v", got)
	}
	// A style change replaces the record: remove then create.
	restyled := NewGraph(Ribbon{ID: "trail", Capacity: 8, Points: []Vector3{{1, 0, 0}, {0, 0, 0}}, HeadWidth: 0.5}).SceneIR()
	cmds := DiffScene(make3(1), restyled, DiffOptions{}).Commands
	if len(cmds) != 2 || cmds[0].Kind != CommandRemoveObject || cmds[1].Kind != CommandCreateObject {
		t.Fatalf("style change should replace the ribbon, got %+v", cmds)
	}
	if payload, ok := cmds[1].Data.(CommandPayload); !ok || payload.Kind != "ribbon" {
		t.Fatalf("create payload %+v", cmds[1].Data)
	}
}

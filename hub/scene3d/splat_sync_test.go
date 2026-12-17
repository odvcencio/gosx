package scene3d

import (
	"testing"

	"m31labs.dev/gosx/crdt"
	"m31labs.dev/gosx/scene"
)

func TestApplyAndExtractSplatSnapshots(t *testing.T) {
	doc, err := Bind(crdt.NewDoc(), "splat")
	if err != nil {
		t.Fatal(err)
	}
	initial := scene.IR{Nodes: []scene.IRNode{{Kind: "splat", ID: "chair", Splat: &scene.IRSplatNode{Src: "chair.ply", FallbackPosterURL: "poster.png"}}}}
	commands, _, err := doc.ApplySplatDiff(scene.IR{}, initial, "initial")
	if err != nil || len(commands) != 1 {
		t.Fatalf("apply: commands=%#v err=%v", commands, err)
	}
	snapshots, err := doc.ExtractSplatSnapshots()
	if err != nil || len(snapshots) != 1 || snapshots[0].Src != "chair.ply" {
		t.Fatalf("snapshots=%#v err=%v", snapshots, err)
	}
	changed := initial
	changed.Nodes = append([]scene.IRNode(nil), initial.Nodes...)
	copyNode := changed.Nodes[0]
	copyNode.Splat = &scene.IRSplatNode{Src: "chair-next.ply"}
	changed.Nodes[0] = copyNode
	if _, _, err := doc.ApplySplatDiff(initial, changed, "change"); err != nil {
		t.Fatal(err)
	}
	snapshots, err = doc.ExtractSplatSnapshots()
	if err != nil || len(snapshots) != 1 || snapshots[0].Src != "chair-next.ply" {
		t.Fatalf("after patch snapshots=%#v err=%v", snapshots, err)
	}
}

func TestApplySplatDiffPreservesNonSplatCreateCommands(t *testing.T) {
	mesh := scene.Command{Kind: scene.CommandCreateObject, ObjectID: "mesh", Data: scene.CommandPayload{Geometry: "box"}}
	light := scene.Command{Kind: scene.CommandCreateObject, ObjectID: "light", Data: scene.CommandPayload{Kind: "light"}}
	splat := scene.Command{Kind: scene.CommandCreateObject, ObjectID: "splat", Data: scene.CommandPayload{Kind: "splat"}}
	got := filterCanonicalSplatCommands([]scene.Command{mesh, light, splat}, map[string]scene.IRNode{}, map[string]scene.IRNode{})
	if len(got) != 2 || got[0].ObjectID != "mesh" || got[1].ObjectID != "light" {
		t.Fatalf("non-splat creates were not preserved: %#v", got)
	}
}

func TestSplatEventEncodingQueueAndDedup(t *testing.T) {
	first := SplatImpulseEvent{ObjectID: "chair", Tick: 4, EventID: "b"}
	encoded, err := EncodeSplatImpulse(first)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := DecodeSplatImpulse(encoded)
	if err != nil || decoded != first {
		t.Fatalf("decoded=%+v err=%v", decoded, err)
	}
	var queue SplatEventQueue
	if !queue.Push(first) || queue.Push(first) {
		t.Fatal("event deduplication failed")
	}
	queue.Push(SplatImpulseEvent{ObjectID: "chair", Tick: 2, EventID: "a"})
	ordered := queue.Drain()
	if len(ordered) != 2 || ordered[0].EventID != "a" || ordered[1].EventID != "b" {
		t.Fatalf("queue order=%+v", ordered)
	}
	keyframe := SplatCageKeyframe{ObjectID: "chair", Tick: 5, TopologyHash: "abc", Positions: []float32{1, 2, 3}}
	frameBytes, err := EncodeSplatCageKeyframe(keyframe)
	if err != nil {
		t.Fatal(err)
	}
	frame, err := DecodeSplatCageKeyframe(frameBytes)
	if err != nil || len(frame.Positions) != 3 {
		t.Fatalf("frame=%+v err=%v", frame, err)
	}
}

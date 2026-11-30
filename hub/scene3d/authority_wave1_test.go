package scene3d

import (
	"testing"

	"m31labs.dev/gosx/crdt"
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/scene"
)

func TestCommandsForPatchesDeleteCreateKeyEmitsRemove(t *testing.T) {
	raw := crdt.NewDoc()
	bound, err := Bind(raw, "scene")
	if err != nil {
		t.Fatal(err)
	}
	base := scene.SceneIR{
		Objects: []scene.ObjectIR{{
			ID:   "box",
			Kind: "box",
		}},
	}
	if _, _, err := bound.DiffScene(scene.SceneIR{}, base, "seed"); err != nil {
		t.Fatal(err)
	}

	var got []scene.Command
	bound.Watch(func(cmds []scene.Command) {
		got = append(got, cmds...)
	})

	if err := raw.Delete(crdt.Root, bound.objectKey("box", fieldCreate)); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Commit("delete create key"); err != nil {
		t.Fatal(err)
	}

	foundRemove := false
	for _, cmd := range got {
		if cmd.Kind == scene.CommandRemoveObject && cmd.ObjectID == "box" {
			foundRemove = true
			break
		}
	}
	if !foundRemove {
		t.Fatalf("expected CommandRemoveObject for deleted create key, got %+v", got)
	}
}

func TestChangeGateHandlesCRDTDeleteAndProtectsRootIndex(t *testing.T) {
	raw := crdt.NewDoc()
	bound, err := Bind(raw, "scene")
	if err != nil {
		t.Fatal(err)
	}
	guard := func(_ *hub.Client, target Target) bool {
		if target.Index {
			return false
		}
		return target.ObjectID == "allowed"
	}
	gate := ChangeGate("doc", bound, guard, nil)
	client := &hub.Client{}

	// 1. Authorized CRDT delete on "allowed" object must succeed.
	authTarget := crdt.Change{
		ActorID: "peer1",
		Seq:     1,
		Ops: []crdt.Op{{
			ID:     crdt.OpID{Counter: 1, Actor: "peer1"},
			Action: "delete",
			Obj:    crdt.Root,
			Prop:   bound.objectKey("allowed", fieldCreate),
		}},
	}
	if err := gate(client, "doc", []crdt.Change{authTarget}); err != nil {
		t.Fatalf("expected authorized delete op to pass ChangeGate, got %v", err)
	}

	// 2. Unauthorized CRDT delete on locked object must be refused.
	denyChange := crdt.Change{
		ActorID: "peer1",
		Seq:     2,
		Ops: []crdt.Op{{
			ID:     crdt.OpID{Counter: 2, Actor: "peer1"},
			Action: "delete",
			Obj:    crdt.Root,
			Prop:   bound.objectKey("locked", fieldCreate),
		}},
	}
	if err := gate(client, "doc", []crdt.Change{denyChange}); err == nil {
		t.Fatal("expected ChangeGate to refuse unauthorized delete op")
	}

	// 3. Unauthorized delete on root object index key must fail closed through guard.
	idxChange := crdt.Change{
		ActorID: "peer1",
		Seq:     3,
		Ops: []crdt.Op{{
			ID:     crdt.OpID{Counter: 3, Actor: "peer1"},
			Action: "delete",
			Obj:    crdt.Root,
			Prop:   bound.indexKey,
		}},
	}
	if err := gate(client, "doc", []crdt.Change{idxChange}); err == nil {
		t.Fatal("expected ChangeGate to fail closed on root index delete")
	}
}

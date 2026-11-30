package crdt

import (
	"sync"
	"testing"
	"time"

	crdtsync "m31labs.dev/gosx/crdt/sync"
)

func TestSyncStateConcurrentGenerateReceiveRace(t *testing.T) {
	docA := NewDoc()
	docB := NewDoc()
	if err := docA.Put(Root, "seed", StringValue("init")); err != nil {
		t.Fatal(err)
	}
	if _, err := docA.Commit("seed"); err != nil {
		t.Fatal(err)
	}
	stateA := crdtsync.NewState()
	stateB := crdtsync.NewState()

	// Seed one round first so heads exist.
	if msg, ok := docA.GenerateSyncMessage(stateA); ok {
		if err := docB.ReceiveSyncMessage(stateB, msg); err != nil {
			t.Fatal(err)
		}
	}

	var wg sync.WaitGroup
	for g := 0; g < 6; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				if id%2 == 0 {
					msg, ok := docA.GenerateSyncMessage(stateA)
					if ok && len(msg) > 0 {
						_ = docB.ReceiveSyncMessage(stateB, msg)
					}
				} else {
					_ = docA.Put(Root, "k", IntValue(int64(i)))
					_, _ = docA.Commit("step")
					msg, ok := docB.GenerateSyncMessage(stateB)
					if ok && len(msg) > 0 {
						_ = docA.ReceiveSyncMessage(stateA, msg)
					}
				}
			}
		}(g)
	}
	wg.Wait()
}

func mustTestActor(t *testing.T, hexStr string) ActorID {
	t.Helper()
	a, err := ParseActorID(hexStr)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestLWWStaleRemoteOpsEmitZeroPatchesAndMonotonicIncrementID(t *testing.T) {
	// Doc with higher ActorID writes newer value first.
	docHigh := newDocWithActor(mustTestActor(t, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"))
	docLow := newDocWithActor(mustTestActor(t, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"))

	if err := docHigh.Put(Root, "title", StringValue("winner")); err != nil {
		t.Fatal(err)
	}
	if _, err := docHigh.Commit("high put"); err != nil {
		t.Fatal(err)
	}

	var seen []Patch
	docHigh.OnChange(func(patches []Patch) {
		seen = append(seen, patches...)
	})

	// Stale concurrent remote Put from lower actor at counter 1 loses LWW.
	if err := docLow.Put(Root, "title", StringValue("loser")); err != nil {
		t.Fatal(err)
	}
	if _, err := docLow.Commit("low put"); err != nil {
		t.Fatal(err)
	}
	if err := docHigh.Merge(docLow); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 0 {
		t.Fatalf("stale losing Put must emit 0 patches, got %+v", seen)
	}
	v, _, err := docHigh.Get(Root, "title")
	if err != nil || v.Str != "winner" {
		t.Fatalf("winner value corrupted: %+v err=%v", v, err)
	}

	// Stale remote Delete at lower OpID also loses LWW and emits 0 patches.
	docLowDel := newDocWithActor(mustTestActor(t, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"))
	if err := docLowDel.Delete(Root, "title"); err != nil {
		t.Fatal(err)
	}
	if _, err := docLowDel.Commit("low delete"); err != nil {
		t.Fatal(err)
	}
	if err := docHigh.Merge(docLowDel); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 0 {
		t.Fatalf("stale losing Delete must emit 0 patches, got %+v", seen)
	}

	// Monotonic counter ID on Increment: older-ID increment must not downgrade current.ID.
	if err := docHigh.Put(Root, "score", CounterValue(10)); err != nil {
		t.Fatal(err)
	}
	if _, err := docHigh.Commit("seed counter"); err != nil {
		t.Fatal(err)
	}
	docHigh.mu.Lock()
	highID := docHigh.objects[Root].Map["score"].ID
	staleInc := Op{
		ID:     OpID{Counter: 1, Actor: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
		Action: "increment",
		Obj:    Root,
		Prop:   "score",
		Value:  CounterValue(5),
	}
	_, err = docHigh.applyIncrementLocked(docHigh.objects[Root], staleInc)
	gotID := docHigh.objects[Root].Map["score"].ID
	docHigh.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if gotID != highID {
		t.Fatalf("increment downgraded map entry ID from %s to %s", highID, gotID)
	}
}

func TestSpliceDeleteRunsGuardPreventsOOM(t *testing.T) {
	// 1. Direct applyRemoteChangeLocked/applySpliceLocked rejects oversized DeleteRuns without OOMing.
	doc := NewDoc()
	textID, err := doc.MakeText(Root, "body")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := doc.SpliceText(textID, 0, 0, "abc"); err != nil {
		t.Fatal(err)
	}
	if _, err := doc.Commit("seed text"); err != nil {
		t.Fatal(err)
	}
	actorHex := doc.ActorID().String()
	doc.mu.Lock()
	deps := append([]ChangeHash(nil), doc.deps...)
	doc.mu.Unlock()
	hugeChange := Change{
		ActorID: actorHex,
		Seq:     2,
		Deps:    deps,
		StartOp: 100,
		Time:    time.Now().UTC(),
		Ops: []Op{{
			ID:         OpID{Counter: 100, Actor: actorHex},
			Action:     "splice",
			Obj:        textID,
			DeleteRuns: []OpIDRun{{Actor: actorHex, Start: 1, Count: maxDeleteRunExpansion + 1}},
		}},
	}
	doc.mu.Lock()
	_, err = doc.applyRemoteChangeLocked(hugeChange)
	doc.mu.Unlock()
	if err == nil {
		t.Fatal("expected applyRemoteChangeLocked with oversized DeleteRuns to fail")
	}

	// 2. Binary readOp rejects oversized DeleteRuns count before allocation.
	w := newSnapWriter()
	w.byteVal(opFlagHasRun | opFlagHasDeletes)
	w.uint(0)                          // actorIndex 0
	w.uint(1)                          // counter
	w.uint(0)                          // actionIndex 0 ("splice")
	w.uint(0)                          // objIndex 0
	w.str("")                          // run
	w.uint(1)                          // 1 delete run
	w.uint(0)                          // runActorIndex 0
	w.uint(1)                          // start
	w.uint(maxDeleteRunExpansion + 10) // malicious huge runCount
	dec := &snapReader{
		buf:     w.buf,
		actors:  []string{actorHex},
		objects: []ObjID{textID},
		strings: []string{"splice"},
	}
	if _, err := dec.readOp(); err == nil {
		t.Fatal("expected binary readOp with huge DeleteRuns Count to fail")
	}
}

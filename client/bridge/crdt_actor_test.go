//go:build !gosx_tiny_runtime || gosx_runtime_collab || gosx_runtime_full

package bridge

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/crdt"
)

// Two browsers given the same saved bytes are two writers. Each must write as
// its own actor, or each drops the other's edits as ones it already has.
func TestBridgesLoadingTheSameBytesKeepBothEdits(t *testing.T) {
	origin := NewCRDTBridge()
	if err := origin.Put(crdt.Root, "base", `"base"`); err != nil {
		t.Fatal(err)
	}
	items, err := origin.doc.MakeText(crdt.Root, "items")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := origin.doc.Commit(""); err != nil {
		t.Fatal(err)
	}
	saved, err := origin.Save()
	if err != nil {
		t.Fatal(err)
	}
	for name, load := range map[string]func(*CRDTBridge, []byte) error{
		"InitDoc": (*CRDTBridge).InitDoc,
		"LoadDoc": (*CRDTBridge).LoadDoc,
	} {
		t.Run(name, func(t *testing.T) {
			a, b := NewCRDTBridge(), NewCRDTBridge()
			for _, br := range []*CRDTBridge{a, b} {
				if err := load(br, saved); err != nil {
					t.Fatal(err)
				}
			}
			for br, value := range map[*CRDTBridge]string{a: `"from-a"`, b: `"from-b"`} {
				if err := br.InsertAt(items, 0, value); err != nil {
					t.Fatal(err)
				}
				if err := br.Commit(""); err != nil {
					t.Fatal(err)
				}
			}
			msg, ok := a.doc.GenerateSyncMessage(a.state)
			from, to := a, b
			for i := 0; ok && i < 20; i++ {
				reply, err := to.Sync(msg)
				if err != nil {
					t.Fatal(err)
				}
				msg, ok = reply, len(reply) > 0
				from, to = to, from
			}
			texts := map[string]bool{}
			for who, br := range map[string]*CRDTBridge{"a": a, "b": b} {
				text, err := br.TextToString(items)
				if err != nil || !strings.Contains(text, "from-a") || !strings.Contains(text, "from-b") {
					t.Errorf("%s reads %q, want both edits (%v)", who, text, err)
				}
				texts[text] = true
			}
			if len(texts) != 1 {
				t.Errorf("replicas differ: %v", texts)
			}
		})
	}
}

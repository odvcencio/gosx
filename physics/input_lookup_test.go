package physics

import (
	"fmt"
	"testing"
)

func TestInputLookupDuplicateIdentifiersKeepFirstBody(t *testing.T) {
	w := NewWorld(WorldConfig{})
	first := w.AddBody(BodyConfig{Mass: 1})
	second := w.AddBody(BodyConfig{Mass: 1})
	first.ID, second.ID = "duplicate", "duplicate"
	w.ApplyInputs(map[string]Input{"player": {Data: []byte(`{"type":"force","bodyID":"duplicate","force":[1,0,0]}`)}})
	if first.force.X != 1 || second.force.X != 0 {
		t.Fatalf("duplicate ID resolved incorrectly: first force %v, second force %v", first.force, second.force)
	}
}

func TestInputLookupRebuiltForEachApplyInputs(t *testing.T) {
	w := NewWorld(WorldConfig{})
	first := w.AddBody(BodyConfig{Mass: 1})
	first.ID = "target"
	command := map[string]Input{"player": {Data: []byte(`{"type":"force","bodyID":"target","force":[1,0,0]}`)}}
	w.ApplyInputs(command)
	second := w.AddBody(BodyConfig{Mass: 1})
	second.ID = "target"
	w.bodies = w.bodies[1:]
	w.ApplyInputs(command)
	if first.force.X != 1 || second.force.X != 1 {
		t.Fatalf("lookup retained stale body state: first force %v, second force %v", first.force, second.force)
	}
}

func BenchmarkApplyInputsBatch(b *testing.B) {
	w := NewWorld(WorldConfig{})
	inputs := make(map[string]Input, 64)
	for i := 0; i < 64; i++ {
		body := w.AddBody(BodyConfig{Mass: 1})
		body.ID = fmt.Sprintf("body-%d", i)
		inputs[fmt.Sprintf("player-%d", i)] = Input{Data: []byte(fmt.Sprintf(`{"type":"force","bodyID":"body-%d","force":[1,0,0]}`, i))}
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w.ApplyInputs(inputs)
	}
}

func TestIndexedInputLookupKeepsFirstIdentifierAndFirstIndex(t *testing.T) {
	w := NewWorld(WorldConfig{})
	for i := 0; i < 64; i++ {
		b := w.AddBody(BodyConfig{Mass: 1})
		b.ID = fmt.Sprint(i)
	}
	w.bodies[3].ID = w.bodies[41].ID
	lookup := inputBodyLookup{}
	for n := 0; n < 32; n++ {
		if got := w.bodyForInput(inputCommand{ID: "63"}, &lookup); got != w.bodies[63] {
			t.Fatal("last body not found")
		}
		if n == 0 && (lookup.byID != nil || lookup.byIndex != nil) {
			t.Fatal("allocated an index for the first lookup")
		}
	}
	if lookup.byID == nil || lookup.byIndex != nil {
		t.Fatal("expected only the ID index")
	}
	for _, i := range []int{1, 40} {
		got := w.bodyForInput(inputCommand{ID: "41", BodyIndex: w.bodies[i].index}, &lookup)
		if got != w.bodies[min(3, i)] {
			t.Fatalf("wrong tie break for %d", i)
		}
	}
}

func BenchmarkInputBodyLookup(b *testing.B) {
	w := NewWorld(WorldConfig{})
	for i := 0; i < 2048; i++ {
		body := w.AddBody(BodyConfig{Mass: 1})
		body.ID = fmt.Sprintf("id-%04d", i)
	}
	commands := make([]inputCommand, 256)
	for i := range commands {
		commands[i].BodyID = w.bodies[(i*827+1024)%len(w.bodies)].ID
	}
	for _, count := range []int{1, 8, 64, 256} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				var lookup inputBodyLookup
				for _, c := range commands[:count] {
					if w.bodyForInput(c, &lookup) == nil {
						b.Fatal("missing body")
					}
				}
			}
		})
	}
}

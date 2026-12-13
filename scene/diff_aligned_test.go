package scene

import (
	"reflect"
	"testing"
)

func alignedScenes(n int) (SceneIR, SceneIR) {
	prev := SceneIR{Schema: SceneIRSchema, Objects: make([]ObjectIR, n)}
	next := SceneIR{Schema: SceneIRSchema, Objects: make([]ObjectIR, n)}
	for i := range n {
		prev.Objects[i] = benchObjectIR(i)
		next.Objects[i] = benchObjectIR(i)
	}
	return prev, next
}

func TestDiffAlignedUnchanged(t *testing.T) {
	prev, next := alignedScenes(5)
	if got := DiffScene(prev, next, DiffOptions{PatchTransforms: true}).Commands; len(got) != 0 {
		t.Fatalf("commands = %v, want none", got)
	}
	if got := DiffCommands(prev, next); len(got) != 0 {
		t.Fatalf("legacy commands = %v, want none", got)
	}
}

func TestDiffAlignedMovedUsesPatch(t *testing.T) {
	prev, next := alignedScenes(5)
	next.Objects[2].X += 3
	next.Objects[2].RotationZ += 0.5
	got := DiffScene(prev, next, DiffOptions{PatchTransforms: true}).Commands
	if len(got) != 1 || got[0].Kind != CommandSetTransform || got[0].ObjectID != prev.Objects[2].ID {
		t.Fatalf("commands = %+v, want one transform patch for %s", got, prev.Objects[2].ID)
	}
	// Without patch option the legacy pair is preserved.
	legacy := DiffCommands(prev, next)
	if !reflect.DeepEqual(legacy, referenceDiffCommands(prev, next)) {
		t.Fatalf("legacy = %+v, reference = %+v", legacy, referenceDiffCommands(prev, next))
	}
}

func TestDiffAlignedMaterialEditFallsBackToPair(t *testing.T) {
	prev, next := alignedScenes(4)
	next.Objects[1].Color = "#ff0000ff"
	next.Objects[1].X += 1 // transform patch must not hide material change
	got := DiffScene(prev, next, DiffOptions{PatchTransforms: true}).Commands
	if len(got) != 2 {
		t.Fatalf("commands = %+v, want remove+create pair", got)
	}
	if !reflect.DeepEqual(got, DiffCommands(prev, next)) {
		t.Fatalf("patched diff = %+v, want same as legacy %+v", got, DiffCommands(prev, next))
	}
}

func TestDiffNonAlignedFallbackMatchesReference(t *testing.T) {
	cases := map[string]func(prev, next *SceneIR){
		"duplicate previous": func(prev, next *SceneIR) {
			prev.Objects[1].ID = prev.Objects[0].ID
			next.Objects[1].ID = next.Objects[0].ID
			next.Objects[1].X += 9
		},
		"duplicate next only": func(prev, next *SceneIR) {
			next.Objects[1].ID = next.Objects[0].ID
		},
		"reordered": func(prev, next *SceneIR) {
			prev.Objects[0], prev.Objects[1] = prev.Objects[1], prev.Objects[0]
			next.Objects[1].X += 2
		},
		"empty ID previous": func(prev, next *SceneIR) {
			prev.Objects[1].ID = ""
			next.Objects[1].X += 2
		},
		"empty ID next": func(prev, next *SceneIR) {
			next.Objects[1].ID = ""
		},
		"different lengths": func(prev, next *SceneIR) {
			next.Objects = next.Objects[:3]
		},
		"descending": func(prev, next *SceneIR) {
			for i, j := 0, len(prev.Objects)-1; i < j; i, j = i+1, j-1 {
				prev.Objects[i], prev.Objects[j] = prev.Objects[j], prev.Objects[i]
				next.Objects[i], next.Objects[j] = next.Objects[j], next.Objects[i]
			}
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			prev, next := alignedScenes(4)
			mutate(&prev, &next)
			got := DiffCommands(prev, next)
			want := referenceDiffCommands(prev, next)
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("got %+v\nwant reference %+v", got, want)
			}
		})
	}
}

func TestDiffAlignedNoMapAllocation(t *testing.T) {
	prev, next := alignedScenes(64)
	// Warm up lazy state.
	_ = DiffScene(prev, next, DiffOptions{PatchTransforms: true}).Commands
	allocs := testing.AllocsPerRun(20, func() {
		_ = DiffScene(prev, next, DiffOptions{PatchTransforms: true}).Commands
	})
	// Record comparison itself may allocate, so compare against the
	// non-aligned (map) path on identical data: aligned must allocate less.
	prev2, next2 := alignedScenes(64)
	next2.Objects[0], next2.Objects[1] = next2.Objects[1], next2.Objects[0]
	fallbackAllocs := testing.AllocsPerRun(20, func() {
		_ = DiffScene(prev2, next2, DiffOptions{PatchTransforms: true}).Commands
	})
	if !(allocs < fallbackAllocs) {
		t.Fatalf("aligned allocs/run = %v, fallback = %v, want aligned < fallback (matchingPrevious map regression?)", allocs, fallbackAllocs)
	}
}

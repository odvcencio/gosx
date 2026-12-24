package scene_test

import (
	"reflect"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/vesseldeck"
	"m31labs.dev/gosx/vessel"
)

func TestLegacyVesselDeckConversion(t *testing.T) {
	// Callers may hold the generic function under the type it had before.
	var convert func(vessel.Layout) []scene.VesselDeck = scene.VesselDecksFromLayout
	if got := convert(vessel.Layout{}); got == nil || len(got) != 0 {
		t.Fatalf("empty layout = %#v, want a non-nil empty slice", got)
	}
	layout := vessel.StandardLayout(vessel.Liner())
	if !reflect.DeepEqual(scene.VesselDecksFromLayout(layout), vesseldeck.FromLayout(layout)) {
		t.Fatal("legacy conversion differs from vesseldeck.FromLayout")
	}
}

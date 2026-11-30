package docs

import (
	"math"
	"reflect"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

func TestMuseumReferenceRetainsTourAndAddsCuts(t *testing.T) {
	plan := museumTemporalTimeline()
	if err := plan.Validate(); err != nil {
		t.Fatal(err)
	}
	base := galleryTimeline()
	if plan.Duration() != 18*time.Second || !reflect.DeepEqual(plan.Tweens[:len(base.Tweens)], base.Tweens) {
		t.Fatal("stress timeline changed the original museum tour")
	}
	for _, cut := range []float64{12, 14, 16} {
		before, err := plan.Sample(cut - 1.0/60)
		if err != nil {
			t.Fatal(err)
		}
		after, err := plan.Sample(cut)
		if err != nil {
			t.Fatal(err)
		}
		first := before[0].Data.(map[string]float64)
		second := after[0].Data.(map[string]float64)
		if math.Hypot(first["x"]-second["x"], first["z"]-second["z"]) <= 2 {
			t.Fatalf("shot at %v s must trigger a TAA camera cut", cut)
		}
	}
}

func TestMuseumReferenceSamplesAtFullResolutionWithoutTAA(t *testing.T) {
	props := benchDaylightScene()
	setMuseumReferenceResolution(&props, 4)
	if props.Width != 7680 || props.Height != 4320 || props.Width*props.Height != props.MaxPixels || props.PostFX.MaxPixels != props.MaxPixels {
		t.Fatalf("unexpected reference target %dx%d with limits %d and %d", props.Width, props.Height, props.MaxPixels, props.PostFX.MaxPixels)
	}
	if len(props.PostFX.Effects) != 2 {
		t.Fatal("reference must keep bloom and tone mapping")
	}
	if _, ok := props.PostFX.Effects[0].(scene.Bloom); !ok {
		t.Fatal("reference lost bloom")
	}
	if _, ok := props.PostFX.Effects[1].(scene.Tonemap); !ok {
		t.Fatal("reference lost tone mapping")
	}
}

func TestMuseumWirePanContinuesHeldShot(t *testing.T) {
	plan := museumTemporalTimeline()
	addMuseumWirePan(plan)
	if plan.Duration() != 21*time.Second {
		t.Fatal(plan.Duration())
	}
	sample := func(seconds float64) map[string]float64 {
		t.Helper()
		commands, err := plan.Sample(seconds)
		if err != nil {
			t.Fatal(err)
		}
		return commands[0].Data.(map[string]float64)
	}
	start, finish := sample(18), sample(21)
	if !reflect.DeepEqual(start, sample(18-1.0/60)) || start["rotationX"] != finish["rotationX"] ||
		start["rotationY"] != finish["rotationY"] || start["y"] != finish["y"] {
		t.Fatal("wire pan must continue the held camera pose with a fixed orientation")
	}
	dx, dz := finish["x"]-start["x"], finish["z"]-start["z"]
	if math.Abs(-math.Sin(start["rotationY"])*dx+math.Cos(start["rotationY"])*dz) > 1e-9 || math.Abs(math.Hypot(dx, dz)-.26) > 1e-9 {
		t.Fatalf("expected .26 m of lateral camera travel, got %v %v", dx, dz)
	}
}

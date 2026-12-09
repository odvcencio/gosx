package vesseldeck_test

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/vesseldeck"
	"m31labs.dev/gosx/vessel"
)

func TestLegacyVesselDeckConversion(t *testing.T) {
	var convert func(vessel.Layout) []scene.VesselDeck = scene.VesselDecksFromLayout
	if got := convert(vessel.Layout{}); got == nil || len(got) != 0 {
		t.Fatalf("empty layout = %#v, want a non-nil empty slice", got)
	}
	layout := vessel.StandardLayout(vessel.Liner())
	if !reflect.DeepEqual(scene.VesselDecksFromLayout(layout), vesseldeck.FromLayout(layout)) {
		t.Fatal("legacy conversion differs from vesseldeck.FromLayout")
	}
}

func TestFromLayoutWire(t *testing.T) {
	layout := vessel.StandardLayout(vessel.Liner())
	decks := vesseldeck.FromLayout(layout)
	if len(decks) != 14 || len(decks[0].Polygons) != 1 || len(decks[0].Ramps) != 2 || len(decks[13].Ramps) != 0 {
		t.Fatalf("decks %d, deck 0 polygons %d ramps %d", len(decks), len(decks[0].Polygons), len(decks[0].Ramps))
	}
	if len(decks[5].Holes) < 3 {
		t.Errorf("deck 5 should have an atrium and two stair holes, has %d", len(decks[5].Holes))
	}
	v := scene.Vessel{NodeID: "liner", ExternalPose: true, Decks: decks}
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var back scene.Vessel
	if err := json.Unmarshal(b, &back); err != nil || !reflect.DeepEqual(back.Decks, decks) {
		t.Fatalf("decks did not survive JSON: %v", err)
	}
	plain, _ := json.Marshal(scene.Vessel{NodeID: "ship"})
	if strings.Contains(string(plain), "decks") {
		t.Error("decks must stay opt-in")
	}
	t.Logf("liner decks JSON: %d bytes for %d decks", len(b), len(decks))
}

// TestDeckConformanceFixture writes (with UPDATE_VESSEL_DECK_FIXTURE=1) and
// checks the fixture that client/js/scene3d-vessel-decks.test.ts replays in
// JavaScript: the same decks, the same rolled poses, and Go's answers.
func TestDeckConformanceFixture(t *testing.T) {
	layout := vessel.StandardLayout(vessel.Liner())
	type probe struct {
		Pose    [6]float64 `json:"pose"`
		Local   [3]float64 `json:"local"`
		Deck    int        `json:"deck"`  // Go DeckAt on the local point, feet at Local[1]
		World   [3]float64 `json:"world"` // Go ToWorld(local)
		Floor   float64    `json:"floor"` // Go FloorAt height, ship-local
		FloorOK bool       `json:"floorOk"`
	}
	var probes []probe
	poses := []vessel.Pose{{}, {X: 500, Y: 1, Z: -300, Heading: 1.1, Pitch: 0.04, Roll: 0.21}, {X: -80, Y: -0.5, Z: 40, Heading: -2.4, Pitch: -0.05, Roll: -0.15}}
	spots := [][2]float64{{-10, 60}, {12, -50}, {-14, 0}, {0, 0}, {0.1, -86}, {30, 30}}
	for _, pose := range poses {
		for di := range layout.Decks {
			for _, s := range spots {
				for _, dy := range []float64{0, 1.2} {
					local := vessel.Vec3{X: s[0], Y: layout.Decks[di].Y + dy, Z: s[1]}
					w := pose.ToWorld(local)
					h, _, ok := layout.FloorAt(local.X, local.Y, local.Z)
					probes = append(probes, probe{
						Pose: [6]float64{pose.X, pose.Y, pose.Z, pose.Heading, pose.Pitch, pose.Roll}, Local: [3]float64{local.X, local.Y, local.Z},
						Deck: layout.DeckAt(local.X, local.Y, local.Z), World: [3]float64{w.X, w.Y, w.Z}, Floor: h, FloorOK: ok,
					})
				}
			}
		}
	}
	fixture := struct {
		Decks  []scene.VesselDeck `json:"decks"`
		Probes []probe            `json:"probes"`
	}{vesseldeck.FromLayout(layout), probes}
	got, err := json.Marshal(fixture)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "client", "js", "testdata", "vessel-decks-liner.json")
	if os.Getenv("UPDATE_VESSEL_DECK_FIXTURE") != "" {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("deck fixture is stale; rerun with UPDATE_VESSEL_DECK_FIXTURE=1")
	}
}

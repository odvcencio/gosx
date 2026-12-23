package scene

import (
	"encoding/json"
	"testing"
)

func TestGTAOLowersWithDefaultsAndClamps(t *testing.T) {
	cases := []struct {
		name string
		in   GTAO
		want GTAOIR
	}{
		{"zero value takes the defaults", GTAO{}, GTAOIR{Radius: 0.5, Intensity: 1, Quality: "low"}},
		{"high quality is kept", GTAO{Quality: "high"}, GTAOIR{Radius: 0.5, Intensity: 1, Quality: "high"}},
		{"an unknown quality becomes low", GTAO{Quality: "ultra"}, GTAOIR{Radius: 0.5, Intensity: 1, Quality: "low"}},
		{"radius clamps to 0.05..8", GTAO{Radius: 100}, GTAOIR{Radius: 8, Intensity: 1, Quality: "low"}},
		{"a tiny radius clamps up", GTAO{Radius: 0.001}, GTAOIR{Radius: 0.05, Intensity: 1, Quality: "low"}},
		{"intensity clamps to 0..1", GTAO{Intensity: 4}, GTAOIR{Radius: 0.5, Intensity: 1, Quality: "low"}},
		{"intensity below zero takes the default", GTAO{Intensity: -1}, GTAOIR{Radius: 0.5, Intensity: 1, Quality: "low"}},
	}
	for _, c := range cases {
		if got := c.in.lower(); got != c.want {
			t.Errorf("%s: lower() = %+v, want %+v", c.name, got, c.want)
		}
	}
}

func TestGTAOWireShape(t *testing.T) {
	data, err := json.Marshal(GTAO{Radius: 0.75, Intensity: 0.5, Quality: "high"}.lower())
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"intensity":0.5,"kind":"gtao","quality":"high","radius":0.75}`
	if string(data) != want {
		t.Fatalf("wire shape = %s, want %s", data, want)
	}
}

// A chain with no GTAO must lower to the bytes it lowered to before GTAO
// existed. The literal below was taken from origin/main before this change.
func TestChainWithoutGTAOLowersUnchanged(t *testing.T) {
	effects := []PostEffect{Tonemap{Exposure: 1.2}, SSAO{Radius: 0.4}, FXAA{}, SMAA{}}
	data, err := json.Marshal(PostFX{Effects: effects}.sceneIR())
	if err != nil {
		t.Fatal(err)
	}
	if got := string(data); got != chainWithoutGTAOWire {
		t.Fatalf("the lowered chain changed:\n got %s\nwant %s", got, chainWithoutGTAOWire)
	}
}

const chainWithoutGTAOWire = `[{"kind":"toneMapping","exposure":1.2000000476837158,"mode":"aces"},{"kind":"ssao","radius":0.4000000059604645,"intensity":0.55},{"kind":"fxaa"},{"cornerRounding":0.25,"kind":"smaa","maxSearchSteps":16,"threshold":0.1}]`

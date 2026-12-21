package audio

import (
	"math"
	"reflect"
	"testing"

	"m31labs.dev/gosx/game"
)

func mustAddRoom(t *testing.T, graph *AcousticGraph, room AcousticRoom) {
	t.Helper()
	if err := graph.AddRoom(room); err != nil {
		t.Fatal(err)
	}
}

func mustAddPortal(t *testing.T, graph *AcousticGraph, portal AcousticPortal) {
	t.Helper()
	if err := graph.AddPortal(portal); err != nil {
		t.Fatal(err)
	}
}

func TestAcousticPortalTransmissionCombinesApertureWallAndDiffraction(t *testing.T) {
	portal := AcousticPortal{Aperture: 0.25, WallTransmission: 0.2}
	want := (0.25 + 0.75*0.2) * math.Pow(10, -4.5/20)
	if got := portal.Transmission(); math.Abs(got-want) > 1e-12 {
		t.Fatalf("portal transmission = %v, want %v", got, want)
	}
	closed := AcousticPortal{Aperture: 0, WallTransmission: 0.5}
	if got := closed.Transmission(); got <= 0 || got >= 0.5 {
		t.Fatalf("closed-wall diffraction transmission = %v, want between 0 and 0.5", got)
	}
}

func TestAcousticGraphChoosesLeastLossPathDeterministically(t *testing.T) {
	graph := NewAcousticGraph()
	for _, id := range []string{"A", "B", "C", "D"} {
		mustAddRoom(t, graph, AcousticRoom{ID: id})
	}
	// Insert C's route first; the equally transmitting B route still wins by
	// lexical room-ID tie-breaking. A direct route is shorter in hops but worse
	// acoustically and must not be selected.
	mustAddPortal(t, graph, AcousticPortal{ID: "c1", RoomA: "A", RoomB: "C", Aperture: 1})
	mustAddPortal(t, graph, AcousticPortal{ID: "c2", RoomA: "C", RoomB: "D", Aperture: 1})
	mustAddPortal(t, graph, AcousticPortal{ID: "b1", RoomA: "A", RoomB: "B", Aperture: 1})
	mustAddPortal(t, graph, AcousticPortal{ID: "b2", RoomA: "B", RoomB: "D", Aperture: 1})
	mustAddPortal(t, graph, AcousticPortal{ID: "direct", RoomA: "A", RoomB: "D", Aperture: 0.1})
	path, transmission, ok := graph.Path("A", "D")
	if !ok || !reflect.DeepEqual(path, []string{"A", "B", "D"}) {
		t.Fatalf("route = %v, %v, %v; want A-B-D", path, transmission, ok)
	}
	if math.Abs(transmission-1) > 1e-12 {
		t.Fatalf("open route transmission = %v, want 1", transmission)
	}
	if _, _, ok := graph.Path("A", "missing"); ok {
		t.Fatal("unknown destination unexpectedly reachable")
	}
}

func TestAcousticGraphBlendsRoomReverbSendsByShortestPathTransmission(t *testing.T) {
	origin := game.Vec3{X: 0}
	remote := game.Vec3{X: 10}
	localZone := NewSphereReverbZone("local", origin, 0, 0, ReverbZoneParams{Duration: 1, Decay: 1, Wet: 0.2, Dry: 1})
	remoteZone := NewSphereReverbZone("remote", remote, 0, 0, ReverbZoneParams{Duration: 3, Decay: 3, Wet: 0.8, Dry: 1})
	graph := NewAcousticGraph()
	mustAddRoom(t, graph, AcousticRoom{ID: "origin", Position: origin, Zone: localZone})
	mustAddRoom(t, graph, AcousticRoom{ID: "remote", Position: remote, Zones: []*ReverbZone{remoteZone}})
	mustAddRoom(t, graph, AcousticRoom{ID: "isolated", Position: game.Vec3{X: 30}})
	mustAddPortal(t, graph, AcousticPortal{
		ID: "door", RoomA: "origin", RoomB: "remote", Aperture: 1,
		WallTransmission: 0, DiffractionLossDB: 6,
	})
	blend := graph.BlendReverbSends("origin", ReverbZoneParams{Duration: 2, Decay: 2, Wet: 0.1, Dry: 1})
	if blend.ActiveZones != 2 || blend.TotalWeight != 1 || blend.DominantID != "local" {
		t.Fatalf("unexpected blend summary: %+v", blend)
	}
	if math.Abs(blend.Wet-0.4) > 1e-3 || math.Abs(blend.Duration-1.667) > 1e-3 {
		t.Fatalf("transmission-weighted reverb blend = %+v, want wet=.4 duration~=1.667", blend)
	}
	fallback := graph.BlendReverbSends("isolated", ReverbZoneParams{Duration: 2, Decay: 2, Wet: 0.1, Dry: 1})
	if fallback.ActiveZones != 0 || math.Abs(fallback.Wet-0.1) > 1e-12 {
		t.Fatalf("isolated-room blend should use base parameters: %+v", fallback)
	}
}

func TestAcousticGraphValidatesRoomsAndPortals(t *testing.T) {
	graph := NewAcousticGraph()
	if err := graph.AddRoom(AcousticRoom{}); err == nil {
		t.Fatal("expected empty room ID to be rejected")
	}
	mustAddRoom(t, graph, AcousticRoom{ID: "room"})
	if err := graph.AddPortal(AcousticPortal{ID: "bad", RoomA: "room", RoomB: "missing", Aperture: 1}); err == nil {
		t.Fatal("expected portal with unknown endpoint to be rejected")
	}
	if err := graph.AddPortal(AcousticPortal{ID: "bad", RoomA: "room", RoomB: "room", Aperture: 1}); err == nil {
		t.Fatal("expected self-loop portal to be rejected")
	}
}

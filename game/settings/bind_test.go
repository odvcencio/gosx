package settings

import (
	"testing"

	"m31labs.dev/gosx/game/actions"
)

type fakeVolumeTarget struct {
	vols map[string]float64
}

func (f *fakeVolumeTarget) SetVolume(bus string, volume float64) bool {
	if f.vols == nil {
		f.vols = map[string]float64{}
	}
	f.vols[bus] = volume
	return true
}

func TestBindAudioAndBindActions(t *testing.T) {
	store := newStore()
	m := NewManager(Config{Store: store})
	volTarget := &fakeVolumeTarget{}
	m.BindAudio(volTarget)

	actMap := actions.NewMap()
	actMap.Define(actions.Context{
		Name: "gameplay",
		Actions: []actions.ActionDef{{
			Name:     "jump",
			Bindings: []actions.Binding{{Source: actions.Key("Space")}},
		}},
	})
	m.BindActions(actMap)

	// Rebind via a second map, then Apply/Update through Manager and ensure both targets update.
	edited := actions.NewMap()
	edited.Define(actions.Context{
		Name: "gameplay",
		Actions: []actions.ActionDef{{
			Name:     "jump",
			Bindings: []actions.Binding{{Source: actions.Key("KeyK")}},
		}},
	})
	if _, err := edited.Rebind("gameplay", "jump", 0, actions.Key("KeyJ"), actions.ConflictReject); err != nil {
		t.Fatal(err)
	}

	if _, err := m.Update(func(s *Settings) {
		s.Volume.Music = 0.4
		s.Volume.SFX = 0.65
		s.Bindings = edited.Export()
	}); err != nil {
		t.Fatal(err)
	}
	if volTarget.vols[BusMusic] != 0.4 || volTarget.vols[BusSFX] != 0.65 {
		t.Fatalf("BindAudio volumes after Update = %+v", volTarget.vols)
	}
	if got := actMap.Bindings("gameplay", "jump"); len(got) != 1 || got[0].Source != actions.Key("KeyJ") {
		t.Fatalf("BindActions after Update = %+v", got)
	}

	// Verify Apply() on a freshly loaded Manager pushes persisted values cleanly.
	m2 := NewManager(Config{Store: store})
	if ok, err := m2.Load(); !ok || err != nil {
		t.Fatalf("m2.Load() = (%v, %v)", ok, err)
	}
	vol2 := &fakeVolumeTarget{}
	act2 := actions.NewMap()
	act2.Define(actions.Context{
		Name: "gameplay",
		Actions: []actions.ActionDef{{
			Name:     "jump",
			Bindings: []actions.Binding{{Source: actions.Key("Space")}},
		}},
	})
	m2.BindAudio(vol2)
	m2.BindActions(act2)
	m2.Apply()
	if vol2.vols[BusMusic] != 0.4 || vol2.vols[BusSFX] != 0.65 {
		t.Fatalf("BindAudio volumes after Apply = %+v", vol2.vols)
	}
	if got := act2.Bindings("gameplay", "jump"); len(got) != 1 || got[0].Source != actions.Key("KeyJ") {
		t.Fatalf("BindActions after Apply = %+v", got)
	}
	if _, err := m2.Update(func(s *Settings) {
		s.Volume.Master = 0.25
	}); err != nil {
		t.Fatal(err)
	}
	if vol2.vols[BusMaster] != 0.25 {
		t.Fatalf("BindAudio master after Update = %v, want 0.25", vol2.vols[BusMaster])
	}
}

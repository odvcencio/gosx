package settings

import (
	"errors"
	"reflect"
	"testing"

	"m31labs.dev/gosx/game/actions"
	"m31labs.dev/gosx/game/storage"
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

type errSettingsBackend struct{ err error }

func (b errSettingsBackend) Get(string) (string, bool)         { return "", false }
func (b errSettingsBackend) Set(string, string) error          { return nil }
func (b errSettingsBackend) Delete(string) error               { return nil }
func (b errSettingsBackend) Read(string) (string, bool, error) { return "", false, b.err }

func settingsWithBindings() *Manager {
	m := NewManager(Config{NoAutoSave: true})
	_, err := m.Update(func(s *Settings) {
		s.Bindings = actions.SavedBindings{
			Version: actions.BindingsVersion,
			Contexts: map[string]map[string][]actions.SavedBinding{
				"gameplay": {"jump": {{Source: "key:KeyJ"}}},
			},
		}
	})
	if err != nil {
		panic(err)
	}
	return m
}

func TestGetBindingsDeepCopyAndUpdateNotifies(t *testing.T) {
	m := settingsWithBindings()
	got := m.Get()
	got.Bindings.Contexts["gameplay"]["jump"][0].Source = "key:Injected"
	got.Bindings.Contexts["gameplay"]["jump"] = append(got.Bindings.Contexts["gameplay"]["jump"], actions.SavedBinding{Source: "key:Extra"})
	if src := m.Get().Bindings.Contexts["gameplay"]["jump"][0].Source; src != "key:KeyJ" {
		t.Fatalf("Get mutation leaked into manager: %q", src)
	}
	if n := len(m.Get().Bindings.Contexts["gameplay"]["jump"]); n != 1 {
		t.Fatalf("Get append leaked into manager: %d bindings", n)
	}

	// The same in-place edit through Update must be seen by diff, saved, and
	// notified exactly once.
	fires := 0
	m.OnChange(FieldBindings, func(_ Settings, _ Field) { fires++ })
	changed, err := m.Update(func(s *Settings) {
		s.Bindings.Contexts["gameplay"]["jump"][0].Source = "key:KeyK"
	})
	if err != nil {
		t.Fatal(err)
	}
	if changed&FieldBindings == 0 {
		t.Fatalf("Update returned changed=%v, want FieldBindings", changed)
	}
	if fires != 1 {
		t.Fatalf("bindings hook fired %d times, want 1", fires)
	}
	if src := m.Get().Bindings.Contexts["gameplay"]["jump"][0].Source; src != "key:KeyK" {
		t.Fatalf("manager bindings = %q, want key:KeyK", src)
	}

	// Caller-owned bindings handed to the manager are copied on acceptance.
	caller := actions.SavedBindings{
		Version: actions.BindingsVersion,
		Contexts: map[string]map[string][]actions.SavedBinding{
			"gameplay": {"jump": {{Source: "key:KeyL"}}},
		},
	}
	if _, err := m.SetBindings(caller); err != nil {
		t.Fatal(err)
	}
	caller.Contexts["gameplay"]["jump"][0].Source = "key:Injected"
	if src := m.Get().Bindings.Contexts["gameplay"]["jump"][0].Source; src != "key:KeyL" {
		t.Fatalf("caller mutation leaked into manager: %q", src)
	}
}

func TestBindActionsResetRestoresDefaults(t *testing.T) {
	actMap := actions.NewMap()
	actMap.Define(actions.Context{Name: "gameplay", Actions: []actions.ActionDef{
		{Name: "jump", Bindings: []actions.Binding{{Source: actions.Key("Space")}}},
		{Name: "dash", Bindings: []actions.Binding{{Source: actions.Key("ShiftLeft")}}},
	}})
	m := NewManager(Config{NoAutoSave: true})
	m.BindActions(actMap)

	both := actions.SavedBindings{
		Version: actions.BindingsVersion,
		Contexts: map[string]map[string][]actions.SavedBinding{
			"gameplay": {
				"jump": {{Source: "key:KeyJ", Scale: 1}},
				"dash": {{Source: "key:KeyK", Scale: 1}},
			},
		},
	}
	if _, err := m.SetBindings(both); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(actMap.Export(), m.Get().Bindings) {
		t.Fatalf("after two overrides: map %v, settings %v", actMap.Export(), m.Get().Bindings)
	}

	one := actions.SavedBindings{
		Version: actions.BindingsVersion,
		Contexts: map[string]map[string][]actions.SavedBinding{
			"gameplay": {"jump": {{Source: "key:KeyJ", Scale: 1}}},
		},
	}
	if _, err := m.SetBindings(one); err != nil {
		t.Fatal(err)
	}
	if got := actMap.Bindings("gameplay", "dash"); len(got) != 1 || got[0].Source != actions.Key("ShiftLeft") {
		t.Fatalf("removed override not restored to default: %+v", got)
	}
	if !reflect.DeepEqual(actMap.Export(), m.Get().Bindings) {
		t.Fatalf("after removing one: map %v, settings %v", actMap.Export(), m.Get().Bindings)
	}

	if _, err := m.Reset(); err != nil {
		t.Fatal(err)
	}
	if got := actMap.Bindings("gameplay", "jump"); len(got) != 1 || got[0].Source != actions.Key("Space") {
		t.Fatalf("after Reset jump = %+v, want default Space", got)
	}
	if exp := actMap.Export(); len(exp.Contexts) != 0 {
		t.Fatalf("after Reset map export = %v, want no overrides", exp)
	}
}

func TestSettingsLoadPropagatesReadError(t *testing.T) {
	sentinel := errors.New("backend denied read")
	store := storage.New("test", errSettingsBackend{err: sentinel})
	m := NewManager(Config{Store: store})
	before := m.Get()
	found, err := m.Load()
	if !errors.Is(err, sentinel) {
		t.Fatalf("Load err = %v, want sentinel", err)
	}
	if found {
		t.Fatal("Load reported found on read error")
	}
	if after := m.Get(); !reflect.DeepEqual(before.Bindings, after.Bindings) || before.Volume != after.Volume {
		t.Fatal("settings changed on read error")
	}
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

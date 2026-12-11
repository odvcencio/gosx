package settings

import "m31labs.dev/gosx/game/actions"

// VolumeTarget receives bus volume updates (satisfied by *game/audio.Mixer).
type VolumeTarget interface {
	SetVolume(bus string, volume float64) bool
}

// BindAudio registers a hook pushing settings volume changes (all standard buses
// scaled/driven via FieldVolume) to target whenever Apply or Update runs.
func (m *Manager) BindAudio(target VolumeTarget) {
	if m == nil || target == nil {
		return
	}
	m.OnChange(FieldVolume, func(s Settings, _ Field) {
		for _, bus := range Buses {
			target.SetVolume(bus, s.Volume.Get(bus))
		}
	})
}

// BindActions registers a hook importing saved action bindings from settings into
// target whenever Apply or Update touches FieldBindings.
func (m *Manager) BindActions(target *actions.Map) {
	if m == nil || target == nil {
		return
	}
	m.OnChange(FieldBindings, func(s Settings, _ Field) {
		if s.Bindings.Version > actions.BindingsVersion {
			return
		}
		target.ResetAll()
		if len(s.Bindings.Contexts) == 0 {
			return
		}
		_, _ = target.Import(s.Bindings)
	})
}

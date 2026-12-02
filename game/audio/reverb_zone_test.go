//go:build !js || !wasm

package audio

import (
	"math"
	"testing"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
)

func TestReverbZoneSphereAndBoxWeights(t *testing.T) {
	sphere := NewSphereReverbZone("cave", game.Vec3{X: 10, Y: 0, Z: 0}, 5, 15, ReverbZoneParams{Preset: ReverbPresetCave})
	if w := sphere.WeightAt(game.Vec3{X: 10, Y: 0, Z: 0}); w != 1 {
		t.Fatalf("sphere center weight = %v, want 1", w)
	}
	if w := sphere.WeightAt(game.Vec3{X: 15, Y: 0, Z: 0}); w != 1 {
		t.Fatalf("sphere inner boundary weight = %v, want 1", w)
	}
	if w := sphere.WeightAt(game.Vec3{X: 20, Y: 0, Z: 0}); math.Abs(w-0.5) > 1e-6 {
		t.Fatalf("sphere midpoint weight = %v, want 0.5", w)
	}
	if w := sphere.WeightAt(game.Vec3{X: 25, Y: 0, Z: 0}); w != 0 {
		t.Fatalf("sphere outer boundary weight = %v, want 0", w)
	}
	if w := sphere.WeightAt(game.Vec3{X: 40, Y: 0, Z: 0}); w != 0 {
		t.Fatalf("sphere outside weight = %v, want 0", w)
	}

	box := NewBoxReverbZone("hall", game.Vec3{X: -4, Y: 0, Z: -4}, game.Vec3{X: 4, Y: 6, Z: 4}, 4, ReverbZoneParams{Preset: ReverbPresetHall})
	if w := box.WeightAt(game.Vec3{X: 0, Y: 3, Z: 0}); w != 1 {
		t.Fatalf("box interior weight = %v, want 1", w)
	}
	if w := box.WeightAt(game.Vec3{X: 6, Y: 3, Z: 0}); math.Abs(w-0.5) > 1e-6 {
		t.Fatalf("box midpoint falloff weight = %v, want 0.5", w)
	}
	if w := box.WeightAt(game.Vec3{X: 8, Y: 3, Z: 0}); w != 0 {
		t.Fatalf("box outer boundary weight = %v, want 0", w)
	}

	halfBox := &ReverbZone{
		ID:            "room",
		Shape:         ReverbZoneBox,
		Center:        game.Vec3{X: 20, Y: 0, Z: 0},
		HalfExtents:   game.Vec3{X: 2, Y: 2, Z: 2},
		BlendDistance: 2,
	}
	if w := halfBox.WeightAt(game.Vec3{X: 21, Y: 0, Z: 0}); w != 1 {
		t.Fatalf("half-extents box interior weight = %v, want 1", w)
	}
	if w := halfBox.WeightAt(game.Vec3{X: 23, Y: 0, Z: 0}); math.Abs(w-0.5) > 1e-6 {
		t.Fatalf("half-extents box midpoint weight = %v, want 0.5", w)
	}

	sphere.Disabled = true
	if w := sphere.WeightAt(game.Vec3{X: 10, Y: 0, Z: 0}); w != 0 {
		t.Fatalf("disabled zone weight = %v, want 0", w)
	}
}

func TestBlendReverbZonesOverlappingAndPriority(t *testing.T) {
	base := ReverbZoneParams{Duration: 1.0, Decay: 4.0, Wet: 0.0, Dry: 1.0}
	room := NewSphereReverbZone("room", game.Vec3{X: 0}, 2, 6, ReverbZoneParams{
		Preset: ReverbPresetRoom,
	})
	cave := NewSphereReverbZone("cave", game.Vec3{X: 6}, 2, 6, ReverbZoneParams{
		Preset: ReverbPresetCave,
	})

	// 1. Inside room only.
	inRoom := BlendReverbZones(game.Vec3{X: 0}, []*ReverbZone{room, cave}, base)
	wantRoom := ReverbPresetParams(ReverbPresetRoom)
	if math.Abs(inRoom.Wet-wantRoom.Wet) > 1e-6 || math.Abs(inRoom.Duration-wantRoom.Duration) > 1e-6 {
		t.Fatalf("inside room blend = %+v, want %+v", inRoom, wantRoom)
	}

	// 2. Halfway in room's outer blend (x = 4: room w=0.5, cave w=0.5 -> 50/50 crossfade).
	mid := BlendReverbZones(game.Vec3{X: 3}, []*ReverbZone{room, cave}, base)
	wantCave := ReverbPresetParams(ReverbPresetCave)
	if mid.ActiveZones != 2 {
		t.Fatalf("expected 2 overlapping active zones, got %d", mid.ActiveZones)
	}
	wantWet := 0.5 * (wantRoom.Wet + wantCave.Wet)
	wantDur := 0.5 * (wantRoom.Duration + wantCave.Duration)
	if math.Abs(mid.Wet-wantWet) > 1e-6 || math.Abs(mid.Duration-wantDur) > 1e-6 {
		t.Fatalf("50/50 overlap blend = %+v, want wet=%v dur=%v", mid, wantWet, wantDur)
	}

	// 3. Equal priority deep overlap (both weight 1.0 -> normalized 50/50).
	z1 := NewSphereReverbZone("z1", game.Vec3{X: 0}, 10, 12, ReverbZoneParams{Duration: 2.0, Decay: 2.0, Wet: 0.2, Dry: 1.0})
	z2 := NewSphereReverbZone("z2", game.Vec3{X: 0}, 10, 12, ReverbZoneParams{Duration: 4.0, Decay: 1.0, Wet: 0.8, Dry: 0.6})
	deep := BlendReverbZones(game.Vec3{X: 0}, []*ReverbZone{z1, z2}, base)
	if math.Abs(deep.Wet-0.5) > 1e-6 || math.Abs(deep.Dry-0.8) > 1e-6 || math.Abs(deep.Duration-3.0) > 1e-6 {
		t.Fatalf("deep overlap blend = %+v, want wet=0.5 dry=0.8 dur=3.0", deep)
	}

	// 4. Higher priority zone overrides lower priority zone inside its inner radius,
	// and blends smoothly across its transition.
	z2.Priority = 10
	z2.InnerRadius = 2
	z2.OuterRadius = 6
	override := BlendReverbZones(game.Vec3{X: 0}, []*ReverbZone{z1, z2}, base)
	if math.Abs(override.Wet-0.8) > 1e-6 || override.DominantID != "z2" {
		t.Fatalf("priority override = %+v, want z2 wet=0.8", override)
	}
	// At x=4, z2 has weight 0.5 and z1 has weight 1.0 -> z2 claims 0.5, z1 gets remaining 0.5.
	partialOverride := BlendReverbZones(game.Vec3{X: 4}, []*ReverbZone{z1, z2}, base)
	if math.Abs(partialOverride.Wet-0.5) > 1e-6 {
		t.Fatalf("priority partial blend = %+v, want wet=0.5", partialOverride)
	}
}

func TestSFXReverbZoneDrivesMixerAndVoiceDryWithoutClobberingVolume(t *testing.T) {
	host := newDSPFakeHost()
	m := NewMixer(host)
	p := NewPlayer(host, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "step", Bus: SFXBus, Volume: 1}, "buf")

	sfx := NewSFX(m, p, SFXConfig{
		ReverbHalfLife: -1, // instant for exact assertions
	})
	cave := NewSphereReverbZone("cave", game.Vec3{X: 10}, 2, 6, ReverbZoneParams{
		Preset: ReverbPresetCave,
		Wet:    0.70,
		Dry:    0.60,
	})
	sfx.AddReverbZone(cave)

	// Start listener outside zone, voice inside zone.
	_ = sfx.SetListener(game.Vec3{X: 0}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	voicePos := game.Vec3{X: 10}
	v, err := sfx.Play(SFXRequest{
		Playback: game.AudioPlayback{Clip: "step", Volume: 0.5, Position: &voicePos},
	})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}
	sfx.UpdateWithDelta(0.016)

	// Listener outside -> mixer wet = 0; voice inside -> dry = 0.6 * userVolume(0.5) = 0.3.
	if sfx.CurrentReverb().Wet != 0 {
		t.Fatalf("listener outside zone wet = %v, want 0", sfx.CurrentReverb().Wet)
	}
	gainNode := v.chain.gain.(*dspFakeGain)
	if math.Abs(gainNode.gain-0.30) > 1e-6 {
		t.Fatalf("voice gain inside zone = %v, want 0.30 (0.5 user * 0.6 dry)", gainNode.gain)
	}
	if len(host.convolvers) != 1 {
		t.Fatalf("expected shared reverb convolver created, got %d", len(host.convolvers))
	}

	// Move listener into zone transition midpoint (x = 6 -> weight 0.5 -> wet = 0.35).
	_ = sfx.SetListener(game.Vec3{X: 6}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	sfx.UpdateWithDelta(0.016)
	if math.Abs(sfx.CurrentReverb().Wet-0.35) > 1e-6 {
		t.Fatalf("listener transition wet = %v, want 0.35", sfx.CurrentReverb().Wet)
	}
	retGain := m.Graph().reverbReturn.(*dspFakeGain)
	if math.Abs(retGain.gain-0.35) > 1e-6 {
		t.Fatalf("mixer reverb return gain = %v, want 0.35", retGain.gain)
	}

	// Move listener inside zone center (x = 10 -> wet = 0.70), and verify
	// only wet return updates when duration/decay change <= 0.05 or stays equal.
	impulsesBefore := len(host.impulses)
	_ = sfx.SetListener(game.Vec3{X: 10}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	sfx.UpdateWithDelta(0.016)
	if math.Abs(retGain.gain-0.70) > 1e-6 {
		t.Fatalf("mixer reverb return gain inside = %v, want 0.70", retGain.gain)
	}

	// Moving slightly inside inner radius must NOT regenerate impulse buffer.
	_ = sfx.SetListener(game.Vec3{X: 10.5}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	sfx.UpdateWithDelta(0.016)
	if len(host.impulses) > impulsesBefore+1 {
		t.Fatalf("impulse buffer regenerated unnecessarily: before=%d after=%d", impulsesBefore, len(host.impulses))
	}

	// User SetVolume must preserve zone Dry factor (0.8 * 0.6 = 0.48).
	v.SetVolume(0.8)
	if math.Abs(gainNode.gain-0.48) > 1e-6 {
		t.Fatalf("gain after SetVolume(0.8) = %v, want 0.48", gainNode.gain)
	}

	// Clearing zones restores voice dry=1.0 (gain = 0.8) and mixer wet=0.
	sfx.ClearReverbZones()
	sfx.UpdateWithDelta(0.016)
	if math.Abs(gainNode.gain-0.8) > 1e-6 {
		t.Fatalf("gain after ClearReverbZones = %v, want 0.8", gainNode.gain)
	}
	if retGain.gain != 0 {
		t.Fatalf("reverb return gain after ClearReverbZones = %v, want 0", retGain.gain)
	}
}

func TestSFXReverbZoneGracefulFallbackOnNonDSPHost(t *testing.T) {
	// spatialHost supports 3D panners, NOT DSPHost/Convolver.
	sfx, _, _ := newSFX(t, SFXConfig{ReverbHalfLife: -1}, "step")
	sfx.AddReverbZone(NewSphereReverbZone("hall", game.Vec3{}, 2, 5, ReverbZoneParams{Preset: ReverbPresetHall}))
	_ = sfx.SetListener(game.Vec3{}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	_, err := sfx.Play(SFXRequest{Playback: game.AudioAt(game.Vec3{X: 1}, game.AudioPlayback{Clip: "step"})})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}
	sfx.UpdateWithDelta(0.016)
	if math.Abs(sfx.CurrentReverb().Wet-ReverbPresetParams(ReverbPresetHall).Wet) > 1e-6 {
		t.Fatalf("expected ReverbZone math to still evaluate on non-DSP host, got %+v", sfx.CurrentReverb())
	}

	// Also verify StubHost works cleanly with ReverbZone.
	stub := audiohost.NewStubHost()
	m := NewMixer(stub)
	p := NewPlayer(stub, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "step"}, "buf")
	stubSFX := NewSFX(m, p, SFXConfig{ReverbHalfLife: -1})
	stubSFX.AddReverbZone(NewSphereReverbZone("cathedral", game.Vec3{}, 5, 10, ReverbZoneParams{Preset: ReverbPresetCathedral}))
	_ = stubSFX.SetListener(game.Vec3{}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	stubSFX.UpdateWithDelta(0.016)
	if len(stub.Convolvers) != 1 {
		t.Fatalf("expected StubHost convolver created, got %d", len(stub.Convolvers))
	}
}

func TestSFXReverbZoneWetOnlyAndClearSmoothDecay(t *testing.T) {
	host := newDSPFakeHost()
	m := NewMixer(host)
	p := NewPlayer(host, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "step", Bus: SFXBus, Volume: 1}, "buf")

	// Use smooth half-life so ClearReverbZones must decay gradually rather than snapping/freezing.
	sfx := NewSFX(m, p, SFXConfig{
		ReverbHalfLife: 0.1,
	})
	wetOnly := NewSphereReverbZone("wet-only", game.Vec3{X: 0}, 5, 10, ReverbZoneParams{
		Preset:  ReverbPresetHall,
		Wet:     0.8,
		WetOnly: true,
	})
	sfx.AddReverbZone(wetOnly)
	_ = sfx.SetListener(game.Vec3{X: 0}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	voicePos := game.Vec3{X: 1}
	v, err := sfx.Play(SFXRequest{
		Playback: game.AudioPlayback{Clip: "step", Volume: 0.75, Position: &voicePos},
	})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}

	// Converge inside the WetOnly zone over multiple steps.
	for i := 0; i < 40; i++ {
		sfx.UpdateWithDelta(0.05)
	}
	dryGain := v.chain.gain.(*dspFakeGain)
	if dryGain.gain > 1e-3 {
		t.Fatalf("expected WetOnly dry chain gain near 0, got %v", dryGain.gain)
	}
	if v.chain.wetSend == nil || !v.chain.wetActive {
		t.Fatal("expected WetOnly voice to activate wet bypass send to bus reverb")
	}
	wetSendGain := v.chain.wetSend.(*dspFakeGain)
	if math.Abs(wetSendGain.gain-0.75) > 1e-3 {
		t.Fatalf("expected WetOnly wet bypass gain ~0.75, got %v", wetSendGain.gain)
	}
	bus := m.Bus(SFXBus)
	busWetGain := bus.wetGain.(*dspFakeGain)
	bus.SetVolume(0.5)
	if math.Abs(busWetGain.gain-0.5) > 1e-6 {
		t.Fatalf("expected bus SetVolume(0.5) to scale wetGain to 0.5, got %v", busWetGain.gain)
	}

	// Clearing all reverb zones must continue smoothing back to ReverbBase (Dry=1, Wet=0)
	// over subsequent frames instead of clearing reverbWasActive after frame 1.
	sfx.ClearReverbZones()
	sfx.UpdateWithDelta(0.05)
	midWet := sfx.CurrentReverb().Wet
	midDry := v.Reverb().Dry
	if midWet <= 0.05 || midWet >= 0.75 || midDry <= 0.05 || midDry >= 0.95 {
		t.Fatalf("expected smooth intermediate decay after ClearReverbZones frame 1, got wet=%v dry=%v", midWet, midDry)
	}
	for i := 0; i < 40; i++ {
		sfx.UpdateWithDelta(0.05)
	}
	if sfx.CurrentReverb().Wet > 1e-4 || math.Abs(v.Reverb().Dry-1.0) > 1e-4 {
		t.Fatalf("expected smooth convergence to base after ClearReverbZones, got wet=%v dry=%v", sfx.CurrentReverb().Wet, v.Reverb().Dry)
	}
}

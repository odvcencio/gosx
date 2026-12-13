//go:build !js || !wasm

package audio

import (
	"math"
	"testing"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
)

func TestComputeDopplerPitchPhysicsAndClamping(t *testing.T) {
	cfg := DefaultDopplerConfig()
	listener := game.Vec3{X: 0, Y: 0, Z: 0}
	source := game.Vec3{X: 10, Y: 0, Z: 0}

	// 1. Stationary -> 1.0.
	if p := ComputeDopplerPitch(listener, game.Vec3{}, source, game.Vec3{}, cfg); p != 1.0 {
		t.Fatalf("stationary doppler = %v, want 1.0", p)
	}

	// 2. Source approaching listener at 34.3 m/s (0.1c) -> 343 / (343 - 34.3) = 1/0.9.
	pApproach := ComputeDopplerPitch(listener, game.Vec3{}, source, game.Vec3{X: -34.3}, cfg)
	if math.Abs(pApproach-(1.0/0.9)) > 1e-6 {
		t.Fatalf("approaching source doppler = %v, want %v", pApproach, 1.0/0.9)
	}

	// 3. Source receding from listener at 34.3 m/s -> 343 / (343 + 34.3) = 1/1.1.
	pRecede := ComputeDopplerPitch(listener, game.Vec3{}, source, game.Vec3{X: 34.3}, cfg)
	if math.Abs(pRecede-(1.0/1.1)) > 1e-6 {
		t.Fatalf("receding source doppler = %v, want %v", pRecede, 1.0/1.1)
	}

	// 4. Listener approaching stationary source at 34.3 m/s -> (343 + 34.3) / 343 = 1.1.
	pListApproach := ComputeDopplerPitch(listener, game.Vec3{X: 34.3}, source, game.Vec3{}, cfg)
	if math.Abs(pListApproach-1.1) > 1e-6 {
		t.Fatalf("approaching listener doppler = %v, want 1.1", pListApproach)
	}

	// 5. Equal velocities -> relative velocity 0 -> 1.0.
	if p := ComputeDopplerPitch(listener, game.Vec3{X: 50}, source, game.Vec3{X: 50}, cfg); math.Abs(p-1.0) > 1e-6 {
		t.Fatalf("equal velocity doppler = %v, want 1.0", p)
	}

	// 6. Perpendicular velocity -> 1.0.
	if p := ComputeDopplerPitch(listener, game.Vec3{}, source, game.Vec3{Y: 100}, cfg); math.Abs(p-1.0) > 1e-6 {
		t.Fatalf("perpendicular velocity doppler = %v, want 1.0", p)
	}

	// 7. Co-located listener and source -> 1.0.
	if p := ComputeDopplerPitch(listener, game.Vec3{X: 100}, listener, game.Vec3{X: -100}, cfg); p != 1.0 {
		t.Fatalf("co-located doppler = %v, want 1.0", p)
	}

	// 8. Supersonic extreme approaching & receding -> safely clamped to [MinPitch, MaxPitch].
	pSupersonicApproach := ComputeDopplerPitch(listener, game.Vec3{X: 1000}, source, game.Vec3{X: -1000}, cfg)
	if pSupersonicApproach != cfg.MaxPitch {
		t.Fatalf("supersonic approach = %v, want MaxPitch %v", pSupersonicApproach, cfg.MaxPitch)
	}
	pSupersonicRecede := ComputeDopplerPitch(listener, game.Vec3{X: -1000}, source, game.Vec3{X: 1000}, cfg)
	if pSupersonicRecede != cfg.MinPitch {
		t.Fatalf("supersonic recede = %v, want MinPitch %v", pSupersonicRecede, cfg.MinPitch)
	}

	// 9. NaN / Inf safety -> 1.0.
	if p := ComputeDopplerPitch(listener, game.Vec3{X: math.NaN()}, source, game.Vec3{}, cfg); p != 1.0 {
		t.Fatalf("NaN velocity doppler = %v, want 1.0", p)
	}

	// 10. Configurable factor & speed of sound.
	custom := DopplerConfig{Factor: 2.0, SpeedOfSound: 200, MinPitch: 0.25, MaxPitch: 4.0}
	pCustom := ComputeDopplerPitch(listener, game.Vec3{}, source, game.Vec3{X: -25}, custom)
	// vSource = -25 * 2 = -50 -> 200 / (200 - 50) = 4/3.
	if math.Abs(pCustom-(4.0/3.0)) > 1e-6 {
		t.Fatalf("custom doppler = %v, want %v", pCustom, 4.0/3.0)
	}
	disabled := DopplerConfig{Factor: 0}
	if p := ComputeDopplerPitch(listener, game.Vec3{}, source, game.Vec3{X: -50}, disabled); p != 1.0 {
		t.Fatalf("disabled doppler = %v, want 1.0", p)
	}
}

func TestSFXDopplerPreservesBaseClipRate(t *testing.T) {
	stub := audiohost.NewStubHost()
	m := NewMixer(stub)
	p := NewPlayer(stub, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "siren", Bus: SFXBus, Volume: 1, Rate: 1.5}, "buf")

	sfx := NewSFX(m, p, SFXConfig{
		Doppler: &DopplerConfig{
			Factor:       1.0,
			SpeedOfSound: 343.0,
			MinPitch:     0.5,
			MaxPitch:     2.0,
		},
	})
	_ = sfx.SetListener(game.Vec3{}, game.Vec3{Z: -1}, game.Vec3{Y: 1})

	v, err := sfx.Play(SFXRequest{
		Playback: game.AudioAt(game.Vec3{X: 20}, game.AudioPlayback{Clip: "siren"}),
		Velocity: &game.Vec3{X: -34.3},
	})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}
	src := v.source.(*audiohost.StubSource)
	if math.Abs(src.Rate-1.5) > 1e-6 {
		t.Fatalf("initial source rate = %v, want 1.5", src.Rate)
	}

	// Update applies Doppler multiplier on top of base clip rate 1.5.
	sfx.UpdateWithDelta(0.016)
	wantApproach := 1.5 * (1.0 / 0.9)
	if math.Abs(src.Rate-wantApproach) > 1e-6 {
		t.Fatalf("approaching rate = %v, want %v", src.Rate, wantApproach)
	}

	// Passing listener -> receding.
	_ = v.SetPosition(game.Vec3{X: -20})
	v.SetVelocity(game.Vec3{X: -34.3})
	sfx.UpdateWithDelta(0.016)
	wantRecede := 1.5 * (1.0 / 1.1)
	if math.Abs(src.Rate-wantRecede) > 1e-6 {
		t.Fatalf("receding rate = %v, want %v", src.Rate, wantRecede)
	}

	// Returning velocity to 0 restores exact base clip rate 1.5 (not compounded!).
	v.SetVelocity(game.Vec3{})
	sfx.UpdateWithDelta(0.016)
	if math.Abs(src.Rate-1.5) > 1e-6 {
		t.Fatalf("stationary restored rate = %v, want base 1.5", src.Rate)
	}

	// Updating base rate while Doppler active applies both cleanly.
	v.SetVelocity(game.Vec3{X: -34.3})
	sfx.SetListenerVelocity(game.Vec3{X: 0})
	sfx.UpdateWithDelta(0.016)
	v.SetPlaybackRate(2.0)
	if math.Abs(src.Rate-(2.0*(1.0/1.1))) > 1e-6 {
		t.Fatalf("updated base rate with doppler = %v, want %v", src.Rate, 2.0*(1.0/1.1))
	}

	// SFX.Update() with host clock step also drives Doppler.
	stub.Now += 0.016
	v.SetVelocity(game.Vec3{})
	sfx.Update()
	if math.Abs(src.Rate-2.0) > 1e-6 {
		t.Fatalf("restored rate via SFX.Update() = %v, want 2.0", src.Rate)
	}
}

func TestSFXDisablingDopplerRestoresBaseRate(t *testing.T) {
	stub := audiohost.NewStubHost()
	m := NewMixer(stub)
	p := NewPlayer(stub, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "siren", Bus: SFXBus, Volume: 1, Rate: 1.5}, "buf")
	sfx := NewSFX(m, p, SFXConfig{Doppler: &DopplerConfig{Factor: 1, SpeedOfSound: 343, MinPitch: 0.5, MaxPitch: 2}})
	_ = sfx.SetListener(game.Vec3{}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	v, err := sfx.Play(SFXRequest{
		Playback: game.AudioAt(game.Vec3{X: 20}, game.AudioPlayback{Clip: "siren"}),
		Velocity: &game.Vec3{X: -34.3},
	})
	if err != nil {
		t.Fatal(err)
	}
	src := v.source.(*audiohost.StubSource)
	sfx.UpdateWithDelta(0.016)
	if math.Abs(src.Rate-1.5*(1.0/0.9)) > 1e-6 {
		t.Fatalf("doppler rate = %v, want %v", src.Rate, 1.5*(1.0/0.9))
	}
	sfx.SetDoppler(DopplerConfig{})
	if math.Abs(src.Rate-1.5) > 1e-6 {
		t.Fatalf("rate after disabling Doppler = %v, want base 1.5", src.Rate)
	}
	sfx.UpdateWithDelta(0.016)
	if math.Abs(src.Rate-1.5) > 1e-6 {
		t.Fatalf("rate after update with Doppler off = %v, want 1.5", src.Rate)
	}
	v.SetPlaybackRate(2)
	if math.Abs(src.Rate-2) > 1e-6 {
		t.Fatalf("rate after SetPlaybackRate with Doppler off = %v, want 2", src.Rate)
	}
}

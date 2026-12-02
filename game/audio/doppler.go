package audio

import (
	"math"

	"m31labs.dev/gosx/game"
)

const (
	// DefaultSpeedOfSound is the standard acoustic propagation speed in air (m/s).
	DefaultSpeedOfSound = 343.0
	// DefaultMinDopplerPitch is the default lower clamp for Doppler pitch scaling.
	DefaultMinDopplerPitch = 0.5
	// DefaultMaxDopplerPitch is the default upper clamp for Doppler pitch scaling.
	DefaultMaxDopplerPitch = 2.0
)

// DopplerConfig tunes 3D Doppler pitch scaling on SFX voices.
type DopplerConfig struct {
	// Factor scales velocity-induced pitch shift (0 disables Doppler; default 1.0).
	Factor float64
	// SpeedOfSound in world units/sec (m/s; default 343.0).
	SpeedOfSound float64
	// MinPitch is the minimum Doppler playback rate multiplier (> 0; default 0.5).
	MinPitch float64
	// MaxPitch is the maximum Doppler playback rate multiplier (>= MinPitch; default 2.0).
	MaxPitch float64
	// AutoVelocity estimates emitter/listener velocities from position deltas on
	// Update when explicit velocities are not updated each frame.
	AutoVelocity bool
}

// DefaultDopplerConfig returns physical Doppler defaults (Factor 1.0, 343 m/s, [0.5, 2.0]).
func DefaultDopplerConfig() DopplerConfig {
	return DopplerConfig{
		Factor:       1.0,
		SpeedOfSound: DefaultSpeedOfSound,
		MinPitch:     DefaultMinDopplerPitch,
		MaxPitch:     DefaultMaxDopplerPitch,
	}
}

func (c DopplerConfig) normalized() DopplerConfig {
	if math.IsNaN(c.Factor) || math.IsInf(c.Factor, 0) || c.Factor <= 0 {
		c.Factor = 0
	}
	if math.IsNaN(c.SpeedOfSound) || math.IsInf(c.SpeedOfSound, 0) || c.SpeedOfSound <= 0 {
		c.SpeedOfSound = DefaultSpeedOfSound
	}
	if math.IsNaN(c.MinPitch) || math.IsInf(c.MinPitch, 0) || c.MinPitch <= 0 {
		c.MinPitch = DefaultMinDopplerPitch
	}
	if math.IsNaN(c.MaxPitch) || math.IsInf(c.MaxPitch, 0) || c.MaxPitch <= 0 {
		c.MaxPitch = DefaultMaxDopplerPitch
	}
	if c.MaxPitch < c.MinPitch {
		c.MaxPitch = c.MinPitch
	}
	return c
}

func clampRange(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// ComputeDopplerPitch computes a clamped Doppler playback rate multiplier from
// listener and source world positions and velocity vectors.
func ComputeDopplerPitch(listenerPos, listenerVel, sourcePos, sourceVel game.Vec3, cfg DopplerConfig) float64 {
	cfg = cfg.normalized()
	if cfg.Factor <= 0 {
		return 1.0
	}
	if !finiteVec3(listenerPos) || !finiteVec3(listenerVel) || !finiteVec3(sourcePos) || !finiteVec3(sourceVel) {
		return 1.0
	}
	if listenerVel == (game.Vec3{}) && sourceVel == (game.Vec3{}) {
		return 1.0
	}
	dir, dist := vecNormalize(vecSub(sourcePos, listenerPos))
	if dist <= 1e-6 {
		return 1.0
	}

	// Radial projections along listener -> source:
	// positive vListener means moving toward source; positive vSource means moving away.
	maxRadial := cfg.SpeedOfSound * 0.95
	vListener := clampRange(vecDot(listenerVel, dir)*cfg.Factor, -maxRadial, maxRadial)
	vSource := clampRange(vecDot(sourceVel, dir)*cfg.Factor, -maxRadial, maxRadial)

	ratio := (cfg.SpeedOfSound + vListener) / (cfg.SpeedOfSound + vSource)
	if math.IsNaN(ratio) || math.IsInf(ratio, 0) {
		return 1.0
	}
	return clampRange(ratio, cfg.MinPitch, cfg.MaxPitch)
}

package scene

import (
	"fmt"
	"math"
)

// WaterWakeEmitter describes a moving rigid body that stamps a trailing Kelvin wake.
type WaterWakeEmitter struct {
	X          float64
	Z          float64
	DirectionX float64
	DirectionZ float64
	Speed      float64
	Strength   float64
	Width      float64
	Foam       float64
}

// WaterCaustics configures chromatic underwater caustic projection and absorption.
type WaterCaustics struct {
	Depth        float64
	IORRed       float64
	IORGreen     float64
	IORBlue      float64
	Absorption   [3]float64
	Intensity    float64
	MaxIntensity float64
}

// WaterWakeConfig describes the shallow-water wake simulation and caustics field.
type WaterWakeConfig struct {
	Resolution      int
	WorldSize       float64
	WaveSpeed       float64
	Damping         float64
	FoamDecay       float64
	BoundaryDamping float64
	MaxEmitters     int
	Caustics        WaterCaustics
}

// DefaultWaterWakeConfig returns stable, physically plausible simulation defaults.
func DefaultWaterWakeConfig() WaterWakeConfig {
	return WaterWakeConfig{
		Resolution:      256,
		WorldSize:       64,
		WaveSpeed:       5,
		Damping:         0.65,
		FoamDecay:       1.2,
		BoundaryDamping: 0.08,
		MaxEmitters:     64,
		Caustics: WaterCaustics{
			Depth:        8,
			IORRed:       1.331,
			IORGreen:     1.333,
			IORBlue:      1.337,
			Absorption:   [3]float64{0.16, 0.075, 0.035},
			Intensity:    1,
			MaxIntensity: 20,
		},
	}
}

// Validate rejects unusable grid, damping, emitter-capacity, and optical settings.
func (config WaterWakeConfig) Validate() error {
	if config.Resolution < 8 || config.Resolution > 8192 {
		return fmt.Errorf("water wake resolution must be in [8, 8192]")
	}
	if config.MaxEmitters < 1 || config.MaxEmitters > 65535 {
		return fmt.Errorf("water wake max emitters must be in [1, 65535]")
	}
	if !finiteWaterWake(config.WorldSize) || config.WorldSize <= 0 {
		return fmt.Errorf("water wake world size must be finite and positive")
	}
	for _, check := range []struct {
		name  string
		value float64
	}{
		{"wave speed", config.WaveSpeed},
		{"damping", config.Damping},
		{"foam decay", config.FoamDecay},
	} {
		if !finiteWaterWake(check.value) || check.value < 0 {
			return fmt.Errorf("water wake %s must be finite and non-negative", check.name)
		}
	}
	if !finiteWaterWake(config.BoundaryDamping) || config.BoundaryDamping < 0 || config.BoundaryDamping > 1 {
		return fmt.Errorf("water wake boundary damping must be finite and in [0, 1]")
	}
	caustics := config.Caustics
	if !finiteWaterWake(caustics.Depth) || caustics.Depth <= 0 {
		return fmt.Errorf("water caustics depth must be finite and positive")
	}
	for _, check := range []struct {
		name  string
		value float64
	}{
		{"red", caustics.IORRed},
		{"green", caustics.IORGreen},
		{"blue", caustics.IORBlue},
	} {
		if !finiteWaterWake(check.value) || check.value < 1 || check.value > 2 {
			return fmt.Errorf("water caustics %s IOR must be finite and in [1, 2]", check.name)
		}
	}
	for channel, value := range caustics.Absorption {
		if !finiteWaterWake(value) || value < 0 {
			return fmt.Errorf("water caustics absorption channel %d must be finite and non-negative", channel)
		}
	}
	if !finiteWaterWake(caustics.Intensity) || caustics.Intensity < 0 {
		return fmt.Errorf("water caustics intensity must be finite and non-negative")
	}
	if !finiteWaterWake(caustics.MaxIntensity) || caustics.MaxIntensity <= 0 || caustics.Intensity > caustics.MaxIntensity {
		return fmt.Errorf("water caustics max intensity must be finite and positive and at least intensity")
	}
	return nil
}

func finiteWaterWake(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0)
}

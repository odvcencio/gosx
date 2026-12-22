package scene

import (
	"fmt"
	"math"
)

// WaterWakeEmitter describes a moving rigid body that stamps a trailing Kelvin wake.
//
// With NodeID set, position, direction and speed follow that scene node's
// movement, and the wake fades in with speed up to 1 m/s. Without it, the
// authored X, Z, DirectionX, DirectionZ and Speed are used; a speed below
// 0.05 m/s leaves no wake. A zero Strength, Width or Foam means 1.
type WaterWakeEmitter struct {
	NodeID     string  `json:"nodeId,omitempty"`
	X          float64 `json:"x,omitempty"`
	Z          float64 `json:"z,omitempty"`
	DirectionX float64 `json:"directionX,omitempty"`
	DirectionZ float64 `json:"directionZ,omitempty"`
	Speed      float64 `json:"speed,omitempty"`
	Strength   float64 `json:"strength,omitempty"`
	Width      float64 `json:"width,omitempty"` // half-width at the body, in metres
	Foam       float64 `json:"foam,omitempty"`
}

// WaterCaustics configures how a wake focuses light on a pool floor, colour by
// colour. Flat water leaves the floor as it is. An unset Depth is the pool's own
// depth in the browser.
type WaterCaustics struct {
	Depth        float64    `json:"depth,omitempty"`
	IORRed       float64    `json:"iorRed,omitempty"`
	IORGreen     float64    `json:"iorGreen,omitempty"`
	IORBlue      float64    `json:"iorBlue,omitempty"`
	Absorption   [3]float64 `json:"absorption,omitzero"`
	Intensity    float64    `json:"intensity,omitempty"`
	MaxIntensity float64    `json:"maxIntensity,omitempty"`
}

// WaterWakeConfig describes the shallow-water wake simulation and caustics field.
// In a WaterWakesConfig a zero field takes its DefaultWaterWakeConfig value.
type WaterWakeConfig struct {
	Resolution      int           `json:"resolution,omitempty"`
	WorldSize       float64       `json:"worldSize,omitempty"` // side of the simulated square, in metres
	WaveSpeed       float64       `json:"waveSpeed,omitempty"`
	Damping         float64       `json:"damping,omitempty"`
	FoamDecay       float64       `json:"foamDecay,omitempty"`
	BoundaryDamping float64       `json:"boundaryDamping,omitempty"`
	MaxEmitters     int           `json:"maxEmitters,omitempty"`
	Caustics        WaterCaustics `json:"caustics,omitzero"`
}

// Validate checks the settings as the browser will run them, with defaults
// in place of zero fields, and checks every emitter.
func (c WaterWakesConfig) Validate() error {
	config := c.WaterWakeConfig
	orDefault(&config, DefaultWaterWakeConfig())
	if err := config.Validate(); err != nil {
		return err
	}
	if len(c.Emitters) > config.MaxEmitters {
		return fmt.Errorf("water wake has %d emitters, more than max emitters %d", len(c.Emitters), config.MaxEmitters)
	}
	for index, e := range c.Emitters {
		for _, value := range []float64{e.X, e.Z, e.DirectionX, e.DirectionZ, e.Speed, e.Strength, e.Width, e.Foam} {
			if !finiteWaterWake(value) {
				return fmt.Errorf("water wake emitter %d values must be finite", index)
			}
		}
		if e.Speed < 0 || e.Width < 0 || e.Foam < 0 {
			return fmt.Errorf("water wake emitter %d speed, width and foam must be non-negative", index)
		}
		if e.NodeID == "" && e.DirectionX == 0 && e.DirectionZ == 0 {
			return fmt.Errorf("water wake emitter %d needs a node ID or a direction", index)
		}
	}
	return nil
}

func orDefault(config *WaterWakeConfig, defaults WaterWakeConfig) {
	fill := func(value *float64, fallback float64) {
		if *value == 0 {
			*value = fallback
		}
	}
	if config.Resolution == 0 {
		config.Resolution = defaults.Resolution
	}
	if config.MaxEmitters == 0 {
		config.MaxEmitters = defaults.MaxEmitters
	}
	fill(&config.WorldSize, defaults.WorldSize)
	fill(&config.WaveSpeed, defaults.WaveSpeed)
	fill(&config.Damping, defaults.Damping)
	fill(&config.FoamDecay, defaults.FoamDecay)
	fill(&config.BoundaryDamping, defaults.BoundaryDamping)
	fill(&config.Caustics.Depth, defaults.Caustics.Depth)
	fill(&config.Caustics.IORRed, defaults.Caustics.IORRed)
	fill(&config.Caustics.IORGreen, defaults.Caustics.IORGreen)
	fill(&config.Caustics.IORBlue, defaults.Caustics.IORBlue)
	fill(&config.Caustics.Intensity, defaults.Caustics.Intensity)
	fill(&config.Caustics.MaxIntensity, defaults.Caustics.MaxIntensity)
	if config.Caustics.Absorption == ([3]float64{}) {
		config.Caustics.Absorption = defaults.Caustics.Absorption
	}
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

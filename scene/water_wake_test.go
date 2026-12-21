package scene

import (
	"math"
	"sync"
	"testing"
)

func TestDefaultWaterWakeConfigValid(t *testing.T) {
	config := DefaultWaterWakeConfig()
	if err := config.Validate(); err != nil {
		t.Fatalf("default water wake config should validate: %v", err)
	}
	if config.Resolution < 8 || config.MaxEmitters <= 0 {
		t.Fatalf("defaults should have a usable grid and emitter capacity: %+v", config)
	}
	if config.Caustics.IORRed == config.Caustics.IORGreen || config.Caustics.IORGreen == config.Caustics.IORBlue {
		t.Fatalf("default caustics should model chromatic IOR dispersion: %+v", config.Caustics)
	}
}

func TestWaterWakeConfigValidateRejectsInvalidValues(t *testing.T) {
	base := DefaultWaterWakeConfig()
	tests := []struct {
		name   string
		mutate func(*WaterWakeConfig)
	}{
		{"resolution", func(config *WaterWakeConfig) { config.Resolution = 0 }},
		{"world size", func(config *WaterWakeConfig) { config.WorldSize = 0 }},
		{"wave speed", func(config *WaterWakeConfig) { config.WaveSpeed = math.NaN() }},
		{"damping", func(config *WaterWakeConfig) { config.Damping = -1 }},
		{"foam decay", func(config *WaterWakeConfig) { config.FoamDecay = math.Inf(1) }},
		{"boundary damping", func(config *WaterWakeConfig) { config.BoundaryDamping = 1.1 }},
		{"emitter capacity", func(config *WaterWakeConfig) { config.MaxEmitters = 0 }},
		{"caustics depth", func(config *WaterWakeConfig) { config.Caustics.Depth = math.NaN() }},
		{"caustics IOR", func(config *WaterWakeConfig) { config.Caustics.IORBlue = 0.9 }},
		{"absorption", func(config *WaterWakeConfig) { config.Caustics.Absorption[1] = -0.1 }},
		{"intensity", func(config *WaterWakeConfig) { config.Caustics.Intensity = math.Inf(1) }},
		{"maximum intensity", func(config *WaterWakeConfig) { config.Caustics.MaxIntensity = 0 }},
		{"intensity ceiling", func(config *WaterWakeConfig) { config.Caustics.MaxIntensity = 0.5 }},
	}
	for _, testCase := range tests {
		t.Run(testCase.name, func(t *testing.T) {
			config := base
			testCase.mutate(&config)
			if err := config.Validate(); err == nil {
				t.Fatalf("expected invalid %s to fail validation", testCase.name)
			}
		})
	}
}

func TestWaterWakeConfigValidationIsRaceSafe(t *testing.T) {
	const workers = 16
	var group sync.WaitGroup
	for index := 0; index < workers; index++ {
		group.Add(1)
		go func() {
			defer group.Done()
			for iteration := 0; iteration < 100; iteration++ {
				config := DefaultWaterWakeConfig()
				if err := config.Validate(); err != nil {
					t.Errorf("concurrent default validation failed: %v", err)
					return
				}
			}
		}()
	}
	group.Wait()
}

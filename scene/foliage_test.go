package scene

import (
	"math"
	"testing"
)

func TestDefaultFoliageFieldValid(t *testing.T) {
	field := DefaultFoliageField()
	if err := field.Validate(); err != nil {
		t.Fatalf("default foliage field should validate: %v", err)
	}
	if field.BladeCount < 1_000_000 {
		t.Fatalf("default field should support a million blades, got %d", field.BladeCount)
	}
}

func TestFoliageOptionsApplyAndValidate(t *testing.T) {
	field := DefaultFoliageField(
		WithFoliageWind(0.7, 2.3),
		WithFoliageDensity(0.65),
		WithFoliageColors("#264", "#88bb33"),
		WithFoliageTrample(2.4),
	)
	if err := field.Validate(); err != nil {
		t.Fatalf("configured foliage field should validate: %v", err)
	}
	if field.WindStrength != 0.7 || field.WindSpeed != 2.3 {
		t.Fatalf("wind option not applied: strength=%v speed=%v", field.WindStrength, field.WindSpeed)
	}
	if field.Density != 0.65 || field.BaseColor != "#264" || field.TipColor != "#88bb33" {
		t.Fatalf("density/color options not applied: %+v", field)
	}
	if field.TrampleRadius != 2.4 || !field.TrampleEnabled {
		t.Fatalf("trample option not applied: %+v", field)
	}
}

func TestFoliageValidateRejectsInvalidValues(t *testing.T) {
	base := DefaultFoliageField()
	tests := []struct {
		name   string
		mutate func(*FoliageField)
	}{
		{"blade count", func(field *FoliageField) { field.BladeCount = 0 }},
		{"field size", func(field *FoliageField) { field.FieldSize = 0 }},
		{"wind", func(field *FoliageField) { field.WindStrength = math.NaN() }},
		{"density", func(field *FoliageField) { field.Density = 1.1 }},
		{"color", func(field *FoliageField) { field.TipColor = "not-a-color" }},
		{"subsurface", func(field *FoliageField) { field.SubsurfaceStrength = math.Inf(1) }},
	}
	for _, testCase := range tests {
		t.Run(testCase.name, func(t *testing.T) {
			field := base
			testCase.mutate(&field)
			if err := field.Validate(); err == nil {
				t.Fatalf("expected invalid %s to fail validation", testCase.name)
			}
		})
	}
}

func TestFoliageOptionsAreAppliedInOrder(t *testing.T) {
	field := DefaultFoliageField(WithFoliageDensity(0.2), WithFoliageDensity(0.8))
	if field.Density != 0.8 {
		t.Fatalf("last option should win, got density %v", field.Density)
	}
}

func TestFoliageFollowCameraOption(t *testing.T) {
	def := DefaultFoliageField()
	if def.FollowCamera {
		t.Fatal("default foliage field should have FollowCamera false")
	}
	field := NewFoliageField(WithFoliageFollowCamera())
	if !field.FollowCamera {
		t.Fatal("WithFoliageFollowCamera should set FollowCamera true")
	}
	if err := field.Validate(); err != nil {
		t.Fatalf("follow-camera foliage field should validate: %v", err)
	}
}

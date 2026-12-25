package scene

import (
	"fmt"
	"math"
	"strings"
)

// FoliageField describes a procedural grass field and its runtime rendering controls.
type FoliageField struct {
	BladeCount         int
	FieldSize          float64
	BladeHeight        float64
	BladeWidth         float64
	WindStrength       float64
	WindSpeed          float64
	Density            float64
	TrampleRadius      float64
	TrampleEnabled     bool
	LODDistance        float64
	BaseColor          string
	TipColor           string
	SubsurfaceStrength float64
	// TrampleNodes names scene nodes (meshes or posed nodes) that press the
	// grass as they move. It has no effect unless TrampleEnabled is set.
	TrampleNodes []string
	// FollowCamera anchors the grass blade window to integer world-grid cells
	// around the camera so foliage slides continuously across floating-origin
	// rebases and large worlds without reallocating the GPU blade buffer.
	FollowCamera bool
}

// FoliageOption customizes a foliage field. Options are applied in argument order.
type FoliageOption func(*FoliageField)

// DefaultFoliageField returns tuned defaults, with any supplied options applied.
func DefaultFoliageField(options ...FoliageOption) FoliageField {
	field := FoliageField{
		BladeCount:         1_000_000,
		FieldSize:          100,
		BladeHeight:        0.8,
		BladeWidth:         0.06,
		WindStrength:       0.35,
		WindSpeed:          1.2,
		Density:            1,
		TrampleRadius:      1.5,
		TrampleEnabled:     true,
		LODDistance:        100,
		BaseColor:          "#143d0a",
		TipColor:           "#57951f",
		SubsurfaceStrength: 0.5,
	}
	for _, option := range options {
		if option != nil {
			option(&field)
		}
	}
	return field
}

// NewFoliageField is an alias for constructing the default field with options.
func NewFoliageField(options ...FoliageOption) FoliageField {
	return DefaultFoliageField(options...)
}

// WithFoliageWind sets wind amplitude and animation speed.
func WithFoliageWind(strength, speed float64) FoliageOption {
	return func(field *FoliageField) {
		field.WindStrength = strength
		field.WindSpeed = speed
	}
}

// WithFoliageDensity sets the retained blade fraction in [0, 1].
func WithFoliageDensity(density float64) FoliageOption {
	return func(field *FoliageField) { field.Density = density }
}

// WithFoliageColors sets base and tip colors as 3- or 6-digit hexadecimal RGB values.
func WithFoliageColors(baseColor, tipColor string) FoliageOption {
	return func(field *FoliageField) {
		field.BaseColor = baseColor
		field.TipColor = tipColor
	}
}

// WithFoliageTrample enables interactive trample response with the given influence radius.
func WithFoliageTrample(radius float64) FoliageOption {
	return func(field *FoliageField) {
		field.TrampleRadius = radius
		field.TrampleEnabled = true
	}
}

// WithFoliageTrampleNodes names the scene nodes that press the grass and
// enables trample response.
func WithFoliageTrampleNodes(ids ...string) FoliageOption {
	return func(field *FoliageField) {
		field.TrampleNodes = append([]string(nil), ids...)
		field.TrampleEnabled = true
	}
}

// WithFoliageFollowCamera enables a camera-centered, world-cell-anchored
// sliding foliage window that remains seamless across floating-origin shifts.
func WithFoliageFollowCamera() FoliageOption {
	return func(field *FoliageField) {
		field.FollowCamera = true
	}
}

// Validate checks that dimensions, animation values, density, and colors are usable.
func (field FoliageField) Validate() error {
	if field.BladeCount <= 0 {
		return fmt.Errorf("foliage blade count must be positive")
	}
	for _, check := range []struct {
		name  string
		value float64
	}{
		{"field size", field.FieldSize},
		{"blade height", field.BladeHeight},
		{"blade width", field.BladeWidth},
		{"trample radius", field.TrampleRadius},
		{"LOD distance", field.LODDistance},
	} {
		if !isFiniteFoliage(check.value) || check.value <= 0 {
			return fmt.Errorf("foliage %s must be finite and positive", check.name)
		}
	}
	for _, check := range []struct {
		name  string
		value float64
	}{
		{"wind strength", field.WindStrength},
		{"wind speed", field.WindSpeed},
	} {
		if !isFiniteFoliage(check.value) || check.value < 0 {
			return fmt.Errorf("foliage %s must be finite and non-negative", check.name)
		}
	}
	if !isFiniteFoliage(field.Density) || field.Density < 0 || field.Density > 1 {
		return fmt.Errorf("foliage density must be finite and in [0, 1]")
	}
	if !isFiniteFoliage(field.SubsurfaceStrength) || field.SubsurfaceStrength < 0 || field.SubsurfaceStrength > 1 {
		return fmt.Errorf("foliage subsurface strength must be finite and in [0, 1]")
	}
	if !validFoliageHexColor(field.BaseColor) {
		return fmt.Errorf("foliage base color must be a 3- or 6-digit hexadecimal RGB color")
	}
	if !validFoliageHexColor(field.TipColor) {
		return fmt.Errorf("foliage tip color must be a 3- or 6-digit hexadecimal RGB color")
	}
	return nil
}

func isFiniteFoliage(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0)
}

func validFoliageHexColor(color string) bool {
	value := strings.TrimPrefix(color, "#")
	if len(value) != 3 && len(value) != 6 {
		return false
	}
	for _, char := range value {
		if !((char >= '0' && char <= '9') || (char >= 'a' && char <= 'f') || (char >= 'A' && char <= 'F')) {
			return false
		}
	}
	return true
}

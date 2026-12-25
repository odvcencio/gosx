package scene

import (
	"encoding/json"
	"fmt"
	"log"
	"math"
	"strings"

	"m31labs.dev/gosx/det"
)

// foliageFieldWire is environment.foliage as the browser reads it, beside
// "enabled". Colours are linear RGB; this file is the only place that converts
// them.
type foliageFieldWire struct {
	BladeCount         int        `json:"bladeCount"`
	FieldSize          float64    `json:"fieldSize"`
	BladeHeight        float64    `json:"bladeHeight"`
	BladeWidth         float64    `json:"bladeWidth"`
	WindStrength       float64    `json:"windStrength"`
	WindSpeed          float64    `json:"windSpeed"`
	Density            float64    `json:"density"`
	TrampleRadius      float64    `json:"trampleRadius"`
	TrampleEnabled     bool       `json:"trampleEnabled"`
	LODDistance        float64    `json:"lodDistance"`
	BaseColor          [3]float64 `json:"baseColor"`
	TipColor           [3]float64 `json:"tipColor"`
	SubsurfaceStrength float64    `json:"subsurfaceStrength"`
	TrampleNodes       []string   `json:"trampleNodes,omitempty"`
	FollowCamera       bool       `json:"followCamera,omitempty"`
}

// MarshalJSON writes the field settings beside "enabled". Scene3D lowering
// validates the field first.
func (c FoliageConfig) MarshalJSON() ([]byte, error) {
	f := c.Field
	if f == nil {
		return json.Marshal(struct {
			Enabled bool `json:"enabled,omitempty"`
		}{c.Enabled})
	}
	return json.Marshal(struct {
		Enabled bool `json:"enabled,omitempty"`
		foliageFieldWire
	}{c.Enabled, foliageFieldWire{
		BladeCount: f.BladeCount, FieldSize: f.FieldSize,
		BladeHeight: f.BladeHeight, BladeWidth: f.BladeWidth,
		WindStrength: f.WindStrength, WindSpeed: f.WindSpeed, Density: f.Density,
		TrampleRadius: f.TrampleRadius, TrampleEnabled: f.TrampleEnabled,
		LODDistance: f.LODDistance,
		BaseColor:   foliageLinearRGB(f.BaseColor), TipColor: foliageLinearRGB(f.TipColor),
		SubsurfaceStrength: f.SubsurfaceStrength, TrampleNodes: f.TrampleNodes,
		FollowCamera: f.FollowCamera,
	}})
}

// UnmarshalJSON reads the form MarshalJSON writes. Colours come back as the
// nearest sRGB hex value.
func (c *FoliageConfig) UnmarshalJSON(data []byte) error {
	var w struct {
		Enabled bool `json:"enabled,omitempty"`
		foliageFieldWire
	}
	if err := json.Unmarshal(data, &w); err != nil {
		return err
	}
	c.Enabled = w.Enabled
	c.Field = nil
	if w.BladeCount > 0 {
		c.Field = &FoliageField{
			BladeCount: w.BladeCount, FieldSize: w.FieldSize,
			BladeHeight: w.BladeHeight, BladeWidth: w.BladeWidth,
			WindStrength: w.WindStrength, WindSpeed: w.WindSpeed, Density: w.Density,
			TrampleRadius: w.TrampleRadius, TrampleEnabled: w.TrampleEnabled,
			LODDistance: w.LODDistance,
			BaseColor:   foliageSRGBHex(w.BaseColor), TipColor: foliageSRGBHex(w.TipColor),
			SubsurfaceStrength: w.SubsurfaceStrength, TrampleNodes: w.TrampleNodes,
			FollowCamera: w.FollowCamera,
		}
	}
	return nil
}

// lowerFoliage returns the foliage settings to send. An invalid field is
// reported and replaced by the defaults, because lowering has no error return.
func lowerFoliage(config *FoliageConfig) *FoliageConfig {
	out := cloneEnabledConfig(config, (*FoliageConfig).IsEnabled)
	if out == nil || out.Field == nil {
		return out
	}
	if err := out.Field.Validate(); err != nil {
		log.Printf("gosx: scene foliage uses the default field: %v", err)
		out.Field = nil
		return out
	}
	field := *out.Field
	field.TrampleNodes = append([]string(nil), field.TrampleNodes...)
	out.Field = &field
	return out
}

// foliageLinearRGB converts a validated 3- or 6-digit sRGB hex colour.
func foliageLinearRGB(color string) [3]float64 {
	rgb, _ := parseMaterialHexColor("#" + strings.TrimPrefix(color, "#"))
	for i := range rgb {
		rgb[i] = materialSRGBToLinear(rgb[i])
	}
	return rgb
}

func foliageSRGBHex(linear [3]float64) string {
	var channels [3]int
	for i, v := range linear {
		v = math.Max(0, math.Min(1, v))
		if v <= .0031308 {
			v = float64(v * 12.92)
		} else {
			v = float64(1.055*det.Pow(v, 1/2.4)) - .055
		}
		channels[i] = int(math.Round(float64(v * 255)))
	}
	return fmt.Sprintf("#%02x%02x%02x", channels[0], channels[1], channels[2])
}

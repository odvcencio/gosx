package scene

import (
	"errors"
	"fmt"
	"math"
	"reflect"
	"strings"
)

// SplatIR is one Gaussian-splat asset in the SceneIR compatibility payload.
type SplatIR struct {
	ID                string              `json:"id"`
	Src               string              `json:"src"`
	FallbackPosterURL string              `json:"fallbackPosterUrl,omitempty"`
	Deformable        *SplatDeformConfig  `json:"deformable,omitempty"`
	Relight           *SplatRelightConfig `json:"relight,omitempty"`
	Stream            *SplatStreamConfig  `json:"stream,omitempty"`
	UpAxis            string              `json:"upAxis,omitempty"`
	Opacity           float64             `json:"opacity,omitempty"`
	SHDegree          int                 `json:"shDegree,omitempty"`
	Tint              string              `json:"tint,omitempty"`
	ClipMin           *[3]float64         `json:"clipMin,omitempty"`
	ClipMax           *[3]float64         `json:"clipMax,omitempty"`
	PointScale        float64             `json:"pointScale,omitempty"`
	Visible           *bool               `json:"visible,omitempty"`
	X                 float64             `json:"x,omitempty"`
	Y                 float64             `json:"y,omitempty"`
	Z                 float64             `json:"z,omitempty"`
	RotationX         float64             `json:"rotationX,omitempty"`
	RotationY         float64             `json:"rotationY,omitempty"`
	RotationZ         float64             `json:"rotationZ,omitempty"`
	ScaleX            float64             `json:"scaleX,omitempty"`
	ScaleY            float64             `json:"scaleY,omitempty"`
	ScaleZ            float64             `json:"scaleZ,omitempty"`
	ParentNode        string              `json:"parentNode,omitempty"`
}

// IRSplatNode describes a Gaussian-splat asset node.
type IRSplatNode struct {
	Src               string              `json:"src"`
	FallbackPosterURL string              `json:"fallbackPosterUrl,omitempty"`
	Deformable        *SplatDeformConfig  `json:"deformable,omitempty"`
	Relight           *SplatRelightConfig `json:"relight,omitempty"`
	Stream            *SplatStreamConfig  `json:"stream,omitempty"`
	UpAxis            string              `json:"upAxis,omitempty"`
	Opacity           float64             `json:"opacity,omitempty"`
	SHDegree          int                 `json:"shDegree,omitempty"`
	Tint              string              `json:"tint,omitempty"`
	ClipMin           *[3]float64         `json:"clipMin,omitempty"`
	ClipMax           *[3]float64         `json:"clipMax,omitempty"`
	PointScale        float64             `json:"pointScale,omitempty"`
	Visible           *bool               `json:"visible,omitempty"`
}

// SplatStreamConfig selects range-based loading. Src identifies the binary
// records and Manifest identifies the page index returned by splatstream.Write.
type SplatStreamConfig struct {
	Manifest       string          `json:"manifest"`
	Budget         ResidencyBudget `json:"budget,omitempty"`
	MinPixelRadius float64         `json:"minPixelRadius,omitempty"`
	Segments       []SplatSegment  `json:"segments,omitempty"`
}

// SplatSegment applies an edit to points carrying this segment ID.
type SplatSegment struct {
	SegmentID uint32           `json:"segmentId"`
	Edit      SplatSegmentEdit `json:"edit"`
}

// SplatSegmentEdit overrides visibility and opacity and scales linear RGB.
type SplatSegmentEdit struct {
	Visible *bool       `json:"visible,omitempty"`
	Opacity *float64    `json:"opacity,omitempty"`
	Tint    *[3]float64 `json:"tint,omitempty"`
}

// SplatRelightConfig bakes a trained model's response into a separate
// WebGPU color buffer. The source cloud remains available to deformation.
type SplatRelightConfig struct {
	Model        string      `json:"model"`
	IntrinsicMix *float64    `json:"intrinsicMix,omitempty"`
	SunDirection *[3]float64 `json:"sunDirection,omitempty"`
	SunColor     *[3]float64 `json:"sunColor,omitempty"`
	SunIntensity *float64    `json:"sunIntensity,omitempty"`
	SkyTint      *[3]float64 `json:"skyTint,omitempty"`
	ShadowFactor *float64    `json:"shadowFactor,omitempty"`
}

// SplatDeformConfig configures an optional deformable Gaussian-splat surface.
type SplatDeformConfig struct {
	Enabled       bool    `json:"enabled,omitempty"`
	YoungsModulus float64 `json:"youngsModulus,omitempty"`
	PoissonRatio  float64 `json:"poissonRatio,omitempty"`
	Density       float64 `json:"density,omitempty"`
	FloorY        float64 `json:"floorY,omitempty"`
	GridRes       int     `json:"gridRes,omitempty"`
}

func CreateSplatCommand(record SplatIR) Command {
	return Command{
		Kind:     CommandCreateObject,
		ObjectID: record.ID,
		Data: map[string]any{
			"kind":  "splat",
			"props": record,
		},
	}
}

func splatTransformPatch(previous, next *SplatIR) (Command, bool) {
	before, after := *previous, *next
	before.X, after.X = 0, 0
	before.Y, after.Y = 0, 0
	before.Z, after.Z = 0, 0
	before.RotationX, after.RotationX = 0, 0
	before.RotationY, after.RotationY = 0, 0
	before.RotationZ, after.RotationZ = 0, 0
	before.ScaleX, after.ScaleX = 0, 0
	before.ScaleY, after.ScaleY = 0, 0
	before.ScaleZ, after.ScaleZ = 0, 0
	if !reflect.DeepEqual(before, after) {
		return Command{}, false
	}
	patch := TransformPatch{
		X: next.X, Y: next.Y, Z: next.Z,
		RotationX: next.RotationX, RotationY: next.RotationY, RotationZ: next.RotationZ,
		ScaleX: next.ScaleX, ScaleY: next.ScaleY, ScaleZ: next.ScaleZ,
	}
	return SetTransformCommand(next.ID, patch), true
}

func splatToIRNode(record SplatIR) IRNode {
	return IRNode{
		Kind: "splat", ID: record.ID,
		Transform: IRTransform{
			ParentNode: record.ParentNode,
			X:          record.X, Y: record.Y, Z: record.Z,
			RotationX: record.RotationX, RotationY: record.RotationY, RotationZ: record.RotationZ,
			ScaleX: record.ScaleX, ScaleY: record.ScaleY, ScaleZ: record.ScaleZ,
		},
		Splat: &IRSplatNode{
			Src: record.Src, UpAxis: record.UpAxis, Opacity: record.Opacity,
			FallbackPosterURL: record.FallbackPosterURL, Deformable: record.Deformable, Relight: record.Relight, Stream: record.Stream,
			SHDegree: record.SHDegree, Tint: record.Tint, ClipMin: record.ClipMin,
			ClipMax: record.ClipMax, PointScale: record.PointScale, Visible: record.Visible,
		},
	}
}

func validateSplat(splat *IRSplatNode) error {
	if splat == nil {
		return errors.New("splat node requires splat payload")
	}
	if strings.TrimSpace(splat.Src) == "" {
		return errors.New("splat source is required")
	}
	if r := splat.Relight; r != nil {
		if strings.TrimSpace(r.Model) == "" {
			return errors.New("splat relighting requires a model")
		}
		for _, unit := range []*float64{r.IntrinsicMix, r.ShadowFactor} {
			if unit != nil && !(*unit >= 0 && *unit <= 1) {
				return errors.New("splat intrinsic mix and shadow factor must be in [0, 1]")
			}
		}
		if r.SunIntensity != nil && !(*r.SunIntensity >= 0) {
			return errors.New("splat sun intensity must be non-negative")
		}
	}
	switch splat.UpAxis {
	case "", "y", "-y", "z", "-z":
	default:
		return fmt.Errorf("invalid splat upAxis %q", splat.UpAxis)
	}
	if splat.SHDegree < 0 || splat.SHDegree > 3 {
		return errors.New("splat shDegree must be between 0 and 3")
	}
	if splat.Opacity < 0 || splat.PointScale < 0 {
		return errors.New("splat opacity and pointScale must be non-negative")
	}
	if stream := splat.Stream; stream != nil {
		if strings.TrimSpace(stream.Manifest) == "" {
			return errors.New("stream manifest is required")
		}
		if stream.MinPixelRadius < 0 || math.IsNaN(stream.MinPixelRadius) || math.IsInf(stream.MinPixelRadius, 0) {
			return errors.New("stream minPixelRadius must be finite and non-negative")
		}
		if splat.Deformable != nil && splat.Deformable.Enabled {
			return errors.New("streamed splats cannot be deformable")
		}
		seen := make(map[uint32]bool, len(stream.Segments))
		for _, segment := range stream.Segments {
			if seen[segment.SegmentID] {
				return fmt.Errorf("duplicate streamed splat segment id %d", segment.SegmentID)
			}
			seen[segment.SegmentID] = true
			if segment.Edit.Opacity != nil && (!(*segment.Edit.Opacity >= 0 && *segment.Edit.Opacity <= 1)) {
				return errors.New("segment opacity must be finite and in [0, 1]")
			}
			if segment.Edit.Tint != nil {
				for _, channel := range segment.Edit.Tint {
					if !(channel >= 0 && channel <= 1) {
						return errors.New("segment tint channels must be finite and in [0, 1]")
					}
				}
			}
		}
	}
	return nil
}

// ValidateSplat validates the canonical splat properties.
func ValidateSplat(splat IRSplatNode) error { return validateSplat(&splat) }

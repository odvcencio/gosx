package scene

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"math"
	"strings"

	"m31labs.dev/gosx/det"
)

const cycloramaNodeID = "__gosx_cyclorama"

// CycloramaOptions configures the studio sweep produced by CycloramaFloor.
// Radius is the flat floor's radial extent and the cove's bend radius; Height
// is the total height of the back sweep.
//
// The sweep dissolves into the scene's background between FadeStart and
// FadeEnd, measured from the centre of the floor to the top of the wall as 0
// to 1. ShadowStrength, 0 to 1, is how dark a received shadow is compared with
// an ordinary surface. Unset values give 0.62, 1 and 0.28; Zero asks for 0.
type CycloramaOptions struct {
	Radius          float64
	Height          float64
	CurveSegments   int
	BackgroundColor string
	ShadowStrength  float64
	FadeStart       float64
	FadeEnd         float64
	Roughness       float64
}

// CycloramaFloor returns a smooth, radial studio cyclorama. The floor, cove,
// and back wall share a single indexed surface so the studio sweep has no seam.
// It receives (but does not cast) shadows and has a standard PBR finish.
func CycloramaFloor(opts CycloramaOptions) Mesh {
	opts = normalizeCycloramaOptions(opts)
	geometry := cycloramaGeometry(opts)
	material := StandardMaterial{
		Color:       opts.BackgroundColor,
		Roughness:   opts.Roughness,
		DoubleSided: Bool(true),
		Wireframe:   Bool(false),
		Texture:     cycloramaFadeTexture(opts.FadeStart, opts.FadeEnd),
		BlendMode:   BlendAlpha,
	}
	return Mesh{
		ID:            cycloramaNodeID,
		Geometry:      geometry,
		Material:      material,
		ReceiveShadow: true,
		CastShadow:    false,
		litShare:      clamp(1-opts.ShadowStrength, 0, 1),
	}
}

// cycloramaFadeTexture is white with an alpha that falls from fadeStart to
// fadeEnd along the sweep, which the geometry's V coordinate measures.
func cycloramaFadeTexture(fadeStart, fadeEnd float64) string {
	const rows = 256
	ramp := image.NewNRGBA(image.Rect(0, 0, 4, rows))
	for row := 0; row < rows; row++ {
		t := clamp((float64(row)/(rows-1)-fadeStart)/(fadeEnd-fadeStart), 0, 1)
		alpha := uint8(math.Round(255 * (1 - float64(t*t*(3-2*t)))))
		for x := 0; x < 4; x++ {
			ramp.SetNRGBA(x, row, color.NRGBA{R: 255, G: 255, B: 255, A: alpha})
		}
	}
	var out bytes.Buffer
	if err := png.Encode(&out, ramp); err != nil {
		return ""
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(out.Bytes())
}

// cycloramaLitLayer is the sweep drawn again without shadows, just above
// itself: blending it over the shadowed sweep scales how dark a shadow is.
func cycloramaLitLayer(floor Mesh) (Mesh, bool) {
	geometry, ok := floor.Geometry.(BufferGeometry)
	material, standard := floor.Material.(StandardMaterial)
	if floor.litShare <= 0 || !floor.ReceiveShadow || !ok || !standard {
		return Mesh{}, false
	}
	positions := append([]float64(nil), geometry.Positions...)
	for i := range min(len(positions), len(geometry.Normals)) {
		positions[i] += float64(geometry.Normals[i] * 0.002)
	}
	geometry.Positions = positions
	opacity := floor.litShare
	if material.Opacity != nil {
		opacity = float64(opacity * *material.Opacity)
	}
	material.Opacity = Float(opacity)
	floor.ID, floor.Children = floor.ID+"-lit", nil
	floor.Geometry, floor.Material, floor.ReceiveShadow, floor.litShare = geometry, material, false, 0
	return floor, true
}

// ApplyStudioCyclorama replaces only the reserved cyclorama mesh in props.
// Calling it repeatedly with the same options is deterministic; every other
// authored graph node and every non-graph Props field is left untouched.
func ApplyStudioCyclorama(props *Props, opts CycloramaOptions) {
	if props == nil {
		return
	}
	nodes := props.Graph.Nodes[:0]
	for _, node := range props.Graph.Nodes {
		if mesh, ok := node.(Mesh); ok && mesh.ID == cycloramaNodeID {
			continue
		}
		if mesh, ok := node.(*Mesh); ok && mesh != nil && mesh.ID == cycloramaNodeID {
			continue
		}
		nodes = append(nodes, node)
	}
	props.Graph.Nodes = append(nodes, CycloramaFloor(opts))
}

func normalizeCycloramaOptions(opts CycloramaOptions) CycloramaOptions {
	if !positiveFinite(opts.Radius) {
		opts.Radius = 2.5
	}
	if !positiveFinite(opts.Height) {
		opts.Height = 4
	}
	if opts.CurveSegments <= 0 {
		opts.CurveSegments = 24
	}
	if opts.CurveSegments < 4 {
		opts.CurveSegments = 4
	} else if opts.CurveSegments > 128 {
		opts.CurveSegments = 128
	}
	if strings.TrimSpace(opts.BackgroundColor) == "" {
		opts.BackgroundColor = "#f4f1eb"
	}
	if !positiveFinite(opts.Roughness) {
		opts.Roughness = 0.92
	}
	if opts.Roughness > 1 {
		opts.Roughness = 1
	}
	if !cycloramaFinite(opts.ShadowStrength) || opts.ShadowStrength <= 0 {
		opts.ShadowStrength = 0.28
	}
	if opts.ShadowStrength > 1 {
		opts.ShadowStrength = 1
	}
	if !cycloramaFinite(opts.FadeStart) || opts.FadeStart <= 0 {
		opts.FadeStart = 0.62
	}
	if !cycloramaFinite(opts.FadeEnd) || opts.FadeEnd <= 0 {
		opts.FadeEnd = 1
	}
	if opts.FadeStart > 1 {
		opts.FadeStart = 1
	}
	if opts.FadeEnd > 1 {
		opts.FadeEnd = 1
	}
	if opts.FadeEnd <= opts.FadeStart {
		opts.FadeStart = 0.62
		opts.FadeEnd = 1
	}
	return opts
}

type cycloramaProfile struct {
	radius  float64
	height  float64
	normalR float64
	normalY float64
}

func cycloramaGeometry(opts CycloramaOptions) BufferGeometry {
	// Extend the flat deck radially to Radius, then make a quarter-circle cove
	// of that radius before rising into the upright. A shorter Height trims the
	// curve at the requested top rather than creating a discontinuous ledge.
	floorSegments := max(8, opts.CurveSegments)
	profiles := make([]cycloramaProfile, 0, floorSegments+opts.CurveSegments+1)
	for i := 0; i <= floorSegments; i++ {
		r := opts.Radius * float64(i) / float64(floorSegments)
		profiles = append(profiles, cycloramaProfile{radius: r, normalY: 1})
	}
	curveHeight := math.Min(opts.Radius, opts.Height)
	curveAngle := det.Acos(clamp(1-curveHeight/opts.Radius, -1, 1))
	for i := 1; i <= opts.CurveSegments; i++ {
		angle := curveAngle * float64(i) / float64(opts.CurveSegments)
		profiles = append(profiles, cycloramaProfile{
			radius:  opts.Radius + float64(opts.Radius*det.Sin(angle)),
			height:  float64(opts.Radius * (1 - det.Cos(angle))),
			normalR: -det.Sin(angle),
			normalY: det.Cos(angle),
		})
	}
	wallRadius := profiles[len(profiles)-1].radius
	if opts.Height > curveHeight {
		profiles = append(profiles, cycloramaProfile{radius: wallRadius, height: opts.Height, normalR: -1})
	}

	angularSegments := min(256, max(32, opts.CurveSegments*4))
	count := len(profiles) * angularSegments
	geometry := BufferGeometry{
		Positions: make([]float64, 0, count*3),
		Normals:   make([]float64, 0, count*3),
		UVs:       make([]float64, 0, count*2),
		Indices:   make([]int, 0, (len(profiles)-1)*angularSegments*6),
	}
	uvDenominator := opts.Radius*2 + opts.Height
	for _, profile := range profiles {
		for segment := 0; segment < angularSegments; segment++ {
			angle := 2 * math.Pi * float64(segment) / float64(angularSegments)
			cosAngle, sinAngle := det.Cos(angle), det.Sin(angle)
			geometry.Positions = append(geometry.Positions,
				float64(profile.radius*cosAngle), profile.height, float64(profile.radius*sinAngle),
			)
			geometry.Normals = append(geometry.Normals,
				float64(profile.normalR*cosAngle), profile.normalY, float64(profile.normalR*sinAngle),
			)
			geometry.UVs = append(geometry.UVs,
				float64(segment)/float64(angularSegments), (profile.radius+profile.height)/uvDenominator,
			)
		}
	}
	for profileIndex := 0; profileIndex < len(profiles)-1; profileIndex++ {
		for segment := 0; segment < angularSegments; segment++ {
			next := (segment + 1) % angularSegments
			a := profileIndex*angularSegments + segment
			b := (profileIndex+1)*angularSegments + segment
			c := profileIndex*angularSegments + next
			d := (profileIndex+1)*angularSegments + next
			// Profile × azimuth ordering gives outward-facing (interior-side)
			// normals for a floor that is viewed from inside the sweep.
			geometry.Indices = append(geometry.Indices, a, c, b, c, d, b)
		}
	}
	return geometry
}

func positiveFinite(v float64) bool {
	return cycloramaFinite(v) && v > 0
}

func cycloramaFinite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

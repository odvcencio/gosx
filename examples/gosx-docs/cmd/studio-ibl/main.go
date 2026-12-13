// Command studio-ibl bakes the deformable demo's neutral studio IBL.
//
// It is intentionally standalone: run it from the GoSX repository root with
// no arguments and it writes the radiance cube, the irradiance cube and the
// scene.EnvironmentIBL descriptor (studio_ibl.json) that the demo embeds.
// The shared BRDF LUT is reused, not regenerated.
package main

import (
	"encoding/json"
	"fmt"
	"log"
	"math"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/render/bundle/ktx2"
	"m31labs.dev/gosx/scene"
)

const (
	radianceSize   = 64
	irradianceSize = 16
	brdfLUTSize    = 64
	prefilterRuns  = 256
	featherDeg     = 2.0

	uriPrefix = "/env/deformables/studio"
	brdfLUT   = "/env/blackglass-beach/golden-hour.brdf-lut.ktx2"
	source    = "analytic-studio:softbox"
)

// softbox is one rectangular area light on the directional field: a centre
// direction, angular width/height in degrees, and linear RGB radiance.
type softbox struct {
	centre   ibl.Vec3
	u, v     ibl.Vec3 // tangent basis at centre
	halfW    float64  // degrees
	halfH    float64  // degrees
	radiance [3]float64
}

func newSoftbox(centre ibl.Vec3, widthDeg, heightDeg float64, radiance [3]float64) softbox {
	c := normalize(centre)
	// Build an orthonormal tangent basis: u is as horizontal as possible.
	up := ibl.Vec3{Y: 1}
	if math.Abs(c.Y) > 0.9 {
		up = ibl.Vec3{X: 1}
	}
	u := normalize(cross(up, c))
	v := cross(c, u)
	return softbox{centre: c, u: u, v: v, halfW: widthDeg / 2, halfH: heightDeg / 2, radiance: radiance}
}

func (s softbox) add(d ibl.Vec3, out *[3]float64) {
	denom := dot(d, s.centre)
	if denom <= 0 {
		return
	}
	// Tangent-plane ratios: tan of the angle from centre along each axis.
	x := dot(d, s.u) / denom
	y := dot(d, s.v) / denom
	ax := axisWeight(math.Atan(math.Abs(x))*180/math.Pi, s.halfW)
	ay := axisWeight(math.Atan(math.Abs(y))*180/math.Pi, s.halfH)
	w := ax * ay
	for i := range out {
		out[i] += w * s.radiance[i]
	}
}

// axisWeight is 1 inside the rectangle, 0 outside, feathered over ~2 degrees
// centred on the edge.
func axisWeight(angleDeg, halfDeg float64) float64 {
	return 1 - smoothstep(halfDeg-featherDeg, halfDeg+featherDeg, angleDeg)
}

var softboxes = []softbox{
	// Large warm key softbox, high camera-left-ish.
	newSoftbox(ibl.Vec3{X: -0.55, Y: 0.75, Z: 0.50}, 58, 35, scale([3]float64{1.0, 0.82, 0.62}, 5.2)),
	// Narrow vertical cool strip, back-right: rim and edge definition.
	newSoftbox(ibl.Vec3{X: 0.45, Y: 0.32, Z: -0.84}, 9, 70, scale([3]float64{0.62, 0.78, 1.0}, 3.8)),
	// Narrow soft neutral frontal strip: a clean highlight on chrome.
	newSoftbox(ibl.Vec3{X: 0.72, Y: 0.16, Z: 0.68}, 12, 54, scale([3]float64{1.0, 1.0, 1.0}, 3.0)),
}

// studioRadiance is the analytic directional field: a dim neutral gradient
// room (bright ceiling, dark floor, darker negative-X side) plus the
// softboxes above.
func studioRadiance(d ibl.Vec3) (float64, float64, float64) {
	t := smoothstep(-1, 1, d.Y)
	grey := 0.035 + (0.11-0.035)*t
	// Negative fill side: blend toward .012 on the dark (-X) side.
	dark := smoothstep(0.15, -0.75, d.X)
	grey += (0.012 - grey) * dark * 0.8
	out := [3]float64{grey, grey, grey}
	for _, s := range softboxes {
		s.add(d, &out)
	}
	return out[0], out[1], out[2]
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	cube := ibl.CubeFromRadiance(radianceSize, studioRadiance)
	chain := ibl.Prefilter(cube, ibl.PrefilterOptions{Samples: prefilterRuns, MipSelect: true})
	shSource := cube
	for _, level := range ibl.BuildChain(cube) {
		if level.Size <= 32 {
			shSource = level
			break
		}
	}
	sh := ibl.ProjectSH(shSource)
	irradiance := ibl.IrradianceCube(sh, irradianceSize)
	roughness := make([]float64, len(chain))
	for level := range chain {
		roughness[level] = ibl.RoughnessForLevel(level, len(chain))
	}
	radianceBytes, err := ibl.EncodeCubeKTX2Options(chain, map[string]string{
		"GoSXiblModel": ibl.BRDFModel, "GoSXiblRole": "environment-radiance", "GoSXColorSpace": "linear", "GoSXiblSource": source,
	}, ktx2.SupercompressionZlib)
	if err != nil {
		return fmt.Errorf("encode radiance: %w", err)
	}
	irradianceBytes, err := ibl.EncodeCubeKTX2Options(ibl.Chain{irradiance}, map[string]string{
		"GoSXiblModel": "lambert-sh9", "GoSXiblRole": "environment-irradiance", "GoSXColorSpace": "linear", "GoSXiblSource": source,
	}, ktx2.SupercompressionZlib)
	if err != nil {
		return fmt.Errorf("encode irradiance: %w", err)
	}
	harmonics := make([][3]float64, len(sh))
	for i, c := range sh {
		// Six decimals keep the absolute lighting error below 0.5e-6 while
		// avoiding float64 serialization noise in every scene's props.
		harmonics[i] = [3]float64{math.Round(c.X*1e6) / 1e6, math.Round(c.Y*1e6) / 1e6, math.Round(c.Z*1e6) / 1e6}
	}
	env := scene.EnvironmentIBL{
		SchemaVersion: 1, Source: source, BRDFModel: ibl.BRDFModel, RoughnessPerLevel: roughness, SphericalHarmonics: harmonics,
		Radiance:   scene.TextureDescriptor{URI: uriPrefix + ".ibl.ktx2", Role: "environment-radiance", ColorSpace: "linear", Channels: "rgba", View: "cube", Format: "rgba16f", MipLevels: len(chain), Width: radianceSize, Height: radianceSize, Faces: 6},
		Irradiance: scene.TextureDescriptor{URI: uriPrefix + ".irradiance.ktx2", Role: "environment-irradiance", ColorSpace: "linear", Channels: "rgba", View: "cube", Format: "rgba16f", MipLevels: 1, Width: irradianceSize, Height: irradianceSize, Faces: 6},
		BRDFLUT:    scene.TextureDescriptor{URI: brdfLUT, Role: "brdf-lut", ColorSpace: "linear", Channels: "rg", View: "2d", Format: "rg16f", MipLevels: 1, Width: brdfLUTSize, Height: brdfLUTSize, Faces: 1},
	}
	if problems := scene.ValidateEnvironmentIBL(env, "studio-ibl"); len(problems) != 0 {
		return fmt.Errorf("validate environment IBL: %v", problems)
	}
	envJSON, err := json.MarshalIndent(env, "", "\t")
	if err != nil {
		return fmt.Errorf("marshal descriptor: %w", err)
	}
	envJSON = append(envJSON, '\n')

	radiancePath := filepath.Join("examples", "gosx-docs", "public", "env", "deformables", "studio.ibl.ktx2")
	irradiancePath := filepath.Join("examples", "gosx-docs", "public", "env", "deformables", "studio.irradiance.ktx2")
	descriptorPath := filepath.Join("examples", "gosx-docs", "app", "demos", "deformable", "studio_ibl.json")
	for path, data := range map[string][]byte{
		radiancePath:   radianceBytes,
		irradiancePath: irradianceBytes,
		descriptorPath: envJSON,
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return fmt.Errorf("create %s: %w", filepath.Dir(path), err)
		}
		if err := os.WriteFile(path, data, 0o644); err != nil {
			return fmt.Errorf("write %s: %w", path, err)
		}
	}
	return nil
}

func scale(c [3]float64, s float64) [3]float64 {
	return [3]float64{c[0] * s, c[1] * s, c[2] * s}
}

func dot(a, b ibl.Vec3) float64 { return a.X*b.X + a.Y*b.Y + a.Z*b.Z }

func cross(a, b ibl.Vec3) ibl.Vec3 {
	return ibl.Vec3{X: a.Y*b.Z - a.Z*b.Y, Y: a.Z*b.X - a.X*b.Z, Z: a.X*b.Y - a.Y*b.X}
}

func normalize(v ibl.Vec3) ibl.Vec3 {
	n := math.Hypot(v.X, math.Hypot(v.Y, v.Z))
	if n == 0 {
		return v
	}
	return ibl.Vec3{X: v.X / n, Y: v.Y / n, Z: v.Z / n}
}

func smoothstep(e0, e1, x float64) float64 {
	t := math.Max(0, math.Min(1, (x-e0)/(e1-e0)))
	return t * t * (3 - 2*t)
}

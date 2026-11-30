package main

import (
	"fmt"
	"math"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/examples/gosx-docs/app/demos/scene3d-bench/museumlighting"
	"m31labs.dev/gosx/render/bundle/ktx2"
	"m31labs.dev/gosx/scene"
)

func buildLightingProbes(output string) error {
	probes := museumlighting.Probes("")
	write := func(uri string, data []byte, err error) error {
		if err != nil {
			return fmt.Errorf("%s: %w", uri, err)
		}
		fmt.Printf("%s: %d bytes\n", uri, len(data))
		return os.WriteFile(filepath.Join(output, uri), data, 0644)
	}
	for _, probe := range probes {
		source := ibl.NewCube(museumlighting.RadianceSize)
		for face := range source.Faces {
			for y := range source.Size {
				for x := range source.Size {
					source.Set(face, x, y, roomRadiance(probe.Position, *probe.Projection, ibl.FaceDirection(face, x, y, source.Size)))
				}
			}
		}
		radiance := ibl.Prefilter(source, ibl.PrefilterOptions{Samples: 128, MipSelect: true})
		irradiance := ibl.IrradianceCube(ibl.ProjectSH(source), museumlighting.IrradianceSize)
		data, err := ibl.EncodeCubeKTX2Options(radiance, probeMetadata(ibl.ProductRoleRadiance, ibl.BRDFModel), ktx2.SupercompressionZlib)
		if err := write(probe.IBL.Radiance.URI, data, err); err != nil {
			return err
		}
		data, err = ibl.EncodeCubeKTX2Options(ibl.Chain{irradiance}, probeMetadata(ibl.ProductRoleIrradiance, "lambert-sh9"), ktx2.SupercompressionZlib)
		if err := write(probe.IBL.Irradiance.URI, data, err); err != nil {
			return err
		}
	}
	data, err := ibl.EncodeBRDFLUTKTX2(ibl.GenerateBRDFLUT(museumlighting.LUTSize, 512), probeMetadata(ibl.ProductRoleBRDFLUT, ibl.BRDFModel))
	return write(probes[0].IBL.BRDFLUT.URI, data, err)
}

func probeMetadata(role ibl.ProductRole, model string) map[string]string {
	return map[string]string{"GoSXiblRole": string(role), "GoSXColorSpace": "linear", "GoSXiblModel": model}
}

// roomRadiance ray casts the static lighting proxy. Surface colours are linear
// outgoing radiance from the walls and floor. The two openings sample sky or
// reflected terrain, without a second sun disc or a duplicate analytic light.
func roomRadiance(origin scene.Vector3, room scene.ProbeBounds, ray ibl.Vec3) ibl.Vec3 {
	position := [3]float64{origin.X, origin.Y, origin.Z}
	direction := [3]float64{ray.X, ray.Y, ray.Z}
	low := [3]float64{room.Min.X, room.Min.Y, room.Min.Z}
	high := [3]float64{room.Max.X, room.Max.Y, room.Max.Z}
	axis, travel := 0, math.Inf(1)
	for i, d := range direction {
		if math.Abs(d) < 1e-9 {
			continue
		}
		plane := low[i]
		if d > 0 {
			plane = high[i]
		}
		if distance := (plane - position[i]) / d; distance < travel {
			axis, travel = i, distance
		}
	}
	x, y, z := origin.X+travel*ray.X, origin.Y+travel*ray.Y, origin.Z+travel*ray.Z
	if ray.Y > 0 {
		lamp := (4.89 - origin.Y) / ray.Y
		if lamp < travel && math.Abs(origin.X+lamp*ray.X-.3) < 1.18 && math.Abs(origin.Z+lamp*ray.Z+8.92) < .09 {
			return ibl.Vec3{X: 3.2, Y: 2.38, Z: 1.48}
		}
	}
	if axis == 1 && ray.Y > 0 && math.Abs(x) < 1.18 && z > -5 && z < -3.30 {
		return ibl.Vec3{X: 2.0, Y: 2.65, Z: 3.35}
	}
	if axis == 2 && ray.Z > 0 && math.Abs(x) < 1.40 && y < 3.58 {
		if ray.Y < .07 {
			return ibl.Vec3{X: 1.08, Y: .61, Z: .31}
		}
		return ibl.Vec3{X: 1.16, Y: 1.65, Z: 2.10}
	}
	// The lit side of the gallery receives warm sandstone bounce. The plaster
	// and its ceiling pick up the cooler roof opening. Rear ribs vary reflectance.
	skyBounce := math.Max(0, 1-math.Abs(z+4.15)*.17)
	switch {
	case axis == 0 && ray.X > 0:
		return ibl.Vec3{X: .38 + .23*skyBounce, Y: .20 + .09*skyBounce, Z: .091 + .042*skyBounce}
	case axis == 0:
		return ibl.Vec3{X: .20 + .15*skyBounce, Y: .235 + .19*skyBounce, Z: .29 + .24*skyBounce}
	case axis == 1 && ray.Y < 0:
		return ibl.Vec3{X: .29 + .32*skyBounce, Y: .19 + .22*skyBounce, Z: .12 + .12*skyBounce}
	case axis == 1:
		return ibl.Vec3{X: .25 + .10*skyBounce, Y: .27 + .13*skyBounce, Z: .33 + .15*skyBounce}
	case ray.Z < 0:
		rib := .5 + .5*math.Cos((x+5.52)*2*math.Pi/.78)
		return ibl.Vec3{X: .12 + rib*.14, Y: .093 + rib*.083, Z: .073 + rib*.046}
	default:
		return ibl.Vec3{X: .25, Y: .185, Z: .143}
	}
}

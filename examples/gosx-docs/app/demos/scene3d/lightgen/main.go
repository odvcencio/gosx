// Command lightgen bakes the studio's procedural softboxes into GoSX IBL products.
package main

import (
	"encoding/json"
	"log"
	"math"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/assetpipe/ibl"
)

const publicPath = "/env/deformable/"

type panel struct {
	direction  ibl.Vec3
	brightness ibl.Vec3
	focus      float64
}

var panels = []panel{
	{ibl.Vec3{X: -0.46, Y: 0.70, Z: 0.54}, ibl.Vec3{X: 4.1, Y: 3.45, Z: 2.85}, 16},
	{ibl.Vec3{X: 0.77, Y: 0.31, Z: -0.56}, ibl.Vec3{X: 0.42, Y: 1.45, Z: 3.50}, 27},
	{ibl.Vec3{X: -0.14, Y: 0.12, Z: -0.98}, ibl.Vec3{X: 1.18, Y: 0.53, Z: 0.30}, 19},
}

func radiance(direction ibl.Vec3) ibl.Vec3 {
	bounce := 0.07 * math.Max(-direction.Y, 0)
	color := ibl.Vec3{X: 0.028 + bounce, Y: 0.034 + bounce, Z: 0.051 + bounce}
	for _, source := range panels {
		d := source.direction
		dot := (d.X*direction.X + d.Y*direction.Y + d.Z*direction.Z) / math.Sqrt(d.X*d.X+d.Y*d.Y+d.Z*d.Z)
		weight := math.Pow(math.Max(0, dot), source.focus)
		color.X += weight * source.brightness.X
		color.Y += weight * source.brightness.Y
		color.Z += weight * source.brightness.Z
	}
	return color
}

func main() {
	const lutSize = 64
	const target = "../../../public/env/deformable"
	opts := ibl.DefaultProbeBakeOptions()
	opts.IrradianceSize = 16
	baked, err := ibl.BakeProbeFunc(32, radiance, opts)
	if err != nil {
		log.Fatal(err)
	}
	lut, err := ibl.BakeBRDFLUT(lutSize, 256)
	if err != nil {
		log.Fatal(err)
	}
	if err := os.MkdirAll(target, 0755); err != nil {
		log.Fatal(err)
	}
	write(filepath.Join(target, "radiance.ktx2"), baked.RadianceKTX2)
	write(filepath.Join(target, "irradiance.ktx2"), baked.IrradianceKTX2)
	write(filepath.Join(target, "brdf.ktx2"), lut)
	descriptor := baked.Descriptor("GoSX Geometry Zoo softboxes", publicPath+"radiance.ktx2", publicPath+"irradiance.ktx2", publicPath+"brdf.ktx2", lutSize)
	data, err := json.MarshalIndent(descriptor, "", "  ")
	if err != nil {
		log.Fatal(err)
	}
	write("deformable-lighting.json", append(data, '\n'))
}

func write(path string, data []byte) {
	if err := os.WriteFile(path, data, 0644); err != nil {
		log.Fatal(err)
	}
}

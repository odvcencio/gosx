// Package museumlighting shares the capture geometry between the scene and its bake.
package museumlighting

import (
	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/scene"
)

const (
	RadianceSize   = 64
	IrradianceSize = 16
	LUTSize        = 64
)

// Probes positions the entrance and exhibit captures in the same proxy room.
func Probes(prefix string) []scene.EnvironmentProbe {
	room := scene.ProbeBounds{Min: scene.Vec3(-6.72, -.012, -13.76), Max: scene.Vec3(6.72, 5.30, -.25)}
	return []scene.EnvironmentProbe{
		{
			ID: "museum-entry", Position: scene.Vec3(0, 2.15, -2.85), Projection: &room, BlendDistance: .32,
			Influence: scene.ProbeBounds{Min: scene.Vec3(-7, -.36, -7.0), Max: scene.Vec3(7, 5.59, -.26)},
			IBL:       products(prefix, "museum-entry"),
		},
		{
			ID: "museum-exhibit", Position: scene.Vec3(.65, 2.55, -9.55), Projection: &room, BlendDistance: .35,
			Influence: scene.ProbeBounds{Min: scene.Vec3(-7, -.38, -14.00), Max: scene.Vec3(7, 5.64, -5.85)},
			IBL:       products(prefix, "museum-exhibit"),
		},
	}
}

func products(prefix, name string) scene.EnvironmentIBL {
	const levels = 7 // 64 to 1, one roughness per mip level.
	var roughness []float64
	for level := range levels {
		roughness = append(roughness, ibl.RoughnessForLevel(level, levels))
	}
	return scene.EnvironmentIBL{
		SchemaVersion: ibl.DescriptorSchemaVersion, BRDFModel: ibl.BRDFModel, RoughnessPerLevel: roughness,
		Radiance:   scene.TextureDescriptor{URI: prefix + name + "-radiance.ktx2", Format: "rgba16f", MipLevels: levels, Width: RadianceSize, Height: RadianceSize, Faces: 6},
		Irradiance: scene.TextureDescriptor{URI: prefix + name + "-irradiance.ktx2", Format: "rgba16f", MipLevels: 1, Width: IrradianceSize, Height: IrradianceSize, Faces: 6},
		BRDFLUT:    scene.TextureDescriptor{URI: prefix + "museum-brdf.ktx2", Format: "rg16f", MipLevels: 1, Width: LUTSize, Height: LUTSize, Faces: 1},
	}
}

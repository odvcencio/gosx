package ibl

import (
	"fmt"

	"m31labs.dev/gosx/render/bundle/ktx2"
)

// ProbeBakeOptions configures baking specular radiance, diffuse irradiance,
// and spherical harmonics for one environment cube or probe.
type ProbeBakeOptions struct {
	IrradianceSize   int                   // edge length of diffuse irradiance cube (default 32)
	Samples          int                   // GGX importance samples per texel (default DefaultPrefilterSamples)
	DisableMipSelect bool                  // disable filtered mip importance sampling during GGX prefilter
	Supercompression ktx2.Supercompression // payload supercompression (zero keeps Zlib via DefaultProbeBakeOptions; set explicitly if needed)
	BRDFModel        string                // metadata model tag (default BRDFModel)
}

// DefaultProbeBakeOptions returns the standard production probe baking settings.
func DefaultProbeBakeOptions() ProbeBakeOptions {
	return ProbeBakeOptions{
		IrradianceSize:   32,
		Samples:          128,
		Supercompression: ktx2.SupercompressionZlib,
		BRDFModel:        BRDFModel,
	}
}

// BakedProbe holds the KTX2 containers and metadata emitted when baking an
// environment or probe cubemap.
type BakedProbe struct {
	RadianceKTX2       []byte
	IrradianceKTX2     []byte
	RadianceSize       int
	IrradianceSize     int
	RadianceMipLevels  int
	RoughnessPerLevel  []float64
	SphericalHarmonics [9][3]float64
}

func probeMetadata(role ProductRole, model string) map[string]string {
	return map[string]string{
		"GoSXiblRole":    string(role),
		"GoSXColorSpace": "linear",
		"GoSXiblModel":   model,
	}
}

// BakeProbeCube prefilters source into a specular GGX mip chain and a SH9
// diffuse irradiance cubemap, returning both as KTX2 containers.
func BakeProbeCube(source *Cube, opts ProbeBakeOptions) (BakedProbe, error) {
	if source == nil || source.Size <= 0 {
		return BakedProbe{}, fmt.Errorf("ibl: non-empty source cubemap is required")
	}
	irrSize := opts.IrradianceSize
	if irrSize <= 0 {
		irrSize = 32
	}
	samples := opts.Samples
	if samples <= 0 {
		samples = DefaultPrefilterSamples
	}
	model := opts.BRDFModel
	if model == "" {
		model = BRDFModel
	}

	radiance := Prefilter(source, PrefilterOptions{
		Samples:   samples,
		MipSelect: !opts.DisableMipSelect,
	})
	sh := ProjectSH(source)
	irradiance := IrradianceCube(sh, irrSize)

	radBytes, err := EncodeCubeKTX2Options(radiance, probeMetadata(ProductRoleRadiance, model), opts.Supercompression)
	if err != nil {
		return BakedProbe{}, fmt.Errorf("encode radiance cube: %w", err)
	}
	irrBytes, err := EncodeCubeKTX2Options(Chain{irradiance}, probeMetadata(ProductRoleIrradiance, "lambert-sh9"), opts.Supercompression)
	if err != nil {
		return BakedProbe{}, fmt.Errorf("encode irradiance cube: %w", err)
	}

	roughness := make([]float64, len(radiance))
	for level := range radiance {
		roughness[level] = RoughnessForLevel(level, len(radiance))
	}
	var shOut [9][3]float64
	for i, coeff := range sh {
		shOut[i] = [3]float64{coeff.X, coeff.Y, coeff.Z}
	}

	return BakedProbe{
		RadianceKTX2:       radBytes,
		IrradianceKTX2:     irrBytes,
		RadianceSize:       source.Size,
		IrradianceSize:     irrSize,
		RadianceMipLevels:  len(radiance),
		RoughnessPerLevel:  roughness,
		SphericalHarmonics: shOut,
	}, nil
}

// BakeProbeFunc evaluates an environment direction sampler across a cubemap of
// edge size radianceSize and bakes both IBL cubemap KTX2 products.
func BakeProbeFunc(radianceSize int, eval func(dir Vec3) Vec3, opts ProbeBakeOptions) (BakedProbe, error) {
	if radianceSize <= 0 {
		return BakedProbe{}, fmt.Errorf("ibl: radianceSize must be positive, got %d", radianceSize)
	}
	if eval == nil {
		return BakedProbe{}, fmt.Errorf("ibl: direction evaluator is required")
	}
	source := NewCube(radianceSize)
	for face := range source.Faces {
		for y := range source.Size {
			for x := range source.Size {
				source.Set(face, x, y, eval(FaceDirection(face, x, y, source.Size)))
			}
		}
	}
	return BakeProbeCube(source, opts)
}

// BakeBRDFLUT generates and encodes the scene-independent split-sum BRDF LUT as
// an RG16F KTX2 container.
func BakeBRDFLUT(size, samples int) ([]byte, error) {
	if size <= 0 {
		size = DefaultBRDFLUTSize
	}
	if samples <= 0 {
		samples = DefaultBRDFSamples
	}
	return EncodeBRDFLUTKTX2(GenerateBRDFLUT(size, samples), probeMetadata(ProductRoleBRDFLUT, BRDFModel))
}

// Descriptor builds an EnvironmentDescriptor referencing the URIs written for
// this baked probe alongside the shared BRDF LUT.
func (b BakedProbe) Descriptor(source, radianceURI, irradianceURI, brdfURI string, lutSize int) EnvironmentDescriptor {
	if lutSize <= 0 {
		lutSize = DefaultBRDFLUTSize
	}
	sh := make([][3]float64, len(b.SphericalHarmonics))
	copy(sh, b.SphericalHarmonics[:])
	return EnvironmentDescriptor{
		SchemaVersion: DescriptorSchemaVersion,
		Source:        source,
		Radiance: ProductDescriptor{
			URI:        radianceURI,
			Role:       ProductRoleRadiance,
			ColorSpace: "linear",
			Channels:   "rgba",
			View:       "cube",
			Format:     "rgba16float",
			MipLevels:  b.RadianceMipLevels,
			Width:      b.RadianceSize,
			Height:     b.RadianceSize,
			Faces:      6,
		},
		Irradiance: ProductDescriptor{
			URI:        irradianceURI,
			Role:       ProductRoleIrradiance,
			ColorSpace: "linear",
			Channels:   "rgba",
			View:       "cube",
			Format:     "rgba16float",
			MipLevels:  1,
			Width:      b.IrradianceSize,
			Height:     b.IrradianceSize,
			Faces:      6,
		},
		BRDFLUT: ProductDescriptor{
			URI:        brdfURI,
			Role:       ProductRoleBRDFLUT,
			ColorSpace: "linear",
			Channels:   "rg",
			View:       "2d",
			Format:     "rg16float",
			MipLevels:  1,
			Width:      lutSize,
			Height:     lutSize,
			Faces:      1,
		},
		BRDFModel:          BRDFModel,
		RoughnessPerLevel:  append([]float64(nil), b.RoughnessPerLevel...),
		SphericalHarmonics: sh,
	}
}

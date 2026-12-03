package ibl

import (
	"testing"

	"m31labs.dev/gosx/render/bundle/ktx2"
)

func TestBakeProbeFuncAndDescriptor(t *testing.T) {
	opts := DefaultProbeBakeOptions()
	opts.IrradianceSize = 8
	opts.Samples = 16

	baked, err := BakeProbeFunc(16, func(dir Vec3) Vec3 {
		return Vec3{X: 0.4 + 0.2*dir.X, Y: 0.6 + 0.2*dir.Y, Z: 0.8 + 0.2*dir.Z}
	}, opts)
	if err != nil {
		t.Fatalf("BakeProbeFunc failed: %v", err)
	}
	if baked.RadianceSize != 16 || baked.IrradianceSize != 8 || baked.RadianceMipLevels < 2 {
		t.Fatalf("unexpected baked dimensions: %+v", baked)
	}
	if len(baked.RoughnessPerLevel) != baked.RadianceMipLevels {
		t.Fatalf("RoughnessPerLevel length %d != mips %d", len(baked.RoughnessPerLevel), baked.RadianceMipLevels)
	}

	radKV, err := ktx2.KeyValues(baked.RadianceKTX2)
	if err != nil {
		t.Fatalf("KeyValues radiance: %v", err)
	}
	if radKV["GoSXiblRole"] != string(ProductRoleRadiance) || radKV["GoSXiblModel"] != BRDFModel {
		t.Fatalf("unexpected radiance metadata: %+v", radKV)
	}
	irrKV, err := ktx2.KeyValues(baked.IrradianceKTX2)
	if err != nil {
		t.Fatalf("KeyValues irradiance: %v", err)
	}
	if irrKV["GoSXiblRole"] != string(ProductRoleIrradiance) || irrKV["GoSXiblModel"] != "lambert-sh9" {
		t.Fatalf("unexpected irradiance metadata: %+v", irrKV)
	}

	lut, err := BakeBRDFLUT(16, 16)
	if err != nil {
		t.Fatalf("BakeBRDFLUT failed: %v", err)
	}
	lutKV, err := ktx2.KeyValues(lut)
	if err != nil {
		t.Fatalf("KeyValues brdfLUT: %v", err)
	}
	if lutKV["GoSXiblRole"] != string(ProductRoleBRDFLUT) {
		t.Fatalf("unexpected LUT role: %+v", lutKV)
	}

	desc := baked.Descriptor("room-probe", "/ibl/rad.ktx2", "/ibl/irr.ktx2", "/ibl/lut.ktx2", 16)
	if desc.Radiance.URI != "/ibl/rad.ktx2" || desc.Irradiance.MipLevels != 1 || desc.BRDFLUT.Width != 16 || len(desc.SphericalHarmonics) != 9 {
		t.Fatalf("unexpected EnvironmentDescriptor: %+v", desc)
	}
}

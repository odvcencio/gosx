package game

import (
	"testing"

	"m31labs.dev/gosx/assetpipe/variantsel"
	"m31labs.dev/gosx/scene/capability"
)

func TestLoadVariantManifestAndSelectAssetVariantForCaps(t *testing.T) {
	raw := []byte(`{
		"schemaVersion": 2,
		"generator": "gosx assetpipe",
		"vocabulary": ["container:ktx2", "device-feature:texture-compression-bc", "texture-format:bc7-rgba-unorm-srgb", "texture-format:rgba8unorm-srgb"],
		"assets": [
			{
				"path": "albedo.png",
				"kind": "texture",
				"metadataUri": "albedo.textures.json",
				"variants": [
					{
						"uri": "albedo.high.bc7-rgba-unorm-srgb.ktx2",
						"kind": "texture",
						"role": "albedo",
						"colorSpace": "srgb",
						"format": "bc7-rgba-unorm-srgb",
						"mipLevels": 4,
						"quality": "high",
						"compression": "ktx2-bc7-rgba-unorm-srgb-zlib",
						"requiredCapabilities": ["container:ktx2", "device-feature:texture-compression-bc", "texture-format:bc7-rgba-unorm-srgb"]
					},
					{
						"uri": "albedo.high.rgba8unorm-srgb.ktx2",
						"kind": "texture",
						"role": "albedo",
						"colorSpace": "srgb",
						"format": "rgba8unorm-srgb",
						"mipLevels": 4,
						"quality": "high",
						"compression": "ktx2-rgba8unorm-srgb-zlib",
						"requiredCapabilities": ["container:ktx2", "texture-format:rgba8unorm-srgb"]
					}
				]
			}
		]
	}`)

	refs, err := LoadVariantManifest(raw)
	if err != nil {
		t.Fatalf("LoadVariantManifest failed: %v", err)
	}
	if len(refs) != 1 || refs[0].Kind != AssetTexture || len(refs[0].Variants) != 2 {
		t.Fatalf("unexpected loaded refs: %+v", refs)
	}

	baseCaps := variantsel.FromBackendCaps(capability.BackendCaps{
		Capable: []capability.Backend{capability.BackendWebGPU, capability.BackendWebGL},
	})
	fallback := SelectAssetVariantForCaps(refs[0], baseCaps)
	if fallback.URI != "albedo.high.rgba8unorm-srgb.ktx2" {
		t.Fatalf("expected uncompressed fallback without BC support, got %q", fallback.URI)
	}

	bcCaps := variantsel.FromBackendCaps(capability.BackendCaps{
		Capable: []capability.Backend{capability.BackendWebGPU, capability.BackendWebGL},
	})
	for _, tok := range variantsel.FromDeviceEvidence(capability.BackendWebGPU, []string{"texture-compression-bc"}).Sorted() {
		bcCaps.Add(variantsel.Token(tok))
	}
	chosenBC := SelectAssetVariantForCaps(refs[0], bcCaps)
	if chosenBC.URI != "albedo.high.bc7-rgba-unorm-srgb.ktx2" {
		t.Fatalf("expected BC7 variant with texture-compression-bc evidence, got %q", chosenBC.URI)
	}
}

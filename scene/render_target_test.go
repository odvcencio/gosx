package scene

import (
	"strings"
	"testing"
)

func TestRenderTargetValidationAndNormalization(t *testing.T) {
	t.Parallel()

	rt := RenderTargetDesc{
		Name:   "gbuffer-albedo",
		Format: RenderTargetFormatRGBA16Float,
		Scale:  1.0,
	}
	norm, err := rt.Normalized()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if norm.Kind != RenderTargetKindColor || norm.Dimension != RenderTargetDimension2D {
		t.Fatalf("unexpected normalized kind/dimension: %s / %s", norm.Kind, norm.Dimension)
	}
	if norm.Lifetime != RenderTargetLifetimeTransient || norm.SampleCount != 1 || norm.MipLevelCount != 1 {
		t.Fatalf("unexpected defaults: lifetime=%s samples=%d mips=%d", norm.Lifetime, norm.SampleCount, norm.MipLevelCount)
	}
	w, h, d := norm.ResolveDimensions(1920, 1080)
	if w != 1920 || h != 1080 || d != 1 {
		t.Fatalf("unexpected resolved dimensions: %dx%dx%d", w, h, d)
	}

	msaa := RenderTargetDesc{
		Name:        "msaa-color",
		Kind:        RenderTargetKindColor,
		Format:      RenderTargetFormatRGBA8Unorm,
		Width:       1280,
		Height:      720,
		SampleCount: 4,
	}
	if err := msaa.Validate(); err != nil {
		t.Fatalf("valid MSAA target failed: %v", err)
	}

	mipTarget := RenderTargetDesc{
		Name:          "hiz-depth",
		Kind:          RenderTargetKindStorage,
		Format:        RenderTargetFormatR32Float,
		Width:         512,
		Height:        256,
		MipLevelCount: 5,
	}
	if err := mipTarget.Validate(); err != nil {
		t.Fatalf("valid mipmap storage target failed: %v", err)
	}
	if got := EstimateTargetBytes(mipTarget, 512, 256); got <= 512*256*4 {
		t.Fatalf("expected mipmap byte estimate > base level (%d), got %d", 512*256*4, got)
	}
}

func TestRenderTargetValidationRejectsInvalidConfigs(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name   string
		target RenderTargetDesc
		substr string
	}{
		{
			name:   "empty name",
			target: RenderTargetDesc{Format: RenderTargetFormatRGBA8Unorm, Width: 64, Height: 64},
			substr: "empty",
		},
		{
			name:   "color kind with depth format",
			target: RenderTargetDesc{Name: "bad-depth", Kind: RenderTargetKindColor, Format: RenderTargetFormatDepth32Float, Width: 64, Height: 64},
			substr: "depth format",
		},
		{
			name:   "depth kind with color format",
			target: RenderTargetDesc{Name: "bad-color", Kind: RenderTargetKindDepth, Format: RenderTargetFormatRGBA16Float, Width: 64, Height: 64},
			substr: "color format",
		},
		{
			name:   "msaa with mipmaps",
			target: RenderTargetDesc{Name: "msaa-mip", Format: RenderTargetFormatRGBA8Unorm, Width: 128, Height: 128, SampleCount: 4, MipLevelCount: 3},
			substr: "mipLevelCount",
		},
		{
			name:   "msaa with storage binding",
			target: RenderTargetDesc{Name: "msaa-storage", Format: RenderTargetFormatRGBA8Unorm, Width: 128, Height: 128, SampleCount: 4, Usage: []RenderTargetUsage{RenderTargetUsageStorageBinding}},
			substr: "storage-binding",
		},
		{
			name:   "excessive mip levels",
			target: RenderTargetDesc{Name: "too-many-mips", Format: RenderTargetFormatRGBA8Unorm, Width: 64, Height: 64, MipLevelCount: 10},
			substr: "exceeds max",
		},
		{
			name:   "3d render attachment",
			target: RenderTargetDesc{Name: "vol-ra", Kind: RenderTargetKindVolume3D, Format: RenderTargetFormatRGBA16Float, Width: 32, Height: 32, DepthOrArrayLayers: 16, Usage: []RenderTargetUsage{RenderTargetUsageRenderAttachment}},
			substr: "render-attachment",
		},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := tc.target.Validate()
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.substr)
			}
			if !strings.Contains(err.Error(), tc.substr) {
				t.Fatalf("expected error containing %q, got %q", tc.substr, err.Error())
			}
		})
	}
}

func TestRenderTargetAliasKeyDeterminism(t *testing.T) {
	t.Parallel()

	a := RenderTargetDesc{
		Name:   "tmp-a",
		Format: RenderTargetFormatRGBA16Float,
		Scale:  0.5,
		Usage:  []RenderTargetUsage{RenderTargetUsageTextureBinding, RenderTargetUsageRenderAttachment},
	}
	b := RenderTargetDesc{
		Name:   "tmp-b",
		Format: RenderTargetFormatRGBA16Float,
		Scale:  0.5,
		Usage:  []RenderTargetUsage{RenderTargetUsageRenderAttachment, RenderTargetUsageTextureBinding},
	}
	c := RenderTargetDesc{
		Name:   "tmp-c",
		Format: RenderTargetFormatRGBA8Unorm,
		Scale:  0.5,
	}

	ka := a.AliasKey(1280, 720)
	kb := b.AliasKey(1280, 720)
	kc := c.AliasKey(1280, 720)
	if ka == "" || ka != kb {
		t.Fatalf("expected matching alias keys regardless of usage order: %q vs %q", ka, kb)
	}
	if ka == kc {
		t.Fatalf("expected different formats to produce different alias keys: %q", ka)
	}
}

func TestScaledRenderTargetMipLevelsCheckedAtViewport(t *testing.T) {
	t.Parallel()

	desc := RenderTargetDesc{Name: "scaled", Format: RenderTargetFormatRGBA8Unorm, Scale: 1, MipLevelCount: 2}
	if got := EstimateTargetBytes(desc, 1, 1); got != 0 {
		t.Fatalf("EstimateTargetBytes at 1x1 = %d, want 0 for 2 mip levels", got)
	}
	graph := RenderGraph{
		Targets: []RenderTargetDesc{desc},
		Passes: []RenderPassNode{{
			Name:       "pass",
			SideEffect: true,
			Edges:      []ResourceEdge{{Target: "scaled", Access: ResourceAccessWrite}},
		}},
	}
	if _, err := CompileRenderGraph(graph, 1, 1); err == nil {
		t.Fatal("CompileRenderGraph accepted 2 mip levels at 1x1 viewport")
	}
	if _, err := CompileRenderGraph(graph, 2, 2); err != nil {
		t.Fatalf("CompileRenderGraph rejected 2 mip levels at 2x2 viewport: %v", err)
	}
	if got := EstimateTargetBytes(desc, 2, 2); got != 20 {
		t.Fatalf("EstimateTargetBytes at 2x2 = %d, want 20", got)
	}
}

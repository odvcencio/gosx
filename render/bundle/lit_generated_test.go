package bundle

import (
	"crypto/sha256"
	"fmt"
	"os"
	"testing"
)

// Captured from main ee39ee6b3d0d181801de8d35e4d6557caeb2d221 before moving
// the literals. The skinned baseline is skinningWGSL + "\n" + litWGSL after
// the old skinnedLitWGSL signature/transform substitutions. These hashes pin
// the complete bytes, including comments and leading/trailing newlines.
//
// The lit, skinned and shadow hashes then changed once, on purpose, when the
// first real GPU run (e2e TestNativeGPUShaderParity) exposed two native bugs:
// perturbNormal sampled a texture in non-uniform control flow (Chrome rejected
// the module), and shadow depth stayed in GL's -1..1 range (WebGPU clipped
// every caster). Change a hash only with a GPU parity run that proves the change.
//
// They changed a second time for the static shadow layer, which adds two Scene
// uniform members and one more shadow sample to the lit path. The headless CPU
// path and the browser renderers carry the same layer; TestNativeGPUShaderParity
// (e2e) is the GPU run that covers the WGSL.
//
// They changed a third time when the main vertex shaders learned to remap
// OpenGL clip depth into WebGPU's 0..w range at the pass boundary, matching
// what shadow.wgsl already did for cascade depth.
//
// They changed a fourth time when distributionGGX adopted the clamped
// (1.0 - nh * nh) + nh * nh * a2 denominator without the +1e-7 floor that
// crushed glossy peaks, matching browser WebGPU/WebGL2 and validated with naga.
//
// They changed a fifth time when perturbNormal multiplied the bitangent by
// select(-1.0, 1.0, det >= 0.0) so mirrored UVs keep consistent handedness,
// validated with naga.
//
// The native material and depth passes now share base texture alpha,
// opacity and the cutoff at byte 68. The opaque shadow entry point keeps
// the original two-buffer layout. Lit materials also decode ORM, height,
// occlusion and specular maps within the existing uniform footprint.
//
// The lit and skinned hashes then changed when the specular colour map's
// vector select became one select per channel, which Direct3D 12's HLSL
// needs. A scene with that map on every mesh drew byte-identical pictures
// before and after through render/gpu/native, on Mesa's software Vulkan driver
// and not on a hardware GPU.
//
// A ranged light takes its decay inside the range window, as in the browser.
//
// The lit hashes changed again for orthographic cameras: four-tap shadows pick
// the cascade by distance there, because clip W is always one. They changed
// again for fog, which adds one Scene member and one mix after the shading, and for instance
// colors, which travel in unused lanes of the instance record.
func TestGeneratedLitShadersPreserveMainBytes(t *testing.T) {
	for _, shader := range []struct{ file, constant, embedded, hash string }{
		{"lit.wgsl", "litWGSL", litWGSL, "b682d17d1a413ce425e0d0df7163a93cc8a4a56bebdb20c04da2e47a8a66032e"},
		{"lit-skinned.wgsl", "skinnedLitWGSL()", skinnedLitWGSL(), "5ee3aa94f4ef7c90ee3a53f8e5d45f1cdf04b15bd8c638ec16d567e31c3a9451"},
		{"shadow.wgsl", "shadowWGSL", shadowWGSL, "c38871c00209d28e3b290484cc607454af4c08a71f6f44ba80d5ce69817e080d"},
		{"skinning.wgsl", "skinningWGSL / SkinningSource()", SkinningSource(), "ae3033817d6fbe0bf302a6133e512c4a06a34a419ecf4ea098a37f97ac4b633b"},
	} {
		t.Run(shader.file, func(t *testing.T) {
			if got := fmt.Sprintf("%x", sha256.Sum256([]byte(shader.embedded))); got != shader.hash {
				t.Errorf("%s differs from main's %s: SHA-256 %s, want %s", shader.file, shader.constant, got, shader.hash)
			}
			data, err := os.ReadFile(shader.file)
			if err != nil {
				t.Fatal(err)
			}
			if string(data) != shader.embedded {
				t.Fatal("embedded shader differs from the generated file")
			}
		})
	}
}

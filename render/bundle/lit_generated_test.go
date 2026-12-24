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
// colors, which travel in unused lanes of the instance record. Double-sided
// materials, emissive colors and normal map strength added one Material member
// to the lit shaders and a flag test to the masked shadow caster.
//
// They changed for environment images, which add a 2D texture and its sampler to
// the lit group and turn EnvRotation the way the browser does. The "reflected"
// scene of TestNativeGPUShaderParity ran on Chrome's software WebGPU adapter
// and not on a hardware GPU.
//
// The energy factor of rough direct light changed them again. The same ten
// scenes ran on the same software adapter.
//
// Baked image light changed them again: one cube of irradiance and the split-sum
// functions. The "baked" scene joined the ten scenes on that adapter.
//
// Light probes changed them again: seven Scene vectors of spherical harmonics and
// the function that reads them. The "probes" scene joined on that adapter.
func TestGeneratedLitShadersPreserveMainBytes(t *testing.T) {
	for _, shader := range []struct{ file, constant, embedded, hash string }{
		{"lit.wgsl", "litWGSL", litWGSL, "45622442541319b680f88b17420bf41892910c9232330118ecf482dab3c86d85"},
		{"lit-skinned.wgsl", "skinnedLitWGSL()", skinnedLitWGSL(), "e580116b28ec4dbb1539e67e689af380a93c4319f4a73144a634cbfb1104896a"},
		{"shadow.wgsl", "shadowWGSL", shadowWGSL, "cc73e433a85dad7d71839d1ea6fcfd698d8bdd54fc80a2b59fa1b3366cd22374"},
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

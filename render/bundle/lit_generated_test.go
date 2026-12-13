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
func TestGeneratedLitShadersPreserveMainBytes(t *testing.T) {
	for _, shader := range []struct{ file, constant, embedded, hash string }{
		{"lit.wgsl", "litWGSL", litWGSL, "e68701489f079eca7adf5a0d0a8d423c30fbc074a98c708d1dc8d7c4d27bc8ce"},
		{"lit-skinned.wgsl", "skinnedLitWGSL()", skinnedLitWGSL(), "0075853301d865d7cb6b77df77345394f58ff9235e5331483aacb0fa1bd4db80"},
		{"shadow.wgsl", "shadowWGSL", shadowWGSL, "ccdc0bb51598deba5de4d7f16e3518864b7367a2b835a77043a0994a080bd680"},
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

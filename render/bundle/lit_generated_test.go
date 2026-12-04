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
func TestGeneratedLitShadersPreserveMainBytes(t *testing.T) {
	for _, shader := range []struct{ file, constant, embedded, hash string }{
		{"lit.wgsl", "litWGSL", litWGSL, "3858d013b96d1126ff221d96573a528f3278f2a6dc1b4fc7fea3bba83518031c"},
		{"lit-skinned.wgsl", "skinnedLitWGSL()", skinnedLitWGSL(), "27022c49504c479fdcedead80238f5803d3fdf195436967c97a1d265083ebbba"},
		{"shadow.wgsl", "shadowWGSL", shadowWGSL, "2e94a4aa8b9e385363c52fdff6952a1b826854e1e482d25ab66e1d628c580841"},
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

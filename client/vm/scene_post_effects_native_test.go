//go:build !js || !wasm

package vm

import (
	"testing"

	rootengine "m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/scene"
)

// In a js/wasm build PostEffectDiagnostics is an empty stub, because the browser
// draws there. The comparison needs the real one, so this file leaves that build out.

func TestNativePostEffectsMatchTheRenderer(t *testing.T) {
	for _, kind := range []string{scene.PostEffectKindTonemap, scene.PostEffectKindBloom, scene.PostEffectKindVignette, scene.PostEffectKindColorGrade,
		scene.PostEffectKindSSAO, scene.PostEffectKindDOF, scene.PostEffectKindFXAA, scene.PostEffectKindTAA, scene.PostEffectKindSSR, scene.PostEffectKindGTAO,
		scene.PostEffectKindDecals, scene.PostEffectKindContactShadows, scene.PostEffectKindSMAA, scene.PostEffectKindGodRays, scene.PostEffectKindGrain,
		scene.PostEffectKindMotionBlur, scene.PostEffectKindSharpen, scene.PostEffectKindWBOIT} {
		runs := len(bundle.PostEffectDiagnostics(rootengine.RenderBundle{PostEffects: []rootengine.RenderPostEffect{{Kind: kind}}})) == 0
		if got := nativeRenderPostEffectSupported(kind); got != runs {
			t.Errorf("%s: listed as supported %v, the renderer runs it %v", kind, got, runs)
		}
	}
}

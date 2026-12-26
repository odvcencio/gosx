package bundle

import (
	"fmt"
	"math"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// The browser runs the effects of a frame in the order in which the scene lists
// them, and the tone curve is one of them. Effects behind it work on the colors of
// the screen, effects in front of it on light. This file finds that place. The
// present pass applies the curve when no effect comes behind it. Otherwise a pass
// of its own does, and the present pass copies.

// tonePlan is where the tone curve of a frame runs.
type tonePlan struct {
	// light is set when the materials write light. Without it they apply the curve
	// themselves, and every effect works on the colors of the screen.
	light bool
	// authored is set when the curve stands in no list of effects. The background
	// is then passed through the inverse curve, so it shows as authored.
	authored bool
	// whole is set when the scene lists no curve and has one that the materials do
	// not hold, so a pass applies it to the whole picture.
	whole bool
	// at divides PostEffects: the curve comes before the effect with this index.
	at int
	// early is set when an effect that this renderer runs comes behind the curve.
	early bool
	// bloomBehind is set when bloom comes behind the curve.
	bloomBehind bool
}

// postEffectClass sorts the effects that this renderer runs by what the browser
// makes of them when a scene lists no tone curve.
type postEffectClass int

const (
	postEffectSkipped postEffectClass = iota
	postEffectTemporal
	postEffectOnScreen // works on the colors of the screen, or needs light before any background
	postEffectOnLight  // works on light, except before a background near white
	postEffectAuthored // a shader of the scene, which gets light
)

func classifyPostEffect(effect *engine.RenderPostEffect) postEffectClass {
	if nativePostEffectKind(effect.Kind) == "" {
		return postEffectSkipped
	}
	switch strings.ToLower(strings.TrimSpace(effect.Kind)) {
	case "taa":
		return postEffectTemporal
	case "vignette", "colorgrade", "color-grade", "sharpen", "grain", "godrays":
		return postEffectOnScreen
	case "decals":
		if len(effect.Records) > 0 {
			return postEffectOnScreen // they paint light, before any background
		}
	case "ssao", "dof", "ssr", "gtao", "contactshadows", "motionblur":
		return postEffectOnLight
	case "bloom":
		if !strings.EqualFold(strings.TrimSpace(effect.Source), "specular") {
			return postEffectOnLight
		}
	case "custompost":
		if strings.TrimSpace(effect.FragmentWGSL) != "" {
			return postEffectAuthored
		}
	}
	return postEffectSkipped
}

// endsOnScreen reports whether an effect belongs behind the tone curve when it is
// one of the last in the list.
func endsOnScreen(effect *engine.RenderPostEffect) bool {
	switch strings.ToLower(strings.TrimSpace(effect.Kind)) {
	case "fxaa", "smaa", "sharpen", "vignette", "colorgrade", "color-grade", "grain":
		return true
	}
	return false
}

// planTone finds the place of the tone curve. forced is set when a pass outside
// the list of effects needs light.
func planTone(b *engine.RenderBundle, forced bool) tonePlan {
	effects := b.PostEffects
	plan := tonePlan{at: -1}
	runs, shader := false, false
	for i := range effects {
		if plan.at < 0 && isToneMapEffect(effects[i]) {
			plan.at, plan.light = i, true
		}
		class := classifyPostEffect(&effects[i])
		runs = runs || class > postEffectTemporal
		shader = shader || class == postEffectAuthored
	}
	switch {
	case plan.light:
	case shader:
		// The scene's own shader gets light. The curve closes the list.
		plan.at, plan.light = len(effects), true
	default:
		plan.at = len(effects)
		for plan.at > 0 && endsOnScreen(&effects[plan.at-1]) {
			plan.at--
		}
		if hasGlass(b.Materials) || spreadsLight(b) || runs && effectsNeedLight(b, effects[:plan.at]) {
			plan.light, plan.authored = true, true
		} else {
			// The materials hold the usual curves. Another one runs before the effects.
			plan.whole = !materialToneCurve(toneMapModeCode(resolveToneMapConfig(b).mode))
			plan.at, plan.light = 0, forced || plan.whole
		}
	}
	for i := plan.at; plan.light && i < len(effects); i++ {
		switch class := classifyPostEffect(&effects[i]); {
		case class == postEffectTemporal && !plan.early:
			// The history holds light where nothing between the two needs the screen.
			plan.at = i + 1
		case class > postEffectTemporal:
			plan.early = true
			if class == postEffectOnLight && strings.EqualFold(strings.TrimSpace(effects[i].Kind), "bloom") {
				plan.bloomBehind = true
			}
		}
	}
	return plan
}

// effectsNeedLight is the browser's rule for a scene that lists no tone curve.
// Before a background near white the light would be so bright that the edges before
// it lose their antialiasing.
func effectsNeedLight(b *engine.RenderBundle, effects []engine.RenderPostEffect) bool {
	if len(b.InstancedMeshes) == 0 && len(b.Objects) == 0 && len(b.MeshObjects) == 0 && worldOf(b.Environment.World).Sky == nil {
		return false
	}
	onLight := false
	for i := range effects {
		switch classifyPostEffect(&effects[i]) {
		case postEffectOnScreen:
			return true
		case postEffectOnLight:
			onLight = true
		}
	}
	background := parseBackground(b.Background)
	return onLight && (worldOf(b.Environment.World).Sky != nil || max(background.R, background.G, background.B) < 0.9)
}

// withToneCurve puts the pass of the tone curve in its place among the effects, and
// FXAA in front of sharpen and grain.
func (p tonePlan) withToneCurve(effects []nativePostFXEffect, listed []engine.RenderPostEffect) []nativePostFXEffect {
	effects = withEarlyEdges(effects, listed, p)
	if !p.early {
		return effects
	}
	at := 0
	for at < len(effects) && effects[at].order < p.at {
		at++
	}
	out := make([]nativePostFXEffect, 0, len(effects)+1)
	out = append(out, effects[:at]...)
	out = append(out, nativePostFXEffect{kind: nativePostFXToneCurve, order: p.at})
	return append(out, effects[at:]...)
}

// lightOfScreenColor is the light that the tone curve turns into value. The curves
// are those of the present pass.
func lightOfScreenColor(value float64, cfg toneMapConfig) float64 {
	mode := toneMapModeCode(cfg.mode)
	var a, b, c, d, e, toe float64
	switch mode {
	case 0:
		return value / cfg.exposure
	case 1:
		a, b, c, d, e = 2.51, 0.03, 2.43, 0.59, 0.14
	case 2:
		b, c, d, e = 1, 0, 1, 1
	case 3:
		a, b, c, d, e, toe = 6.2, 0.5, 6.2, 1.7, 0.06, 0.004
	default:
		return value
	}
	// (a x² + b x) / (c x² + d x + e) = value, solved without a loss of digits.
	square, linear := a-float64(c*value), b-float64(d*value)
	root := math.Sqrt(max(0, float64(linear*linear)+float64(4*square*e*value)))
	x := float64(2*e*value) / max(1e-6, root+linear)
	return min(max(0, (x+toe)/cfg.exposure), 65504)
}

// backgroundColor is what the main pass clears to.
func (r *Renderer) backgroundColor(b *engine.RenderBundle, plan tonePlan, display [4]float32) gpu.Color {
	background := parseBackground(b.Background)
	cfg := resolveToneMapConfig(b)
	for _, channel := range [...]*float64{&background.R, &background.G, &background.B} {
		if !plan.authored {
			*channel = r.authoredColor(*channel, display)
			continue
		}
		// The filmic curve gives colors of the screen, the others give light.
		if r.srgbColors && toneMapModeCode(cfg.mode) != 3 {
			*channel = linearizeSRGB(*channel)
		}
		*channel = lightOfScreenColor(*channel, cfg)
	}
	return background
}

// toneLayer is the pass that applies the tone curve in front of other effects.
type toneLayer struct {
	tonePipeline gpu.RenderPipeline
	toneUniform  gpu.Buffer
	toneWritten  [12]float32
	toneGroups   [2]gpu.BindGroup   // reads the scene target, or the scratch target
	toneReads    [2]gpu.TextureView // what each group reads
	toneGlow     gpu.TextureView    // the bloom image of the groups
}

// prepareToneCurve builds the pass and writes its numbers.
func (r *Renderer) prepareToneCurve(cfg toneMapConfig, plan tonePlan) error {
	if !plan.early {
		r.destroyToneCurve()
		return nil
	}
	if r.tonePipeline == nil {
		pipeline, err := r.composePipeline("bundle.postfx.toneCurve", r.hdrFormat)
		if err != nil {
			return err
		}
		r.tonePipeline = pipeline
	}
	if r.toneUniform == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: 48, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.postfx.toneCurve.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.toneCurve: %w", err)
		}
		r.toneUniform, r.toneWritten = buffer, [12]float32{}
	}
	if r.toneGlow != r.bloom.viewA {
		r.dropToneGroups()
		r.toneGlow = r.bloom.viewA
	}
	if next := r.composeParams(cfg, !plan.bloomBehind, false); next != r.toneWritten {
		r.toneWritten = next
		r.device.Queue().WriteBuffer(r.toneUniform, 0, float32sToBytes(next[:]))
	}
	return nil
}

// recordToneGlow blurs the bloom of source for the curve pass when bloom comes in
// front of the curve, and returns the bind group of that pass.
func (r *Renderer) recordToneGlow(enc gpu.CommandEncoder, source gpu.TextureView, scratch bool) (gpu.BindGroup, error) {
	index, key := 0, "hdr"
	if scratch {
		index, key = 1, "native"
	}
	if r.toneWritten[1] != 0 {
		if err := r.ensureBrightSource(source, key); err != nil {
			return nil, err
		}
		r.recordBloomPasses(enc)
	}
	if r.toneGroups[index] == nil || r.toneReads[index] != source {
		group, err := r.composeGroup(r.tonePipeline.GetBindGroupLayout(0), source, r.toneUniform, "bundle.postfx.toneCurve.bg")
		if err != nil {
			return nil, err
		}
		if r.toneGroups[index] != nil {
			r.toneGroups[index].Destroy()
		}
		r.toneGroups[index], r.toneReads[index] = group, source
	}
	return r.toneGroups[index], nil
}

func (r *Renderer) dropToneGroups() {
	for i, group := range r.toneGroups {
		if group != nil {
			group.Destroy()
		}
		r.toneGroups[i], r.toneReads[i] = nil, nil
	}
}

func (r *Renderer) destroyToneCurve() {
	r.dropToneGroups()
	if r.toneUniform != nil {
		r.toneUniform.Destroy()
	}
	if r.tonePipeline != nil {
		r.tonePipeline.Destroy()
	}
	r.toneLayer = toneLayer{}
}

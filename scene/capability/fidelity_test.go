package capability

import (
	"fmt"
	"strings"
	"testing"
)

// lobeEvidence ties one fidelity label to renderer source. Like cellEvidence, it
// reads first and decides second, so a label that is raised or lowered without
// the renderer changing fails whichever way it moved.
//
// Three kinds of symbol feed the decision:
//
//   - core:   the lobe exists at all. Any core symbol missing means unsupported.
//   - standIn: a symbol that marks the cheap substitute. Any one present means
//     approximate, even when every full symbol is also present.
//   - full:   a symbol that exists only when the published model is implemented
//     and takes every input the scene API carries. Exact needs a full reading,
//     every full symbol present and no stand-in present.
type lobeEvidence struct {
	t       evidenceT
	lobe    Lobe
	backend Backend

	coreRead, fullRead int
	coreMissing        []string
	standInFound       []string
	fullMissing        []string
}

func lobeEvidenceFor(t evidenceT, lobe Lobe, backend Backend) *lobeEvidence {
	t.Helper()
	return &lobeEvidence{t: t, lobe: lobe, backend: backend}
}

func (e *lobeEvidence) core(path, source string, symbols ...string) *lobeEvidence {
	e.coreRead += len(symbols)
	e.coreMissing = append(e.coreMissing, missingSymbols(path, source, symbols...)...)
	return e
}

func (e *lobeEvidence) standIn(path, source string, symbols ...string) *lobeEvidence {
	for _, symbol := range symbols {
		if strings.Contains(source, symbol) {
			e.standInFound = append(e.standInFound, fmt.Sprintf("%s: %q", path, symbol))
		}
	}
	return e
}

func (e *lobeEvidence) full(path, source string, symbols ...string) *lobeEvidence {
	e.fullRead += len(symbols)
	e.fullMissing = append(e.fullMissing, missingSymbols(path, source, symbols...)...)
	return e
}

// want is the level the renderer source demands.
func (e *lobeEvidence) want() Level {
	switch {
	case len(e.coreMissing) > 0:
		return Unsupported
	case len(e.standInFound) > 0, len(e.fullMissing) > 0, e.fullRead == 0:
		return Approximate
	}
	return Exact
}

// agreedReadings records each (lobe, backend) pair that assertAgrees checked,
// so the coverage check compares what was read with the lobe list and not
// with a second hand-written list. A test that wants the record sets it to an
// empty map first.
var agreedReadings map[[2]string]bool

func (e *lobeEvidence) assertAgrees(why string) {
	e.t.Helper()
	if agreedReadings != nil {
		agreedReadings[[2]string{string(e.lobe), string(e.backend)}] = true
	}
	e.assertLevelIs(FidelityOf(e.lobe, e.backend).Level, why)
}

func (e *lobeEvidence) assertLevelIs(got Level, why string) {
	e.t.Helper()
	if e.coreRead == 0 {
		e.t.Fatalf("no core evidence was read for Fidelity[%s][%s]; a lobe with no reading proves nothing", e.lobe, e.backend)
		return
	}
	want := e.want()
	if got == want {
		return
	}
	e.t.Fatalf("Fidelity[%s][%s] is %q but the renderer source demands %q.\n"+
		"Core symbols missing: %s\n"+
		"Stand-in symbols present: %s\n"+
		"Full-model symbols missing: %s (read %d)\n"+
		"Reasoning: %s\n"+
		"Change the label only together with the renderer, and rewrite this reading to match.",
		e.lobe, e.backend, got, want,
		strings.Join(sortedCopy(e.coreMissing), ", "),
		strings.Join(sortedCopy(e.standInFound), ", "),
		strings.Join(sortedCopy(e.fullMissing), ", "), e.fullRead, why)
}

// TestFidelityEvidenceFailsEveryWrongLabel proves the reader catches a wrong
// label in every direction, on synthetic source and without touching the table.
func TestFidelityEvidenceFailsEveryWrongLabel(t *testing.T) {
	const path = "synthetic.glsl"
	read := map[string]func(e *lobeEvidence){
		"absent": func(e *lobeEvidence) { e.core(path, "nothing here", "lobeCore").full(path, "nothing here", "lobeFull") },
		"stand-in": func(e *lobeEvidence) {
			e.core(path, "lobeCore cheapRim", "lobeCore").standIn(path, "lobeCore cheapRim", "cheapRim").full(path, "lobeCore cheapRim", "lobeFull")
		},
		"stand-in and full": func(e *lobeEvidence) {
			src := "lobeCore lobeFull cheapRim"
			e.core(path, src, "lobeCore").standIn(path, src, "cheapRim").full(path, src, "lobeFull")
		},
		"partial full": func(e *lobeEvidence) {
			src := "lobeCore lobeFull"
			e.core(path, src, "lobeCore").full(path, src, "lobeFull", "lobeSecondInput")
		},
		"full": func(e *lobeEvidence) {
			src := "lobeCore lobeFull lobeSecondInput"
			e.core(path, src, "lobeCore").full(path, src, "lobeFull", "lobeSecondInput")
		},
		"no full reading": func(e *lobeEvidence) { e.core(path, "lobeCore", "lobeCore") },
	}
	want := map[string]Level{
		"absent": Unsupported, "stand-in": Approximate, "stand-in and full": Approximate,
		"partial full": Approximate, "full": Exact, "no full reading": Approximate,
	}
	levels := []Level{Exact, Approximate, Unsupported}
	for name, fn := range read {
		for _, label := range levels {
			rec := &recordingT{}
			e := lobeEvidenceFor(rec, LobeSheen, BackendWebGPU)
			fn(e)
			e.assertLevelIs(label, "synthetic reading")
			if wantFail := label != want[name]; rec.failed != wantFail {
				t.Errorf("%s read as %q: label %q failed=%v want %v (%s)", name, want[name], label, rec.failed, wantFail, rec.message)
			}
		}
	}
	rec := &recordingT{}
	e := lobeEvidenceFor(rec, LobeSheen, BackendWebGPU)
	e.assertLevelIs(Exact, "empty")
	if !rec.failed {
		t.Error("a reading with no core evidence must fail")
	}
}

// TestFidelityTableIsComplete requires a label and a reason for every lobe on
// both GPU backends, and no entry for an unknown lobe or backend.
func TestFidelityTableIsComplete(t *testing.T) {
	known := map[Lobe]bool{}
	for _, lobe := range AllLobes {
		known[lobe] = true
		for _, backend := range []Backend{BackendWebGPU, BackendWebGL} {
			note, ok := Fidelity[lobe][backend]
			if !ok {
				t.Errorf("Fidelity[%s][%s] has no label", lobe, backend)
				continue
			}
			switch note.Level {
			case Exact, Approximate, Unsupported:
			default:
				t.Errorf("Fidelity[%s][%s] has level %q; want exact, approximate or unsupported", lobe, backend, note.Level)
			}
			if len(strings.Fields(note.Why)) < 4 {
				t.Errorf("Fidelity[%s][%s] needs a reason an author can act on; got %q", lobe, backend, note.Why)
			}
		}
	}
	for lobe, row := range Fidelity {
		if !known[lobe] {
			t.Errorf("Fidelity has a row for %q, which AllLobes does not list", lobe)
		}
		for backend := range row {
			if backend != BackendWebGPU && backend != BackendWebGL {
				t.Errorf("Fidelity[%s] has a label for %q; Canvas2D is covered by FidelityOf", lobe, backend)
			}
		}
	}
	for _, lobe := range AllLobes {
		if got := FidelityOf(lobe, BackendCanvas2D).Level; got != Unsupported {
			t.Errorf("FidelityOf(%s, canvas2d) = %q, want unsupported", lobe, got)
		}
	}
}

const (
	motionBlurWebGPUPath = "../../client/runtime/scene3d/motion-blur-wgpu.ts"
	motionBlurWebGLPath  = "../../client/runtime/scene3d/motion-blur-gl.ts"
	taaWebGPUPath        = "../../client/runtime/scene3d/taa-wgpu.ts"
	taaWebGLPath         = "../../client/runtime/scene3d/taa-motion-gl.ts"
)

// TestFidelityLabelsMatchRendererSource reads every renderer shader and checks
// each label against it. Symbols marked "future" below name what a landing must
// add to raise a label; they are absent today, and that absence is the evidence.
func TestFidelityLabelsMatchRendererSource(t *testing.T) {
	agreedReadings = map[[2]string]bool{}
	defer func() { agreedReadings = nil }()
	gpu := readRenderer(t, webgpuRendererPath)
	gl := readRenderer(t, webglRendererPath)
	mbGPU := readRenderer(t, motionBlurWebGPUPath)
	mbGL := readRenderer(t, motionBlurWebGLPath)
	taa := readRenderer(t, taaWebGPUPath)

	type src struct{ path, text string }
	gpuSrc, glSrc := src{webgpuRendererPath, gpu}, src{webglRendererPath, gl}

	// Clear coat: GGX coat lobe with authored roughness, normal scale, and coat normal perturbation.
	lobeEvidenceFor(t, LobeClearcoat, BackendWebGPU).
		core(gpuSrc.path, gpu, "fn gosxLayerSetup", "fn gosxCoatOver").
		standIn(gpuSrc.path, gpu, "surfaceClearcoatRoughness = 0.04").
		full(gpuSrc.path, gpu, "material.clearcoatRoughness", "clearcoatNormal", "clearcoatRoughnessMap", "clearcoatNormalMap", "material.clearcoatNormalScale").
		assertAgrees("Clearcoat roughness, normal scale, coat normal perturbation and lobe map slots are wired.")
	lobeEvidenceFor(t, LobeClearcoat, BackendWebGL).
		core(glSrc.path, gl, "vec3 gosxCoatOver(", "GosxLayer gosxLayerSetup(").
		standIn(glSrc.path, gl, "surfaceClearcoatRoughness = 0.04").
		full(glSrc.path, gl, "u_clearcoatRoughness", "clearcoatNormal", "clearcoatRoughnessMap", "clearcoatNormalMap", "u_clearcoatNormalScale").
		assertAgrees("Clearcoat roughness, normal scale, coat normal perturbation and lobe maps are wired.")

	// Sheen: Charlie (Estevez-Kulla) cloth lobe + directional albedo energy conservation.
	lobeEvidenceFor(t, LobeSheen, BackendWebGPU).
		core(gpuSrc.path, gpu, "gosxSheenLobe").
		standIn(gpuSrc.path, gpu, "pow(1.0 - NoV, 3.0) * sheen").
		full(gpuSrc.path, gpu, "gosxSheenLobe", "gosxSheenAlbedo", "material.sheenColor", "material.sheenRoughness", "sheenColorMap", "sheenRoughnessMap").
		assertAgrees("Charlie sheen lobe, directional albedo energy conservation, sheenColor and sheenRoughness are wired.")
	lobeEvidenceFor(t, LobeSheen, BackendWebGL).
		core(glSrc.path, gl, "gosxSheenLobe").
		standIn(glSrc.path, gl, "pow(1.0 - NoV, 3.0) * sheen").
		full(glSrc.path, gl, "gosxSheenLobe", "gosxSheenAlbedo", "u_sheenColor", "u_sheenRoughness", "sheenColorMap", "sheenRoughnessMap").
		assertAgrees("Charlie sheen lobe, directional albedo energy conservation, sheenColor, sheenRoughness and maps are wired.")

	// KHR specular: the factor, colour and both textures reach the dielectric
	// F0 and F90 that direct light and image light share.
	lobeEvidenceFor(t, LobeSpecular, BackendWebGPU).
		core(gpuSrc.path, gpu, "material.specularF0", "material.specularF90").
		full(gpuSrc.path, gpu, "hasSpecularIntensityMap", "hasSpecularColorMap", "material.specularColorLog").
		assertAgrees("Factor, colour, intensity texture and colour texture all feed F0 and F90 before the metallic mix.")
	lobeEvidenceFor(t, LobeSpecular, BackendWebGL).
		core(glSrc.path, gl, "u_specularF0", "u_specularF90").
		full(glSrc.path, gl, "u_hasSpecularIntensityMap", "u_hasSpecularColorMap", "u_specularColorLog").
		assertAgrees("Factor, colour, intensity texture and colour texture all feed F0 and F90 before the metallic mix.")

	// Iridescence: Belcour-Barla thin-film interference with film IOR and thickness bounds.
	lobeEvidenceFor(t, LobeIridescence, BackendWebGPU).
		core(gpuSrc.path, gpu, "material.iridescence").
		standIn(gpuSrc.path, gpu, "cos(vec3f(0.0, 2.1, 4.2)").
		full(gpuSrc.path, gpu, "gosxThinFilm", "material.iridescenceIOR", "material.iridescenceThicknessMin", "material.iridescenceThicknessMax", "iridescenceThicknessMap").
		assertAgrees("Belcour-Barla thin-film interference (gosxThinFilm), film IOR and thickness range are wired.")
	lobeEvidenceFor(t, LobeIridescence, BackendWebGL).
		core(glSrc.path, gl, "u_iridescence").
		standIn(glSrc.path, gl, "cos(vec3(0.0, 2.1, 4.2)").
		full(glSrc.path, gl, "gosxThinFilm", "u_iridescenceIOR", "u_iridescenceThicknessMin", "u_iridescenceThicknessMax", "iridescenceThicknessMap").
		assertAgrees("Belcour-Barla thin-film interference (gosxThinFilm), film IOR, thickness range and map are wired.")

	// Anisotropy: tangent-frame anisotropic GGX with correlated Smith visibility and rotation.
	lobeEvidenceFor(t, LobeAnisotropy, BackendWebGPU).
		core(gpuSrc.path, gpu, "material.anisotropy").
		standIn(gpuSrc.path, gpu, "abs(material.anisotropy) * 0.28").
		full(gpuSrc.path, gpu, "gosxAnisotropicGGX", "material.anisotropyRotation", "anisotropyMap").
		assertAgrees("Anisotropic GGX and Smith visibility with anisotropyRotation and tangent frame are wired.")
	lobeEvidenceFor(t, LobeAnisotropy, BackendWebGL).
		core(glSrc.path, gl, "u_anisotropy").
		standIn(glSrc.path, gl, "abs(u_anisotropy) * 0.28").
		full(glSrc.path, gl, "gosxAnisotropicGGX", "u_anisotropyRotation", "anisotropyMap").
		assertAgrees("Anisotropic GGX and Smith visibility with u_anisotropyRotation and anisotropyMap are wired.")

	// Transmission with object-scaled thickness, transmissionMap and attenuation:
	// still refracts a screen-space copy of the opaque scene at one exit point.
	lobeEvidenceFor(t, LobeTransmission, BackendWebGPU).
		core(gpuSrc.path, gpu, "fn volumeTransmission", "refract(-V, N, 1.0 / ior)", "pow(material.attenuationColor", "volumeThicknessScale").
		standIn(gpuSrc.path, gpu, "textureSampleLevel(transmissionScene").
		full(gpuSrc.path, gpu, "volumeThicknessScale", "transmissionMap").
		assertAgrees("Refraction uses volumeThicknessScale and transmissionMap against a screen-space opaque copy; glass does not refract glass.")
	lobeEvidenceFor(t, LobeTransmission, BackendWebGL).
		core(glSrc.path, gl, "vec3 volumeTransmission(", "refract(-V, N, 1.0 / u_volume.y)", "pow(u_attenuationColor", "volumeThicknessScale").
		standIn(glSrc.path, gl, "textureLod(u_transmissionScene").
		full(glSrc.path, gl, "volumeThicknessScale", "transmissionMap").
		assertAgrees("Refraction uses volumeThicknessScale and transmissionMap against a screen-space opaque copy; glass does not refract glass.")

	// Dispersion: chromatic RGB refraction split wired in volumeTransmission.
	lobeEvidenceFor(t, LobeDispersion, BackendWebGPU).
		core(gpuSrc.path, gpu, "material.dispersion", "volumeTransmission").
		full(gpuSrc.path, gpu, "material.dispersion").
		assertAgrees("Chromatic RGB dispersion split uses material.dispersion in volumeTransmission.")
	lobeEvidenceFor(t, LobeDispersion, BackendWebGL).
		core(glSrc.path, gl, "u_dispersion", "volumeTransmission").
		full(glSrc.path, gl, "u_dispersion").
		assertAgrees("Chromatic RGB dispersion split uses u_dispersion in volumeTransmission.")

	// Diffuse transmission and WebGL subsurface: no scene input and no
	// shader symbol on those backends. Each lowercase stem would appear in a
	// uniform, a struct field or a function name once a path existed.
	// WebGPU now carries the material "subsurface" mask for separable SSS
	// diffusion via the hair-sss post pass (direct lighting remains opaque).
	for _, c := range []struct {
		lobe    Lobe
		backend Backend
		src     src
		stems   []string
	}{
		{LobeDiffuseTransmit, BackendWebGPU, gpuSrc, []string{"diffuseTransmission", "DiffuseTransmission"}},
		{LobeDiffuseTransmit, BackendWebGL, glSrc, []string{"diffuseTransmission", "DiffuseTransmission"}},
		{LobeSubsurface, BackendWebGL, glSrc, []string{"subsurface", "Subsurface"}},
	} {
		present := ""
		for _, stem := range c.stems {
			if strings.Contains(c.src.text, stem) {
				present = stem
				break
			}
		}
		symbol := c.stems[0]
		if present != "" {
			symbol = present
		}
		lobeEvidenceFor(t, c.lobe, c.backend).
			core(c.src.path, c.src.text, symbol).
			assertAgrees(fmt.Sprintf("The renderer carries no %q symbol, so no path draws the lobe.", c.stems[0]))
	}
	lobeEvidenceFor(t, LobeSubsurface, BackendWebGPU).
		core(gpuSrc.path, gpuSrc.text, "subsurface").
		assertAgrees("Material subsurface mask drives opt-in screen-space separable SSS diffusion; direct lighting stays opaque without hairSSS.")

	// Retained and skinned movers supply velocities to both renderers.
	lobeEvidenceFor(t, LobeObjectMotionBlur, BackendWebGPU).
		core(motionBlurWebGPUPath, mbGPU, "motion.velocityView").
		core(taaWebGPUPath, taa, "function taaDrawMovers(").
		standIn(taaWebGPUPath, taa, "(!obj.retainedGeometry && !skin)").
		full(taaWebGPUPath, taa, "taaDrawInstanceMovers").
		assertAgrees("Moving retained and skinned meshes add their own velocity; instanced batches and crowds blur with the camera only.")
	taaGL := readRenderer(t, taaWebGLPath)
	lobeEvidenceFor(t, LobeObjectMotionBlur, BackendWebGL).
		core(motionBlurWebGLPath, mbGL, "frame.velocityView", "u_movers", "mover.b - surfaceW").
		core(taaWebGLPath, taaGL, "sceneWebGLMotionDrawOne(", "sceneWebGLMotionDrawInstanced(").
		standIn(taaWebGLPath, taaGL, "!obj.retainedGeometry && !joints").
		full(taaWebGLPath, taaGL, "sceneWebGLMotionDrawCrowds(").
		assertAgrees("Moving retained and skinned meshes supply velocities. Procedural crowds still use camera motion.")

	// Every label in the table must carry a reading above: compare the pairs
	// assertAgrees recorded with every lobe on both backends.
	for _, lobe := range AllLobes {
		for _, backend := range []Backend{BackendWebGPU, BackendWebGL} {
			if !agreedReadings[[2]string{string(lobe), string(backend)}] {
				t.Errorf("no reading of the renderer source checks Fidelity[%s][%s]; read the renderer for it", lobe, backend)
			}
		}
	}
}

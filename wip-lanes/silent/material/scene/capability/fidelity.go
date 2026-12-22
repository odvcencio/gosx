package capability

// Fidelity labels: how faithfully each renderer draws each material lobe.
//
// The Matrix above answers "does this backend draw the feature at all". It
// cannot say "draws something with the lobe's name that is not the lobe". A
// scene author who compares a jersey against another engine needs that second
// answer, so every lobe carries one of three labels per backend:
//
//   - Exact: the shader evaluates the published model for that lobe from every
//     input the scene API carries for it.
//   - Approximate: the shader draws a simpler model, or drops an input the
//     author supplied. Differences from a reference renderer are expected, not
//     bugs. Why names the simplification.
//   - Unsupported: the input is ignored, or the backend has no path for it.
//
// A label is a claim about shader source, so fidelity_test.go decides each one by
// reading that source and fails when a label is raised or lowered without the
// renderer changing. Canvas2D shades no material and carries no entry; see
// FidelityOf.

// Level is one of the three labels.
type Level string

const (
	Exact       Level = "exact"
	Approximate Level = "approximate"
	Unsupported Level = "unsupported"
)

// Lobe names one material lobe or effect that carries a fidelity label.
type Lobe string

const (
	LobeClearcoat        Lobe = "clearcoat"
	LobeSheen            Lobe = "sheen"
	LobeSpecular         Lobe = "specular"
	LobeIridescence      Lobe = "iridescence"
	LobeAnisotropy       Lobe = "anisotropy"
	LobeTransmission     Lobe = "transmission"
	LobeDispersion       Lobe = "dispersion"
	LobeDiffuseTransmit  Lobe = "diffuse-transmission"
	LobeSubsurface       Lobe = "subsurface"
	LobeObjectMotionBlur Lobe = "object-motion-blur"
)

// FidelityNote is one label with a one-sentence reason an author can act on.
type FidelityNote struct {
	Level Level
	Why   string
}

// Fidelity holds the label for every lobe on each GPU backend.
var Fidelity = map[Lobe]map[Backend]FidelityNote{
	LobeClearcoat: {
		BackendWebGPU: {Exact, "GGX clearcoat lobe evaluates clearcoatRoughness, clearcoatMap, clearcoatRoughnessMap, clearcoatNormalMap perturbation and clearcoatNormalScale with energy conservation"},
		BackendWebGL:  {Exact, "GGX clearcoat lobe evaluates clearcoatRoughness, clearcoatMap, clearcoatRoughnessMap, clearcoatNormalMap perturbation and clearcoatNormalScale with energy conservation"},
	},
	LobeSheen: {
		BackendWebGPU: {Exact, "Charlie sheen lobe (gosxSheenLobe) and directional albedo conservation (gosxSheenAlbedo) take sheenColor, sheenRoughness and both maps"},
		BackendWebGL:  {Exact, "Charlie sheen lobe (gosxSheenLobe) and directional albedo conservation (gosxSheenAlbedo) take sheenColor, sheenRoughness and both maps"},
	},
	LobeSpecular: {
		BackendWebGPU: {Exact, "KHR specular factor, colour and both textures set the dielectric F0 and F90 that direct and image light share"},
		BackendWebGL:  {Exact, "KHR specular factor, colour and both textures set the dielectric F0 and F90 that direct and image light share"},
	},
	LobeIridescence: {
		BackendWebGPU: {Exact, "Belcour-Barla thin-film interference (gosxThinFilm) evaluates iridescenceIOR, thickness bounds, iridescenceMap and iridescenceThicknessMap"},
		BackendWebGL:  {Exact, "Belcour-Barla thin-film interference (gosxThinFilm) evaluates iridescenceIOR, thickness bounds, iridescenceMap and iridescenceThicknessMap"},
	},
	LobeAnisotropy: {
		BackendWebGPU: {Exact, "tangent-frame anisotropic GGX and correlated Smith visibility (gosxAnisotropicGGX) stretch highlights along anisotropyRotation and anisotropyMap"},
		BackendWebGL:  {Exact, "tangent-frame anisotropic GGX and correlated Smith visibility (gosxAnisotropicGGX) stretch highlights along anisotropyRotation and anisotropyMap"},
	},
	LobeTransmission: {
		BackendWebGPU: {Approximate, "refracts a screen-space copy of the opaque scene with object-scaled path length (volumeThicknessScale); glass does not refract other glass"},
		BackendWebGL:  {Approximate, "refracts a screen-space copy of the opaque scene with object-scaled path length (volumeThicknessScale) and transmissionMap; glass does not refract other glass"},
	},
	LobeDispersion: {
		BackendWebGPU: {Exact, "chromatic RGB refraction split in volumeTransmission shifts R/G/B IOR around material.dispersion"},
		BackendWebGL:  {Exact, "chromatic RGB refraction split in volumeTransmission shifts R/G/B IOR around u_dispersion"},
	},
	LobeDiffuseTransmit: {
		BackendWebGPU: {Approximate, "thin surfaces transmit diffuse backlighting with a linear alpha mask and sRGB tint. Indirect light from probes uses the front hemisphere"},
		BackendWebGL:  {Approximate, "thin surfaces transmit diffuse backlighting with a linear alpha mask and sRGB tint. Indirect light from probes uses the front hemisphere"},
	},
	LobeSubsurface: {
		BackendWebGPU: {Approximate, "material subsurface mask drives opt-in screen-space separable SSS diffusion via the hair-sss post pass; direct lighting shades as opaque without hairSSS enabled"},
		BackendWebGL:  {Unsupported, "no scene input and no shader path: skin and wax shade as opaque surfaces"},
	},
	LobeObjectMotionBlur: {
		BackendWebGPU: {Approximate, "Retained and skinned meshes supply velocities. TAA.TrackInstances also tracks moving opaque instances with stable IDs. Blended instances mark reactive pixels. Untracked instances use camera motion."},
		BackendWebGL:  {Approximate, "retained and skinned meshes supply velocities on float targets. Tracked opaque instances can share the TAA velocity pass. Other geometry uses camera motion"},
	},
}

// AllLobes lists every lobe the table must cover, in display order.
var AllLobes = []Lobe{
	LobeClearcoat, LobeSheen, LobeSpecular, LobeIridescence, LobeAnisotropy,
	LobeTransmission, LobeDispersion, LobeDiffuseTransmit, LobeSubsurface,
	LobeObjectMotionBlur,
}

// FidelityOf returns the label for one lobe on one backend. Canvas2D rasterizes
// no triangle (see the blanket rule above), so it is unsupported for every lobe.
// A lobe with no entry also reads unsupported, and TestFidelityTableIsComplete
// fails if a GPU backend lacks one.
func FidelityOf(l Lobe, b Backend) FidelityNote {
	if b == BackendCanvas2D {
		return FidelityNote{Unsupported, "Canvas2D draws only lines and point sprites, so it shades no material"}
	}
	if note, ok := Fidelity[l][b]; ok {
		return note
	}
	return FidelityNote{Unsupported, "no label has been recorded for this lobe on this backend"}
}

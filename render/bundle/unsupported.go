//go:build !js || !wasm

package bundle

import (
	"slices"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene/geom"
)

// UnsupportedDiagnostics reports the parts of a bundle that the Go renderer
// receives and does not draw. Each finding names the record, so a host can show
// it beside the frame. MaterialDiagnostics and PostEffectDiagnostics report
// custom materials and post effects, and this function leaves both out.
//
// A Renderer runs the same checks each frame and returns them, together with
// the textures it had to replace, in FrameStats.Unsupported.
func UnsupportedDiagnostics(b engine.RenderBundle) []engine.RenderDiagnostic {
	return appendUnsupportedDiagnostics(nil, b)
}

// unsupportedDiagnostics finds the gaps of one frame and reuses its slice, so a
// steady frame allocates nothing.
type unsupportedDiagnostics struct{ out []engine.RenderDiagnostic }

func (u *unsupportedDiagnostics) update(b engine.RenderBundle, placeholders []engine.RenderDiagnostic) []engine.RenderDiagnostic {
	u.out = append(appendUnsupportedDiagnostics(u.out[:0], b), placeholders...)
	return u.out
}

func nativeUnsupported(feature, target, message string) engine.RenderDiagnostic {
	return engine.RenderDiagnostic{Severity: "warning", Code: feature, Backend: "native", Target: target, Message: message}
}

// appendUnsupportedDiagnostics must know every field of engine.RenderBundle.
// TestEveryRenderBundleFieldIsDrawnOrReported fails for a field that is neither
// drawn nor reported here.
func appendUnsupportedDiagnostics(out []engine.RenderDiagnostic, b engine.RenderBundle) []engine.RenderDiagnostic {
	for i := range b.Lights {
		switch strings.ToLower(strings.TrimSpace(b.Lights[i].Kind)) {
		case "rect-area", "rectarea", "area":
			out = append(out, nativeUnsupported("scene.native.unsupported_rect-area-light", b.Lights[i].ID,
				"engine.RenderLight has no width or height, so a rectangular light adds no light"))
		case "light-probe":
			out = append(out, nativeUnsupported("scene.native.unsupported_light-probe-sh", b.Lights[i].ID,
				"the native renderer reads no probe coefficients and shades a light probe as flat ambient light"))
		}
	}
	primary := primaryDirectionalIndex(b.Lights)
	for i := range b.Lights {
		if b.Lights[i].CastShadow && i != primary {
			out = append(out, nativeUnsupported("scene.native.unsupported_light-shadow", b.Lights[i].ID,
				"the native renderer draws the shadow of the first directional light only, so this light casts none"))
		}
	}
	for i := range b.Points {
		out = append(out, nativeUnsupported("scene.native.unsupported_points", b.Points[i].ID,
			"the native renderer has no point pipeline, so this point cloud draws nothing"))
	}
	lastKind, lastDrawable := "", false
	for i := range b.InstancedMeshes {
		mesh := &b.InstancedMeshes[i]
		if i == 0 || mesh.Kind != lastKind {
			lastKind, lastDrawable = mesh.Kind, geom.NormalizeKind(mesh.Kind) != ""
		}
		if mesh.Vertices != nil {
			if !mesh.Vertices.Valid() {
				out = append(out, nativeUnsupported("scene.native.unsupported_geometry", mesh.ID,
					"the vertex data of this mesh is empty or damaged, so the mesh draws nothing"))
			}
		} else if !lastDrawable {
			out = append(out, nativeUnsupported("scene.native.unsupported_geometry", mesh.ID,
				"the native renderer builds no geometry for this mesh kind, so the mesh draws nothing"))
		}
		if len(mesh.Attributes) > 0 {
			out = append(out, nativeUnsupported("scene.native.unsupported_instance-attributes", mesh.ID,
				"only a custom shader reads attributes per instance, and the native renderer runs none"))
		}
	}
	for i := range b.MeshObjects {
		if b.MeshObjects[i].VertexCount > 0 {
			out = append(out, nativeUnsupported("scene.native.unsupported_mesh-stream", b.MeshObjects[i].ID,
				"the native renderer reads no worldMesh vertex stream, so this mesh draws nothing"))
		}
	}
	unlitTakesToneCurve := !postEffectsNeedLight(b) && !materialToneCurve(toneMapModeCode(resolveToneMapConfig(b).mode))
	for i := range b.Materials {
		out = appendUnsupportedMaterial(out, &b.Materials[i], unlitTakesToneCurve)
	}
	for i := range b.ComputeParticles {
		if b.Environment.FogDensity > 0 {
			out = append(out, nativeUnsupported("scene.native.unsupported_particle-fog", b.ComputeParticles[i].ID,
				"the native particle shader has no fog term, so distant particles keep their full color"))
		}
		out = appendUnsupportedParticles(out, &b.ComputeParticles[i])
	}
	for i := range b.Animations {
		for j := range b.Animations[i].Channels {
			if !nativeAnimationPropertySupported(b.Animations[i].Channels[j].Property) {
				out = append(out, nativeUnsupported("scene.native.unsupported_animation", b.Animations[i].Channels[j].TargetID,
					"the native renderer animates only position, rotationX/Y/Z, scale and matrix, so this channel does nothing"))
			}
		}
	}
	if len(b.Lines) > 0 {
		out = append(out, nativeUnsupported("scene.native.unsupported_screen-lines", "",
			"the native renderer has no screen-space line pipeline, so these lines draw nothing"))
	}
	for i := range b.Labels {
		out = append(out, nativeUnsupported("scene.native.unsupported_label", b.Labels[i].ID,
			"the native renderer draws no text, so this label is missing"))
	}
	for i := range b.Sprites {
		out = append(out, nativeUnsupported("scene.native.unsupported_sprite", b.Sprites[i].ID,
			"the native renderer has no sprite pipeline, so this sprite draws nothing"))
	}
	for i := range b.HTML {
		out = append(out, nativeUnsupported("scene.native.unsupported_html", b.HTML[i].ID,
			"the native renderer has no HTML engine, so this surface draws nothing"))
	}
	return out
}

func appendUnsupportedMaterial(out []engine.RenderDiagnostic, m *engine.RenderMaterial, unlitTakesToneCurve bool) []engine.RenderDiagnostic {
	switch strings.ToLower(strings.TrimSpace(m.Kind)) {
	case "", "standard", "flat", "ghost", "glass", "glow", "matte", "custom":
	default:
		out = append(out, nativeUnsupported("scene.native.unsupported_material-kind", m.Key,
			"the native renderer does not know this material kind and shades it as standard"))
	}
	if unlitTakesToneCurve && materialLook(*m, 1)&lookUnlit != 0 {
		out = append(out, nativeUnsupported("scene.native.unsupported_unlit-tone-mapping", m.Key,
			"the native renderer applies this tone mapping to the whole picture, so it changes the flat color; use none, aces, reinhard or filmic"))
	}
	if m.DiffuseTransmission != 0 {
		out = append(out, nativeUnsupported("scene.native.unsupported_diffuse-transmission", m.Key,
			"the native material shader has no diffuse transmission term"))
	}
	return out
}

func appendUnsupportedParticles(out []engine.RenderDiagnostic, p *engine.RenderComputeParticles) []engine.RenderDiagnostic {
	if strings.TrimSpace(p.ComputeWGSL) != "" {
		out = append(out, nativeUnsupported("scene.native.unsupported_particle-kernel", p.ID,
			"the native renderer runs its own particle kernel; pass this one as Config.ParticleUpdateWGSL"))
	}
	kind := strings.ToLower(strings.TrimSpace(p.Emitter.Kind))
	if (kind != "" && kind != "point" && kind != "sphere") || p.Emitter.Arms != 0 || p.Emitter.Wind != 0 {
		out = append(out, nativeUnsupported("scene.native.unsupported_particle-emitter", p.ID,
			"the native renderer spawns particles around one point and ignores other emitter shapes, arms and wind"))
	}
	if blend := strings.ToLower(strings.TrimSpace(p.Material.BlendMode)); blend != "" && blend != "additive" {
		out = append(out, nativeUnsupported("scene.native.unsupported_particle-blend", p.ID,
			"the native renderer always adds particles to the image"))
	}
	for i := range p.Forces {
		if i >= particleMaxForces || particleForceKind(p.Forces[i].Kind) == particleForceNone {
			out = append(out, nativeUnsupported("scene.native.unsupported_particle-force", p.ID,
				"the native renderer skips a particle force of unknown kind or past its force limit"))
			break
		}
	}
	return out
}

func nativeAnimationPropertySupported(property string) bool {
	switch normalizeNativeAnimationProperty(property) {
	case "translation", "rotationx", "rotationy", "rotationz", "scale", "scalex", "scaley", "scalez", "matrix":
		return true
	}
	return false
}

// notePlaceholder records that the renderer drew made-up pixels in place of an
// image it could not read. The entry stays until the host registers the image.
func (r *Renderer) notePlaceholder(source, message string) {
	source = placeholderTarget(source)
	if !slices.ContainsFunc(r.placeholders, func(d engine.RenderDiagnostic) bool { return d.Target == source }) {
		r.placeholders = append(r.placeholders, nativeUnsupported("scene.native.texture_placeholder", source, message))
	}
}

func (r *Renderer) clearPlaceholder(source string) {
	source = placeholderTarget(source)
	r.placeholders = slices.DeleteFunc(r.placeholders, func(d engine.RenderDiagnostic) bool { return d.Target == source })
}

// placeholderTarget shortens a data URL, which holds the whole image.
func placeholderTarget(source string) string {
	return source[:min(len(source), 200)]
}

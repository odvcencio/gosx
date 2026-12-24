package scene

// ShaderWarmup lists materials and draw variants that a scene uses after its
// first frame, so the renderer compiles them at boot instead of on first use.
//
// A browser compiles a shader program the first time something draws with
// it. Both Scene3D backends compile in the background (WebGL2 through
// KHR_parallel_shader_compile, WebGPU through createRenderPipelineAsync), but
// a frame still waits for every program it needs, so an object that spawns
// mid-game with a new material freezes the scene while its program links.
// Listing that material here moves the work to boot, and later first uses find
// the program in the renderer's cache. On WebGL2 the first frame waits until
// every listed variant is compiled. WebGPU draws while they compile, so hold a
// loading screen on the progress below if nothing may stall.
//
// Materials already on visible objects compile for the first frame anyway.
// List what is not on screen at boot: spawned objects, hidden objects,
// material swaps, and the skinned, double-sided or instanced copies of a
// material that already shows.
//
// The mount reports progress for a loading screen: the attributes
// data-gosx-scene3d-shaders ("compiling" or "ready"),
// data-gosx-scene3d-shaders-done and data-gosx-scene3d-shaders-total, and
// the bubbling "gosx:scene3d:shader-progress" event with detail
// {done, total, failed, ready, backend}. In Go, Surface.ShaderWarmupProgress
// feeds the boot gate:
//
//	gate.Add(boot.CountTask("shaders", 1, surface.ShaderWarmupProgress))
type ShaderWarmup struct {
	Materials []WarmupMaterial
	// PostEffects names post-processing effects to pre-compile at boot
	// (e.g., "dof", "taa", "bloom", "ssao", "volumetricFog", "toneMapping").
	// Including "dof" also pre-warms the MSAA depth resolve pipeline
	// ("post-depth-resolve") when MSAA is active.
	PostEffects []string
	// PostEffectVariants pre-compiles effects whose settings select the shader
	// pipeline, such as Bloom{Mode: "mip"}.
	PostEffectVariants []PostEffect
	// Particles declares particle burst draw variants (soft-points,
	// compute-particle-builtin, and taa-particle-mask) to pre-compile at boot.
	Particles []WarmupParticles
}

// WarmupParticles lists particle burst pipeline variants to pre-compile
// before the first frame so mid-game bursts never stall on shader creation.
type WarmupParticles struct {
	// Blend selects the particle blend pipeline (BlendAlpha or BlendAdditive).
	Blend MaterialBlendMode
	// Soft compiles the soft-points depth-faded continuation pipeline.
	Soft bool
	// Compute compiles the compute-particle-builtin simulation pipeline.
	Compute bool
	// ParticleMask compiles the TAA particle-mask pipeline when TAA is active.
	// Only WebGPU draws a particle mask.
	ParticleMask bool
}

// WarmupMaterial is one material in one draw variant. Add one entry per
// variant the scene uses; a material drawn both static and skinned needs two.
type WarmupMaterial struct {
	// Material is the material to compile: a CustomMaterial from Selena
	// (CompileSelenaMaterial, MaterialFromSelenaArtifact) or a standard one.
	Material Material
	// Skinned compiles the skinned-mesh variant (glTF skins, Elio rigs).
	Skinned bool
	// DoubleSided compiles the variant without back-face culling. A material
	// with its own DoubleSided set needs no flag here.
	DoubleSided bool
	// CastShadow also compiles the shadow-pass variant for this material, when
	// the scene has a light that casts shadows.
	CastShadow bool
	// Instances, when above zero, compiles the instanced-mesh variant for an
	// InstancedMesh of that many instances. Large counts can select a GPU
	// culling variant on WebGPU, so give the count the scene will use.
	Instances int
}

// legacyProps lowers the warm-up list into the mount prop shape the browser
// runtime reads (props.shaderWarmup).
func (w *ShaderWarmup) legacyProps() map[string]any {
	if w == nil {
		return nil
	}
	materials := make([]any, 0, len(w.Materials))
	for _, entry := range w.Materials {
		if entry.Material == nil {
			continue
		}
		record := map[string]any{}
		if fields := legacyMaterial(entry.Material); len(fields) > 0 {
			record["material"] = fields
		} else {
			record["material"] = map[string]any{}
		}
		if entry.Skinned {
			record["skinned"] = true
		}
		if entry.DoubleSided {
			record["doubleSided"] = true
		}
		if entry.CastShadow {
			record["castShadow"] = true
		}
		setInt(record, "instances", entry.Instances)
		materials = append(materials, record)
	}
	postEffects := make([]any, 0, len(w.PostEffects)+len(w.PostEffectVariants))
	for _, kind := range w.PostEffects {
		if kind == "" {
			continue
		}
		postEffects = append(postEffects, map[string]any{"kind": kind})
	}
	for _, effect := range (PostFX{Effects: w.PostEffectVariants}).sceneIR() {
		postEffects = append(postEffects, effect.legacyProps())
	}
	particles := make([]any, 0, len(w.Particles))
	for _, p := range w.Particles {
		if !p.Soft && !p.Compute && !p.ParticleMask && p.Blend == "" {
			continue
		}
		rec := map[string]any{}
		if p.Blend != "" {
			rec["blend"] = string(p.Blend)
		}
		if p.Soft {
			rec["soft"] = true
		}
		if p.Compute {
			rec["compute"] = true
		}
		if p.ParticleMask {
			rec["particleMask"] = true
		}
		particles = append(particles, rec)
	}
	if len(materials) == 0 && len(postEffects) == 0 && len(particles) == 0 {
		return nil
	}
	out := map[string]any{}
	if len(materials) > 0 {
		out["materials"] = materials
	}
	if len(postEffects) > 0 {
		out["postEffects"] = postEffects
	}
	if len(particles) > 0 {
		out["particles"] = particles
	}
	return out
}

// shaderWarmupGateCounts maps published warm-up progress onto boot gate
// counts. Only the "ready" phase completes the task: while compiling, done
// stays below total even when every program has linked, because readiness
// means a frame drew with all of them.
func shaderWarmupGateCounts(phase string, done, total int) (int, int) {
	if phase == "ready" {
		if total < 1 {
			total = 1
		}
		return total, total
	}
	if total < 1 {
		return 0, 1
	}
	if done >= total {
		done = total - 1
	}
	if done < 0 {
		done = 0
	}
	return done, total
}

package compute

import (
	"fmt"
	"sync"

	"m31labs.dev/gosx/render/gpu"
)

const (
	// DefaultDeformableSubsteps is the default number of simulation substeps
	// executed per frame by DeformablePass.
	DefaultDeformableSubsteps = 1
	// DefaultDeformableIterations is the default number of NeDO neural descent
	// optimization iterations K executed per substep.
	DefaultDeformableIterations = 4
	// DefaultDeformableTimestep is the default frame timestep (seconds) when
	// none is configured.
	DefaultDeformableTimestep float32 = 1.0 / 60.0
)

// NeDOBindingSet groups the GPU buffers shared between Elio deformable physics
// kernels and the Eos NeDO neural descent optimizer during a frame step. All
// buffers remain resident on the GPU with zero CPU readback; Positions,
// Normals, PrevPositions, and StrainAO are published directly as RoleVertex
// streams onto the compute bus when populated.
type NeDOBindingSet struct {
	Positions         gpu.Buffer // current deformed vertex positions (vec3<f32>, RoleVertex | Storage)
	Normals           gpu.Buffer // recomputed smooth vertex normals (vec3<f32>, RoleVertex | Storage)
	PrevPositions     gpu.Buffer // previous substep positions for inertial prediction and motion vectors (vec3<f32>, RoleVertex | Storage)
	StrainAO          gpu.Buffer // optional per-vertex [compression, stretch, creaseAO, speed] (vec4<f32>, RoleVertex | Storage)
	InertialPositions gpu.Buffer // inertial target x_tilde = x + dt*v + dt^2*g
	Gradients         gpu.Buffer // energy gradients per vertex written by RecordGradients
	OptimizerState    gpu.Buffer // persistent optimizer state / step buffer across iterations
	RestState         gpu.Buffer // rest positions / inverse masses / pin weights
	RestFrames        gpu.Buffer // optional per-vertex orthonormal rest frames (9*N floats)
	Frames            gpu.Buffer // optional per-vertex fitted world frames (9*N floats)
	Colliders         gpu.Buffer // analytical GPUColliderRecord storage buffer (48 B / record)
	Params            gpu.Buffer // optional solver uniform buffer
}

// DeformableStepParams carries substep, iteration, and mesh sizing metadata
// into DeformablePhysicsKernels calls.
type DeformableStepParams struct {
	Substep            uint32
	SubstepCount       uint32
	Iteration          uint32
	IterationCount     uint32
	NumVerts           uint32
	ColliderCount      uint32
	DT                 float32
	HistoryAtStepStart string
	Initialization     string
	ScaleResponse      string
}

// NeDOOptimizer records one neural descent optimization step (implemented by
// the Eos inference runtime) onto ctx.Encoder. Keeping this interface in
// render/compute decouples GoSX from Eos with zero circular module dependency.
type NeDOOptimizer interface {
	RecordStep(ctx PassContext, buffers NeDOBindingSet, numVerts uint32) error
}

// DeformablePhysicsKernels records the physics compute kernels surrounding each
// NeDO optimization step (implemented by Elio-generated WGSL compute kernels).
// Keeping this interface in render/compute decouples GoSX from Elio with zero
// circular module dependency.
type DeformablePhysicsKernels interface {
	RecordInertial(ctx PassContext, buffers NeDOBindingSet, params DeformableStepParams) error
	RecordGradients(ctx PassContext, buffers NeDOBindingSet, params DeformableStepParams) error
	RecordCollisionAndDAT(ctx PassContext, buffers NeDOBindingSet, params DeformableStepParams) error
	RecordNormals(ctx PassContext, buffers NeDOBindingSet, params DeformableStepParams) error
}

// DeformableOpticalKernels is an optional extension interface that a
// DeformablePhysicsKernels implementation may satisfy to compute per-vertex
// optical cloth streams (strain, micro-wrinkle intensity, crease micro-AO, and
// speed) into buffers.StrainAO after smooth normals are updated.
type DeformableOpticalKernels interface {
	RecordStrainWrinkle(ctx PassContext, buffers NeDOBindingSet, params DeformableStepParams) error
}

// DeformableLocalFrameKernels is an optional extension interface that a
// DeformablePhysicsKernels implementation may satisfy to fit per-vertex
// polar-decomposition local frames (buffers.RestFrames -> buffers.Frames) right
// before Optimizer.RecordStep executes (Newton PR #8 nedo_v2_newton contract).
type DeformableLocalFrameKernels interface {
	RecordFitLocalFrames(ctx PassContext, buffers NeDOBindingSet, params DeformableStepParams) error
}

// DeformablePassConfig configures a DeformablePass.
type DeformablePassConfig struct {
	// ID is the stable diagnostic pass identifier. Defaults to
	// "gosx.deformable." + MeshKey.
	ID string
	// MeshKey is the compute-bus prefix targeted by render/bundle (for example,
	// bundle.ObjectMeshBusKey("cape") or bundle.InstancedMeshKey(0, im)).
	// DeformablePass publishes DeformablePositionsKey(MeshKey) and
	// DeformableNormalsKey(MeshKey) as RoleVertex resources.
	MeshKey string
	// NumVerts is the vertex count dispatched to the physics kernels and NeDO
	// optimizer.
	NumVerts uint32
	// Buffers holds the persistent GPU buffers for this deformable mesh.
	// Buffers.Positions is required; Buffers.Normals is optional.
	Buffers NeDOBindingSet
	// Optimizer is the NeDO neural descent step recorder (e.g. Eos).
	Optimizer NeDOOptimizer
	// Kernels records the Elio physics kernels (inertial, gradients, collision+DAT, normals).
	Kernels DeformablePhysicsKernels
	// Substeps is the number of substeps per frame. Zero uses DefaultDeformableSubsteps.
	Substeps int
	// Iterations is the initial iteration count K per substep. Zero uses
	// DefaultDeformableIterations; call SetIterations(0) after construction if
	// zero iterations are explicitly desired.
	Iterations int
	// TierIterations maps QualityLadder rung names to iteration counts K so
	// ApplyQualityTier can adapt solver cost live without reallocating buffers.
	TierIterations map[string]int
	// Timestep is the frame dt in seconds. Zero uses DefaultDeformableTimestep.
	Timestep float32
	// HistoryAtStepStart selects SolverNeDO history carry policy at substep start
	// ("", "carry", "clear", "keep_scale", "reset_scale").
	HistoryAtStepStart string
	// Initialization selects SolverNeDO initial iterate predictor
	// ("", "inertia-adaptive", "inertia-velocity-only", "inertia-full").
	Initialization string
	// ScaleResponse selects SolverNeDO step-scale head mapping
	// ("", "legacy", "original", "log_reciprocal").
	ScaleResponse string
	// ColliderSource optionally supplies packed 48-byte GPUColliderRecord bytes
	// (from physics.MarshalGPUCollidersBytes) each frame before compute passes
	// open. If nil, callers may stage updates via SetColliders or share an
	// upstream ColliderBufferKey resource on the compute bus.
	ColliderSource func() (data []byte, count uint32)
	// PublishColliders publishes the uploaded collider buffer onto the compute
	// bus under ColliderBufferKey so subsequent DeformablePass instances in the
	// same frame can reuse it without redundant uploads.
	PublishColliders bool
}

// DeformablePass coordinates the Elio physics kernels + Eos NeDO optimizer
// triad as a render/compute.ExternalComputePass running at PhaseAfterCull so
// deformed vertex positions and normals feed both CSM shadow cascades and the
// main lit render pass with zero CPU readback.
type DeformablePass struct {
	mu                 sync.RWMutex
	id                 string
	meshKey            string
	numVerts           uint32
	buffers            NeDOBindingSet
	optimizer          NeDOOptimizer
	kernels            DeformablePhysicsKernels
	substeps           int
	iterations         int
	tierIterations     map[string]int
	timestep           float32
	historyAtStepStart string
	initialization     string
	scaleResponse      string
	enabled            bool
	colliderSource     func() ([]byte, uint32)
	publishColliders   bool

	stagedColliderBytes []byte
	stagedColliderCount uint32
	stagedDirty         bool
	ownedColliderBuf    gpu.Buffer
	ownedColliderCap    int
	lastColliderCount   uint32
}

// NewDeformablePass constructs a DeformablePass from cfg.
func NewDeformablePass(cfg DeformablePassConfig) (*DeformablePass, error) {
	if cfg.MeshKey == "" {
		return nil, fmt.Errorf("compute.NewDeformablePass: MeshKey is required")
	}
	if cfg.NumVerts == 0 {
		return nil, fmt.Errorf("compute.NewDeformablePass: NumVerts must be > 0")
	}
	if cfg.Buffers.Positions == nil {
		return nil, fmt.Errorf("compute.NewDeformablePass: Buffers.Positions is required")
	}
	if cfg.Kernels == nil {
		return nil, fmt.Errorf("compute.NewDeformablePass: Kernels is required")
	}
	id := cfg.ID
	if id == "" {
		id = "gosx.deformable." + cfg.MeshKey
	}
	substeps := cfg.Substeps
	if substeps <= 0 {
		substeps = DefaultDeformableSubsteps
	}
	iterations := cfg.Iterations
	if iterations <= 0 {
		iterations = DefaultDeformableIterations
	}
	dt := cfg.Timestep
	if dt <= 0 {
		dt = DefaultDeformableTimestep
	}
	var tiers map[string]int
	if len(cfg.TierIterations) > 0 {
		tiers = make(map[string]int, len(cfg.TierIterations))
		for k, v := range cfg.TierIterations {
			tiers[k] = v
		}
	}
	return &DeformablePass{
		id:                 id,
		meshKey:            cfg.MeshKey,
		numVerts:           cfg.NumVerts,
		buffers:            cfg.Buffers,
		optimizer:          cfg.Optimizer,
		kernels:            cfg.Kernels,
		substeps:           substeps,
		iterations:         iterations,
		tierIterations:     tiers,
		timestep:           dt,
		historyAtStepStart: cfg.HistoryAtStepStart,
		initialization:     cfg.Initialization,
		scaleResponse:      cfg.ScaleResponse,
		enabled:            true,
		colliderSource:     cfg.ColliderSource,
		publishColliders:   cfg.PublishColliders,
	}, nil
}

// ID returns the pass identifier.
func (p *DeformablePass) ID() string { return p.id }

// Phase returns PhaseAfterCull so deformed vertices are ready before both the
// CSM shadow cascade passes and the main lit pass.
func (p *DeformablePass) Phase() PassPhase { return PhaseAfterCull }

// SetIterations updates the per-substep NeDO iteration count K at runtime
// (for example from QualityLadder promotion/demotion). Negative values clamp to 0.
func (p *DeformablePass) SetIterations(k int) {
	if k < 0 {
		k = 0
	}
	p.mu.Lock()
	p.iterations = k
	p.mu.Unlock()
}

// Iterations returns the active per-substep iteration count K.
func (p *DeformablePass) Iterations() int {
	p.mu.RLock()
	k := p.iterations
	p.mu.RUnlock()
	return k
}

// ApplyQualityTier adjusts K using the configured TierIterations map when tier
// is present. It returns the active iteration count and whether tier matched.
func (p *DeformablePass) ApplyQualityTier(tier string) (int, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if k, ok := p.tierIterations[tier]; ok {
		if k < 0 {
			k = 0
		}
		p.iterations = k
		return k, true
	}
	return p.iterations, false
}

// SetSubsteps updates the per-frame substep count (clamped to >= 1).
func (p *DeformablePass) SetSubsteps(n int) {
	if n < 1 {
		n = 1
	}
	p.mu.Lock()
	p.substeps = n
	p.mu.Unlock()
}

// Substeps returns the active substep count.
func (p *DeformablePass) Substeps() int {
	p.mu.RLock()
	n := p.substeps
	p.mu.RUnlock()
	return n
}

// SetTimestep updates the frame timestep in seconds (ignored when <= 0).
func (p *DeformablePass) SetTimestep(dt float32) {
	if dt <= 0 {
		return
	}
	p.mu.Lock()
	p.timestep = dt
	p.mu.Unlock()
}

// SetEnabled enables or disables stepping in Record.
func (p *DeformablePass) SetEnabled(enabled bool) {
	p.mu.Lock()
	p.enabled = enabled
	p.mu.Unlock()
}

// Enabled reports whether the pass is currently active.
func (p *DeformablePass) Enabled() bool {
	p.mu.RLock()
	e := p.enabled
	p.mu.RUnlock()
	return e
}

// SetColliders stages packed 48-byte GPUColliderRecord bytes to be uploaded
// onto the GPU queue before the next Record call opens its compute passes.
func (p *DeformablePass) SetColliders(data []byte, count uint32) {
	p.mu.Lock()
	if len(data) == 0 || count == 0 {
		p.stagedColliderBytes = p.stagedColliderBytes[:0]
		p.stagedColliderCount = 0
		p.stagedDirty = true
		p.mu.Unlock()
		return
	}
	if cap(p.stagedColliderBytes) < len(data) {
		p.stagedColliderBytes = make([]byte, len(data))
	} else {
		p.stagedColliderBytes = p.stagedColliderBytes[:len(data)]
	}
	copy(p.stagedColliderBytes, data)
	p.stagedColliderCount = count
	p.stagedDirty = true
	p.mu.Unlock()
}

// Destroy releases any GPU buffer internally allocated by DeformablePass
// (such as an auto-grown collider buffer). Caller-owned NeDOBindingSet buffers
// are not destroyed.
func (p *DeformablePass) Destroy() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ownedColliderBuf != nil {
		p.ownedColliderBuf.Destroy()
		p.ownedColliderBuf = nil
		p.ownedColliderCap = 0
	}
}

// Record uploads any updated collider data before compute passes open, executes
// substeps × (Inertial -> K × (Gradients -> NeDO -> CollisionAndDAT)) -> Normals,
// and publishes RoleVertex position and normal handles onto the compute bus.
func (p *DeformablePass) Record(ctx PassContext) error {
	p.mu.Lock()
	enabled := p.enabled
	substeps := p.substeps
	iterations := p.iterations
	dt := p.timestep
	historyPolicy := p.historyAtStepStart
	initMode := p.initialization
	scaleResp := p.scaleResponse
	buffers := p.buffers
	colliderSource := p.colliderSource
	publishColliders := p.publishColliders
	stagedDirty := p.stagedDirty
	stagedBytes := append([]byte(nil), p.stagedColliderBytes...)
	stagedCount := p.stagedColliderCount
	lastColliderCount := p.lastColliderCount
	ownedBuf := p.ownedColliderBuf
	ownedCap := p.ownedColliderCap
	p.mu.Unlock()

	// A disabled pass must return before invoking the collider source
	// or consuming staged colliders, so a later enabled frame still
	// uploads them.
	if !enabled {
		return nil
	}

	var uploadBytes []byte
	var colliderCount uint32
	needUpload := false
	fromStaged := false
	if colliderSource != nil {
		// Invoke the caller-supplied source WITHOUT holding p.mu: the
		// source may call pass getters (Enabled, Substeps, ...) that
		// acquire the read lock, which would deadlock against a
		// writer-held lock.
		uploadBytes, colliderCount = colliderSource()
		needUpload = len(uploadBytes) > 0 && colliderCount > 0
		p.mu.Lock()
		p.lastColliderCount = colliderCount
		p.mu.Unlock()
	} else if stagedDirty {
		if len(stagedBytes) > 0 && stagedCount > 0 {
			uploadBytes = stagedBytes
			colliderCount = stagedCount
			needUpload = true
			fromStaged = true
		} else {
			colliderCount = 0
		}
	} else {
		colliderCount = lastColliderCount
	}

	// Queue writes must happen BEFORE any compute pass opens on ctx.Encoder.
	if needUpload {
		targetBuf := buffers.Colliders
		if targetBuf == nil || targetBuf.Size() < len(uploadBytes) {
			if ownedBuf != nil && ownedCap >= len(uploadBytes) {
				targetBuf = ownedBuf
			} else {
				if ctx.Device == nil {
					return fmt.Errorf("compute.DeformablePass %q: device required to allocate collider buffer", p.id)
				}
				allocSize := len(uploadBytes)
				if allocSize < GPUColliderStride {
					allocSize = GPUColliderStride
				}
				buf, err := ctx.Device.CreateBuffer(gpu.BufferDesc{
					Size:  allocSize,
					Usage: gpu.BufferUsageStorage | gpu.BufferUsageCopyDst,
					Label: p.id + ".colliders",
				})
				if err != nil {
					return fmt.Errorf("compute.DeformablePass %q: create collider buffer: %w", p.id, err)
				}
				p.mu.Lock()
				if p.ownedColliderBuf != nil {
					p.ownedColliderBuf.Destroy()
				}
				p.ownedColliderBuf = buf
				p.ownedColliderCap = allocSize
				p.mu.Unlock()
				targetBuf = buf
			}
		}
		if ctx.Device != nil && ctx.Device.Queue() != nil {
			ctx.Device.Queue().WriteBuffer(targetBuf, 0, uploadBytes)
		}
		buffers.Colliders = targetBuf
		// Commit the staged revision only after its upload succeeded,
		// so an allocation failure above leaves it staged for retry.
		if fromStaged {
			p.mu.Lock()
			p.stagedDirty = false
			p.lastColliderCount = colliderCount
			p.mu.Unlock()
		}
	} else if buffers.Colliders == nil {
		if ownedBuf != nil {
			buffers.Colliders = ownedBuf
		} else if ctx.Resolve != nil {
			if shared, ok := ctx.Resolve(ColliderBufferKey); ok && shared.Buffer != nil {
				buffers.Colliders = shared.Buffer
				if colliderCount == 0 && shared.Count > 0 {
					colliderCount = uint32(shared.Count)
				}
			}
		}
	}

	// Publish the live collider buffer every frame, not only on frames
	// that uploaded bytes: the renderer clears published resources each
	// frame, and unchanged collider data remains live between frames.
	if publishColliders && ctx.Publish != nil && buffers.Colliders != nil {
		ctx.Publish(GPUResource{
			Name:    ColliderBufferKey,
			Buffer:  buffers.Colliders,
			Role:    RoleStorage,
			Element: ElementLayout{Stride: GPUColliderStride},
			Count:   int(colliderCount),
			Access:  Read,
		})
	}

	substepDT := dt / float32(substeps)
	for s := uint32(0); s < uint32(substeps); s++ {
		baseParams := DeformableStepParams{
			Substep:            s,
			SubstepCount:       uint32(substeps),
			Iteration:          0,
			IterationCount:     uint32(iterations),
			NumVerts:           p.numVerts,
			ColliderCount:      colliderCount,
			DT:                 substepDT,
			HistoryAtStepStart: historyPolicy,
			Initialization:     initMode,
			ScaleResponse:      scaleResp,
		}
		if err := p.kernels.RecordInertial(ctx, buffers, baseParams); err != nil {
			return fmt.Errorf("compute.DeformablePass %q: substep %d inertial: %w", p.id, s, err)
		}
		for k := uint32(0); k < uint32(iterations); k++ {
			iterParams := baseParams
			iterParams.Iteration = k
			if err := p.kernels.RecordGradients(ctx, buffers, iterParams); err != nil {
				return fmt.Errorf("compute.DeformablePass %q: substep %d iter %d gradients: %w", p.id, s, k, err)
			}
			if lf, ok := p.kernels.(DeformableLocalFrameKernels); ok && buffers.Frames != nil {
				if err := lf.RecordFitLocalFrames(ctx, buffers, iterParams); err != nil {
					return fmt.Errorf("compute.DeformablePass %q: substep %d iter %d fit_local_frames: %w", p.id, s, k, err)
				}
			}
			if p.optimizer != nil {
				if err := p.optimizer.RecordStep(ctx, buffers, p.numVerts); err != nil {
					return fmt.Errorf("compute.DeformablePass %q: substep %d iter %d optimizer: %w", p.id, s, k, err)
				}
			}
			if err := p.kernels.RecordCollisionAndDAT(ctx, buffers, iterParams); err != nil {
				return fmt.Errorf("compute.DeformablePass %q: substep %d iter %d collision: %w", p.id, s, k, err)
			}
		}
	}

	finalParams := DeformableStepParams{
		Substep:            uint32(substeps - 1),
		SubstepCount:       uint32(substeps),
		Iteration:          uint32(iterations),
		IterationCount:     uint32(iterations),
		NumVerts:           p.numVerts,
		ColliderCount:      colliderCount,
		DT:                 substepDT,
		HistoryAtStepStart: historyPolicy,
		Initialization:     initMode,
		ScaleResponse:      scaleResp,
	}
	if err := p.kernels.RecordNormals(ctx, buffers, finalParams); err != nil {
		return fmt.Errorf("compute.DeformablePass %q: normals: %w", p.id, err)
	}
	if opt, ok := p.kernels.(DeformableOpticalKernels); ok && buffers.StrainAO != nil {
		if err := opt.RecordStrainWrinkle(ctx, buffers, finalParams); err != nil {
			return fmt.Errorf("compute.DeformablePass %q: strain wrinkle: %w", p.id, err)
		}
	}

	if ctx.Publish != nil {
		ctx.Publish(GPUResource{
			Name:    DeformablePositionsKey(p.meshKey),
			Buffer:  buffers.Positions,
			Role:    RoleVertex,
			Element: VertexPositionLayout(),
			Count:   int(p.numVerts),
			Access:  Read,
		})
		if buffers.Normals != nil {
			ctx.Publish(GPUResource{
				Name:    DeformableNormalsKey(p.meshKey),
				Buffer:  buffers.Normals,
				Role:    RoleVertex,
				Element: VertexNormalLayout(),
				Count:   int(p.numVerts),
				Access:  Read,
			})
		}
		if buffers.PrevPositions != nil {
			ctx.Publish(GPUResource{
				Name:    DeformablePrevPositionsKey(p.meshKey),
				Buffer:  buffers.PrevPositions,
				Role:    RoleVertex,
				Element: VertexPrevPositionLayout(),
				Count:   int(p.numVerts),
				Access:  Read,
			})
		}
		if buffers.StrainAO != nil {
			ctx.Publish(GPUResource{
				Name:    DeformableStrainKey(p.meshKey),
				Buffer:  buffers.StrainAO,
				Role:    RoleVertex,
				Element: VertexStrainLayout(),
				Count:   int(p.numVerts),
				Access:  Read,
			})
		}
	}
	return nil
}

package scene

import (
	"maps"
	"slices"
	"strings"
)

// DeformableKind selects the continuum mechanics model simulated for a
// declarative Deformable mesh.
type DeformableKind string

const (
	DeformableCloth    DeformableKind = "cloth"
	DeformableSoftBody DeformableKind = "softbody"
	DeformableShell    DeformableKind = "shell"
)

// DeformableCollisionMode selects how a Deformable resolves self- and
// environment contacts.
type DeformableCollisionMode string

const (
	// DeformableCollisionAnalytical resolves contacts against analytical
	// physics colliders (planes, spheres, capsules, boxes).
	DeformableCollisionAnalytical DeformableCollisionMode = "analytical"
	// DeformableCollisionDAT enables Dynamic Active-Set / Deformable-Aware
	// Thickness (DAT) contact projection in addition to analytical colliders.
	DeformableCollisionDAT DeformableCollisionMode = "dat"
)

// DeformableMaterial holds physical continuum parameters for a Deformable mesh.
type DeformableMaterial struct {
	Density           float64 `json:"density,omitempty"`
	Mu                float64 `json:"mu,omitempty"`
	Lambda            float64 `json:"lambda,omitempty"`
	Thickness         float64 `json:"thickness,omitempty"`
	BendingStiffness  float64 `json:"bendingStiffness,omitempty"`
	Friction          float64 `json:"friction,omitempty"`
	Damping           float64 `json:"damping,omitempty"`
	PlasticYieldAngle float64 `json:"plasticYieldAngle,omitempty"`
	PlasticHardening  float64 `json:"plasticHardening,omitempty"`
	// FractureStretchThreshold is the edge length over rest length at which an
	// element tears, for example 1.5. A torn element pulls no more and is not
	// drawn. Values of 1 or less, the default 0 included, never tear.
	FractureStretchThreshold float64 `json:"fractureStretchThreshold,omitempty"`
}

// IsZero reports whether all material parameters are unset.
func (m DeformableMaterial) IsZero() bool {
	return m.Density == 0 &&
		m.Mu == 0 &&
		m.Lambda == 0 &&
		m.Thickness == 0 &&
		m.BendingStiffness == 0 &&
		m.Friction == 0 &&
		m.Damping == 0 &&
		m.PlasticYieldAngle == 0 &&
		m.PlasticHardening == 0 &&
		m.FractureStretchThreshold == 0
}

func (m DeformableMaterial) legacyProps() map[string]any {
	out := make(map[string]any, 10)
	if m.Density != 0 {
		out["density"] = m.Density
	}
	if m.Mu != 0 {
		out["mu"] = m.Mu
	}
	if m.Lambda != 0 {
		out["lambda"] = m.Lambda
	}
	if m.Thickness != 0 {
		out["thickness"] = m.Thickness
	}
	if m.BendingStiffness != 0 {
		out["bendingStiffness"] = m.BendingStiffness
	}
	if m.Friction != 0 {
		out["friction"] = m.Friction
	}
	if m.Damping != 0 {
		out["damping"] = m.Damping
	}
	if m.PlasticYieldAngle != 0 {
		out["plasticYieldAngle"] = m.PlasticYieldAngle
	}
	if m.PlasticHardening != 0 {
		out["plasticHardening"] = m.PlasticHardening
	}
	if m.FractureStretchThreshold != 0 {
		out["fractureStretchThreshold"] = m.FractureStretchThreshold
	}
	return out
}

// DeformableSolverConfig configures the NeDO neural descent optimizer and
// Elio physics substeps/collision solver for a Deformable mesh.
type DeformableSolverConfig struct {
	// OptimizerModel identifies the precompiled Eos NeDO v4 model asset
	// (for example, "/models/eos-nedo-v4-96-q8.mll" or
	// "/models/eos-nedo-v4-32-q8.mll").
	OptimizerModel string `json:"optimizerModel,omitempty"`
	// WaitForOptimizer is an opt-in setting for a fetchable NeDO model.
	// When it is true rendering and controls continue while solver stepping
	// waits for the model. The built in fallback starts after eight seconds
	// or after a fetch or apply failure. A late successful model can still
	// take over. When it is false simulation starts at once with the
	// built in fallback if no fetched model is ready yet.
	WaitForOptimizer bool `json:"waitForOptimizer,omitempty"`
	// Substeps is the number of simulation substeps per frame.
	Substeps int `json:"substeps,omitempty"`
	// Iterations is the baseline per-substep NeDO iteration count K.
	Iterations int `json:"iterations,omitempty"`
	// TierIterations maps QualityLadder rung names to iteration counts K so
	// the adaptive quality governor scales solver work smoothly.
	TierIterations map[string]int `json:"tierIterations,omitempty"`
	// CollisionMode selects "analytical" or "dat".
	CollisionMode DeformableCollisionMode `json:"collisionMode,omitempty"`
	// ContactRadius is the analytical/DAT contact offset thickness (rc).
	ContactRadius float64 `json:"contactRadius,omitempty"`
	// SelfContactRadius is the minimum thickness between disjoint cloth
	// triangles, in scene units. Zero disables the self-contact pass.
	SelfContactRadius float64 `json:"selfContactRadius,omitempty"`
	// QueryRadius is the broadphase/DAT contact search radius.
	QueryRadius float64 `json:"queryRadius,omitempty"`
	// DATRelaxation scales the DAT projection relaxation factor.
	DATRelaxation float64 `json:"datRelaxation,omitempty"`
	// HistoryAtStepStart says what each substep keeps of the optimizer's
	// history: "carry" (the default) or "keep_scale" keep it, "clear" or
	// "reset_scale" zero it and restart the step scale. The built-in default
	// weights advance on their history, so clearing it all but stops a body.
	HistoryAtStepStart string `json:"historyAtStepStart,omitempty"`
	// Initialization selects SolverNeDO initial iterate predictor
	// ("", "inertia-adaptive", "inertia-velocity-only", "inertia-full").
	Initialization string `json:"initialization,omitempty"`
	// ScaleResponse maps the optimizer's step-scale output: "original" (the
	// default, also "legacy") applies it as it is, "log_reciprocal" only ever
	// shrinks the step, which all but stops a body on the default weights.
	ScaleResponse string `json:"scaleResponse,omitempty"`
}

// IsZero reports whether all solver configuration fields are unset.
func (s DeformableSolverConfig) IsZero() bool {
	return strings.TrimSpace(s.OptimizerModel) == "" &&
		!s.WaitForOptimizer &&
		s.Substeps == 0 &&
		s.Iterations == 0 &&
		len(s.TierIterations) == 0 &&
		strings.TrimSpace(string(s.CollisionMode)) == "" &&
		s.ContactRadius == 0 &&
		s.SelfContactRadius == 0 &&
		s.QueryRadius == 0 &&
		s.DATRelaxation == 0 &&
		strings.TrimSpace(s.HistoryAtStepStart) == "" &&
		strings.TrimSpace(s.Initialization) == "" &&
		strings.TrimSpace(s.ScaleResponse) == ""
}

func (s DeformableSolverConfig) normalized() DeformableSolverConfig {
	out := DeformableSolverConfig{
		OptimizerModel:     strings.TrimSpace(s.OptimizerModel),
		WaitForOptimizer:   s.WaitForOptimizer,
		Substeps:           s.Substeps,
		Iterations:         s.Iterations,
		CollisionMode:      DeformableCollisionMode(strings.ToLower(strings.TrimSpace(string(s.CollisionMode)))),
		ContactRadius:      s.ContactRadius,
		SelfContactRadius:  s.SelfContactRadius,
		QueryRadius:        s.QueryRadius,
		DATRelaxation:      s.DATRelaxation,
		HistoryAtStepStart: strings.ToLower(strings.TrimSpace(s.HistoryAtStepStart)),
		Initialization:     strings.ToLower(strings.TrimSpace(s.Initialization)),
		ScaleResponse:      strings.ToLower(strings.TrimSpace(s.ScaleResponse)),
	}
	if len(s.TierIterations) > 0 {
		tiers := make(map[string]int, len(s.TierIterations))
		for _, rawKey := range slices.Sorted(maps.Keys(s.TierIterations)) {
			key := strings.TrimSpace(rawKey)
			if key == "" {
				continue
			}
			tiers[key] = s.TierIterations[rawKey]
		}
		if len(tiers) > 0 {
			out.TierIterations = tiers
		}
	}
	return out
}

func (s DeformableSolverConfig) legacyProps() map[string]any {
	out := make(map[string]any, 8)
	if s.OptimizerModel != "" {
		out["optimizerModel"] = s.OptimizerModel
	}
	if s.WaitForOptimizer {
		out["waitForOptimizer"] = true
	}
	if s.Substeps != 0 {
		out["substeps"] = s.Substeps
	}
	if s.Iterations != 0 {
		out["iterations"] = s.Iterations
	}
	if len(s.TierIterations) > 0 {
		tiers := make(map[string]int, len(s.TierIterations))
		for _, k := range slices.Sorted(maps.Keys(s.TierIterations)) {
			tiers[k] = s.TierIterations[k]
		}
		out["tierIterations"] = tiers
	}
	if s.CollisionMode != "" {
		out["collisionMode"] = string(s.CollisionMode)
	}
	if s.ContactRadius != 0 {
		out["contactRadius"] = s.ContactRadius
	}
	if s.SelfContactRadius != 0 {
		out["selfContactRadius"] = s.SelfContactRadius
	}
	if s.QueryRadius != 0 {
		out["queryRadius"] = s.QueryRadius
	}
	if s.DATRelaxation != 0 {
		out["datRelaxation"] = s.DATRelaxation
	}
	if s.HistoryAtStepStart != "" {
		out["historyAtStepStart"] = s.HistoryAtStepStart
	}
	if s.Initialization != "" {
		out["initialization"] = s.Initialization
	}
	if s.ScaleResponse != "" {
		out["scaleResponse"] = s.ScaleResponse
	}
	return out
}

// DeformableBonePin attaches one deformable vertex to a joint of the skinned
// mesh selected by Deformable.SkinnedBodyID. The skinned body is a skinned
// primitive or model instance, not a deformable. Joint is a column-major
// palette index; Bind is the model-local bind-pose point, transformed by the
// current skin for that joint and then by the model's transform. A deformable
// with no BonePins is unaffected, and BonePins can coexist with PinnedVertices.
type DeformableBonePin struct {
	// Vertex is the zero-based cloth vertex index.
	Vertex int `json:"vertex"`
	// Joint is the zero-based column-major skinned palette index (not a glTF
	// node index).
	Joint int `json:"joint"`
	// Bind is the bind-pose point in the skinned model's local frame,
	// transformed by the current skin for Joint and then the model transform.
	Bind [3]float64 `json:"bind"`
}

// DeformableBoneCapsule declares a rigid capsule collider attached to one
// joint of the skinned mesh selected by Deformable.SkinnedBodyID. Endpoints A
// and B are in the skinned model's local bind space; the capsule is
// transformed by the current skin for Joint and then by the model transform.
// Radius is in model units and follows the largest axis scale of that
// transform. Coincident endpoints (A == B) are allowed and act as a sphere.
// At most 64 bone capsules may be declared per deformable; they work without
// BonePins or UsePhysicsColliders and share the 64 analytical collider slots,
// taking priority before ambient scene colliders.
type DeformableBoneCapsule struct {
	// Joint is the zero-based column-major skinned palette index (not a glTF
	// node index).
	Joint int `json:"joint"`
	// A is one capsule endpoint in bind space (model-local frame).
	A [3]float64 `json:"a"`
	// B is the other capsule endpoint in bind space (model-local frame).
	B [3]float64 `json:"b"`
	// Radius is the capsule radius in model units, scaled by the largest
	// axis scale of the model transform.
	Radius float64 `json:"radius"`
}

// Deformable declares a GPU-simulated cloth, soft-body, or thin-shell mesh
// coupled to a scene object via the compute bus (RoleVertex). The solver is
// compute work: WebGL2 draws the target at rest, and the scene's diagnostics
// report deformables.
type Deformable struct {
	ID             string                 `json:"id"`
	TargetObjectID string                 `json:"targetObjectId"`
	Kind           DeformableKind         `json:"kind,omitempty"`
	Material       DeformableMaterial     `json:"material,omitzero"`
	Solver         DeformableSolverConfig `json:"solver,omitzero"`
	SkinnedBodyID  string                 `json:"skinnedBodyId,omitempty"`
	// UsePhysicsColliders makes the body collide, with up to 64 shapes, planes
	// first and then the nearest. The shapes are the Collider3D values of
	// PhysicsWorld.Colliders and of the meshes' RigidBody3D; a body's shapes
	// follow its mesh. A scene that declares none gets shapes guessed from the
	// bounds of its visible meshes. The default is false.
	UsePhysicsColliders bool `json:"usePhysicsColliders,omitempty"`
	// WindCoupling scales the scene wind on the body. The default 0 is no wind.
	WindCoupling float64 `json:"windCoupling,omitempty"`
	// OceanCoupling lets Environment.Ocean act on the body: below the surface a
	// vertex is lifted against gravity and dragged with the wave. 1 floats the
	// body at the surface, less than 0.5 lets it sink slowly, and 0, the
	// default, ignores the sea. The sea is read at the body's centre.
	OceanCoupling float64 `json:"oceanCoupling,omitempty"`
	// PinnedVertices holds these vertices at their rest position. On a plain
	// PlaneGeometry or BoxGeometry, cloth and shells use a grid of 21 by 21
	// vertices, index row*21+column: for a flat grid 0 is the corner at minimum
	// X and Z and 20 at maximum X; for an upright one 0 is the top left. A soft
	// body uses a lattice of 5 by 5 by 5 cells. Other meshes count their own
	// vertices.
	PinnedVertices []int `json:"pinnedVertices,omitempty"`
	// BonePins optionally pins vertices to joints of the mesh named by SkinnedBodyID.
	BonePins []DeformableBonePin `json:"bonePins,omitempty"`
	// BoneCapsules optionally declares rigid capsules on joints of the mesh
	// named by SkinnedBodyID (max 64; works without BonePins or
	// UsePhysicsColliders; shares the 64 analytical collider slots with
	// priority before ambient scene colliders).
	BoneCapsules []DeformableBoneCapsule `json:"boneCapsules,omitempty"`
	Enabled      *bool                   `json:"enabled,omitempty"`
}

// DeformableIR is the lowered wire representation of one Deformable declaration.
type DeformableIR struct {
	ID                  string                 `json:"id"`
	TargetObjectID      string                 `json:"targetObjectId"`
	Kind                DeformableKind         `json:"kind,omitempty"`
	Material            DeformableMaterial     `json:"material,omitzero"`
	Solver              DeformableSolverConfig `json:"solver,omitzero"`
	SkinnedBodyID       string                 `json:"skinnedBodyId,omitempty"`
	UsePhysicsColliders bool                   `json:"usePhysicsColliders,omitempty"`
	WindCoupling        float64                `json:"windCoupling,omitempty"`
	OceanCoupling       float64                `json:"oceanCoupling,omitempty"`
	PinnedVertices      []int                  `json:"pinnedVertices,omitempty"`
	// BonePins optionally pins vertices to joints of the mesh named by SkinnedBodyID.
	BonePins []DeformableBonePin `json:"bonePins,omitempty"`
	// BoneCapsules optionally declares rigid capsules on joints of the mesh
	// named by SkinnedBodyID (max 64; works without BonePins or
	// UsePhysicsColliders; shares the 64 analytical collider slots with
	// priority before ambient scene colliders).
	BoneCapsules []DeformableBoneCapsule `json:"boneCapsules,omitempty"`
	// Colliders are the shapes the scene declares, for UsePhysicsColliders.
	Colliders []DeformableColliderIR `json:"colliders,omitempty"`
	Enabled   *bool                  `json:"enabled,omitempty"`
}

// DeformableColliderIR is one declared collision shape a deformable meets. A
// shape of a rigid body names the mesh it follows and its pose at the start,
// and its offset and rotation are relative to the body.
type DeformableColliderIR struct {
	IRCollider
	Object       string    `json:"object,omitempty"`
	BodyPosition IRVector3 `json:"bodyPosition,omitzero"`
	BodyRotation IRVector3 `json:"bodyRotation,omitzero"`
}

// IsEnabled reports whether d is active (Enabled defaults to true when nil).
func (d DeformableIR) IsEnabled() bool {
	return d.Enabled == nil || *d.Enabled
}

func (d Deformable) sceneIR() DeformableIR {
	kind := DeformableKind(strings.ToLower(strings.TrimSpace(string(d.Kind))))
	if kind == "" {
		kind = DeformableCloth
	}
	ir := DeformableIR{
		ID:                  strings.TrimSpace(d.ID),
		TargetObjectID:      strings.TrimSpace(d.TargetObjectID),
		Kind:                kind,
		Material:            d.Material,
		Solver:              d.Solver.normalized(),
		SkinnedBodyID:       strings.TrimSpace(d.SkinnedBodyID),
		UsePhysicsColliders: d.UsePhysicsColliders,
		WindCoupling:        d.WindCoupling,
		OceanCoupling:       d.OceanCoupling,
	}
	if len(d.PinnedVertices) > 0 {
		ir.PinnedVertices = append([]int(nil), d.PinnedVertices...)
	}
	if len(d.BonePins) > 0 {
		ir.BonePins = append([]DeformableBonePin(nil), d.BonePins...)
	}
	if len(d.BoneCapsules) > 0 {
		ir.BoneCapsules = append([]DeformableBoneCapsule(nil), d.BoneCapsules...)
	}
	if d.Enabled != nil {
		v := *d.Enabled
		ir.Enabled = &v
	}
	return ir
}

func deformablesSceneIR(items []Deformable) []DeformableIR {
	if len(items) == 0 {
		return nil
	}
	out := make([]DeformableIR, 0, len(items))
	for _, item := range items {
		out = append(out, item.sceneIR())
	}
	return out
}

// addDeformableColliders gives every deformable with UsePhysicsColliders the
// shapes that the scene declares.
func addDeformableColliders(items []DeformableIR, p Props) {
	var shapes []DeformableColliderIR
	for _, c := range p.Physics.Colliders {
		shapes = append(shapes, DeformableColliderIR{IRCollider: collider3DToIR(c)})
	}
	for _, body := range collectRigidBodyIRs(p.Graph.Nodes, identityTransform()) {
		for _, c := range body.Colliders {
			shapes = append(shapes, DeformableColliderIR{IRCollider: c, Object: body.ID, BodyPosition: body.Position, BodyRotation: body.Rotation})
		}
	}
	for i := range items {
		if items[i].UsePhysicsColliders {
			items[i].Colliders = shapes
		}
	}
}

func legacyDeformables(items []DeformableIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, d := range items {
		entry := map[string]any{
			"id":             d.ID,
			"targetObjectId": d.TargetObjectID,
		}
		if d.Kind != "" {
			entry["kind"] = string(d.Kind)
		}
		if !d.Material.IsZero() {
			entry["material"] = d.Material.legacyProps()
		}
		if !d.Solver.IsZero() {
			entry["solver"] = d.Solver.legacyProps()
		}
		if d.SkinnedBodyID != "" {
			entry["skinnedBodyId"] = d.SkinnedBodyID
		}
		if d.UsePhysicsColliders {
			entry["usePhysicsColliders"] = true
		}
		if len(d.Colliders) > 0 {
			entry["colliders"] = d.Colliders
		}
		if d.WindCoupling != 0 {
			entry["windCoupling"] = d.WindCoupling
		}
		if d.OceanCoupling != 0 {
			entry["oceanCoupling"] = d.OceanCoupling
		}
		if len(d.PinnedVertices) > 0 {
			entry["pinnedVertices"] = append([]int(nil), d.PinnedVertices...)
		}
		if len(d.BonePins) > 0 {
			entry["bonePins"] = append([]DeformableBonePin(nil), d.BonePins...)
		}
		if len(d.BoneCapsules) > 0 {
			entry["boneCapsules"] = append([]DeformableBoneCapsule(nil), d.BoneCapsules...)
		}
		if d.Enabled != nil {
			entry["enabled"] = *d.Enabled
		}
		out = append(out, entry)
	}
	return out
}

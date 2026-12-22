package physics

import "math"

type WorldConfig struct {
	Gravity          Vec3
	FixedTimestep    float64
	SolverIter       int
	SolverIterations int
	BroadPhaseCell   float64
	// DisableCCD turns off conservative swept collision checks for fast
	// dynamic bodies against static colliders. CCD is enabled by default.
	DisableCCD bool
	// DisableWarmStart turns off contact impulse caching across frames. Warm
	// starting is on by default; disabling is only useful for tests or
	// deterministic replay scenarios that must reproduce a cold solver.
	DisableWarmStart bool

	// SleepTime is how long a body must stay slow before it sleeps, in seconds.
	// Sleeping applies only to a body whose BodyConfig sets CanSleep. Leave the
	// field zero to use half a second.
	SleepTime float64
	// SleepLinearSpeed and SleepAngularSpeed are the speeds a sleeping
	// candidate must stay under, in metres and radians per second. Leave them
	// zero to use 0.05 and 0.1.
	SleepLinearSpeed  float64
	SleepAngularSpeed float64
	// ConstraintSubsteps enables opt-in substepped constraint projection.
	// Zero preserves the legacy constraint solver and JSON spec digest.
	ConstraintSubsteps int `json:",omitempty"`
	// Topic is the hub event that physics/hubrunner broadcasts this world's
	// state on. It does not change the simulation. Default: empty, "sim:tick".
	Topic string `json:",omitempty"`
}

type bodyPairKey struct {
	a int
	b int
}

type islandWork struct {
	contactStart    int
	contactEnd      int
	contactNext     int
	contactCount    int
	constraintStart int
	constraintEnd   int
	constraintNext  int
	constraintCount int
}

type contactCacheKey struct {
	a int
	b int
}

type cachedContactPoint struct {
	LocalA         Vec3
	LocalB         Vec3
	NormalImpulse  float64
	TangentImpulse [2]float64
}

type cachedManifold struct {
	Points [4]cachedContactPoint
	Count  int
	// touchedStep is the step that last wrote this entry. cacheContactImpulses
	// compares it against World.steps to prune a manifold that broke this
	// step, without rebuilding the whole cache map from scratch.
	touchedStep uint64
}

type World struct {
	topic              string
	gravity            Vec3
	fixedTimestep      float64
	accumulator        float64
	solverIterations   int
	constraintSubsteps int
	broadphase         *SpatialHash
	bodies             []*RigidBody
	colliders          []*Collider
	contacts           []ContactManifold
	nextBodyIndex      int
	nextColliderIndex  int

	continuousCollision bool
	dynamicCCD          bool
	warmStart           bool
	// contactCache holds one *cachedManifold per live contact pair, keyed by
	// collider index. The map itself persists across steps; only a pair that
	// starts or breaks contact touches it, which is what keeps a resting
	// scene's cacheContactImpulses pass allocation-free. cachedManifold is
	// too large for Go's inline map value storage (over the runtime's 128
	// byte threshold), so a plain map[key]cachedManifold rebuilt every step
	// would heap-allocate one boxed value per contact per step; the pointer
	// plus free-list below amortizes that allocation to zero in steady state.
	contactCache map[contactCacheKey]*cachedManifold
	// cachePool recycles a *cachedManifold whose contact broke, so a new
	// contact elsewhere reuses the allocation instead of making one.
	cachePool         []*cachedManifold
	binaryContactKeys []contactCacheKey
	binaryIgnoredKeys []bodyPairKey
	constraints       []Constraint

	// solveState mirrors contacts one to one and holds the per-step solver
	// scratch. The backing array is reused, so a step allocates nothing here.
	solveState []contactSolveManifold
	// pseudoBodies lists the bodies the position pass moved this step. Both
	// slices keep their backing array between steps.
	pseudoBodies []*RigidBody

	sleepTime         float64
	sleepLinearSpeed  float64
	sleepAngularSpeed float64

	// steps counts fixed steps. broadphaseStep records the step whose poses
	// the grid holds, so the swept pass never queries a stale grid.
	steps          uint64
	broadphaseStep uint64
	// sweepTargets is the reused result buffer of the swept broadphase query.
	sweepTargets []*Collider

	// colliderVersion counts collider additions and removals. Queries compare
	// it with queryVersion to know when the query DBVHs need a rebuild
	// before answering.
	colliderVersion  uint64
	queryVersion     uint64
	queryBuilt       uint64
	queryTreesReady  bool
	staticQueryTree  dbvh
	movableQueryTree dbvh
	staticTracked    []staticQueryEntry
	movableTracked   []movableQueryEntry
	unboundedQuery   []*Collider
	// Query scratch. One query runs at a time, so these are shared.
	queryOut       []*Collider
	queryTris      []int
	queryContacts  []ContactManifold
	queryProbe     Collider
	castScratch    castQuery
	overlapScratch overlapQuery

	// triggerPairs is the sorted set of trigger pairs that touched in the
	// last step, triggerPrev the step before. triggerEvents holds the last
	// step's events. All three keep their backing arrays.
	triggerPairs   []triggerPair
	triggerPrev    []triggerPair
	triggerEvents  []TriggerEvent
	triggerHandler func(TriggerEvent)

	// characters lists the character controllers in creation order.
	characters         []*Character
	nextCharacterIndex int

	ignoredPairs map[bodyPairKey]struct{}

	// Island solver scratch buffers (reused across steps for zero allocations).
	islandParent   []int
	islandRank     []int
	islandWake     []bool
	islandCanSleep []bool
	islandSlow     []bool
	islandMinTimer []float64

	// Deterministic compact solver work grouped by dynamic-body islands.
	islandWorks          []islandWork
	islandRootWork       []int
	islandContactWork    []int
	islandConstraintWork []int

	// Dynamic CCD broadphase scratch buffers.
	ccdTree     dbvh
	ccdBodies   []*RigidBody
	ccdBoxes    []AABB
	ccdHits     []TOIResult
	ccdInitial  []ccdSavedPose
	ccdInvolved []bool
}

func DefaultWorldConfig() WorldConfig {
	return WorldConfig{
		Gravity:          Vec3{Y: -9.81},
		FixedTimestep:    1.0 / 60.0,
		SolverIterations: 8,
		BroadPhaseCell:   2,
	}
}

func NewWorld(config WorldConfig) *World {
	topic := config.Topic
	if config.Topic = ""; config == (WorldConfig{}) {
		config = DefaultWorldConfig()
	}
	if config.FixedTimestep <= 0 {
		config.FixedTimestep = 1.0 / 60.0
	}
	iterations := config.SolverIterations
	if iterations <= 0 {
		iterations = config.SolverIter
	}
	if iterations <= 0 {
		iterations = 8
	}
	if config.BroadPhaseCell <= 0 {
		config.BroadPhaseCell = 2
	}
	if config.SleepTime <= 0 {
		config.SleepTime = 0.5
	}
	if config.SleepLinearSpeed <= 0 {
		config.SleepLinearSpeed = 0.05
	}
	if config.SleepAngularSpeed <= 0 {
		config.SleepAngularSpeed = 0.1
	}
	w := &World{
		topic:               topic,
		gravity:             config.Gravity,
		fixedTimestep:       config.FixedTimestep,
		solverIterations:    iterations,
		constraintSubsteps:  config.ConstraintSubsteps,
		broadphase:          NewSpatialHash(config.BroadPhaseCell),
		continuousCollision: !config.DisableCCD,
		warmStart:           !config.DisableWarmStart,
		sleepTime:           config.SleepTime,
		sleepLinearSpeed:    config.SleepLinearSpeed,
		sleepAngularSpeed:   config.SleepAngularSpeed,
	}
	if w.warmStart {
		w.contactCache = make(map[contactCacheKey]*cachedManifold)
	}
	return w
}

func (w *World) AddBody(config BodyConfig) *RigidBody {
	body := NewRigidBody(config)
	w.nextBodyIndex++
	body.index = w.nextBodyIndex
	body.world = w
	w.bodies = append(w.bodies, body)
	for _, collider := range body.colliders {
		w.registerCollider(collider)
	}
	return body
}

func (w *World) AddCollider(config ColliderConfig) *Collider {
	collider := newCollider(nil, config)
	w.registerCollider(collider)
	return collider
}

func (w *World) Bodies() []*RigidBody {
	bodies := make([]*RigidBody, len(w.bodies))
	copy(bodies, w.bodies)
	return bodies
}

func (w *World) Colliders() []*Collider {
	colliders := make([]*Collider, len(w.colliders))
	copy(colliders, w.colliders)
	return colliders
}

func (w *World) DynamicBodies() []*RigidBody {
	bodies := make([]*RigidBody, 0, len(w.bodies))
	for _, body := range w.bodies {
		if body.IsDynamic() {
			bodies = append(bodies, body)
		}
	}
	return bodies
}

func (w *World) Contacts() []ContactManifold {
	contacts := make([]ContactManifold, len(w.contacts))
	copy(contacts, w.contacts)
	return contacts
}

// CandidatePairs returns the broadphase pairs for the current collider poses.
// The result is a fresh slice, so callers may keep it.
func (w *World) CandidatePairs() []ColliderPair {
	internal := w.broadphase.CandidatePairs(w.colliders)
	pairs := make([]ColliderPair, len(internal))
	copy(pairs, internal)
	return pairs
}

func (w *World) FixedTimestep() float64 {
	return w.fixedTimestep
}

func (w *World) Accumulator() float64 {
	return w.accumulator
}

func (w *World) Gravity() Vec3 {
	return w.gravity
}

// SetGravity replaces the world gravity and wakes every body, because a body
// asleep under the old gravity may have to fall under the new one.
func (w *World) SetGravity(gravity Vec3) {
	w.gravity = gravity
	w.WakeAll()
}

func (w *World) Step(elapsed float64) int {
	if elapsed <= 0 || w.fixedTimestep <= 0 {
		return 0
	}
	w.accumulator += elapsed

	// The tolerance must stay below the timestep: with a timestep at or
	// below epsilon, a zero accumulator satisfies accumulator+epsilon >= dt
	// and the loop would step forever. Keeping only a negative remainder
	// clamped to zero preserves genuine fractional remainders.
	tol := math.Min(epsilon, w.fixedTimestep*0.25)
	steps := 0
	for w.accumulator > 0 && w.accumulator+tol >= w.fixedTimestep {
		w.stepFixed(w.fixedTimestep)
		w.accumulator -= w.fixedTimestep
		if w.accumulator < 0 {
			w.accumulator = 0
		}
		steps++
	}
	return steps
}

func (w *World) StepFixed() {
	w.stepFixed(w.fixedTimestep)
}

// SetDynamicCCD enables or disables dynamic-vs-dynamic swept TOI resolution
// during Step and StepFixed.
func (w *World) SetDynamicCCD(enabled bool) {
	if w != nil {
		w.dynamicCCD = enabled
	}
}

// DynamicCCD reports whether dynamic-vs-dynamic swept TOI resolution is
// enabled during Step and StepFixed.
func (w *World) DynamicCCD() bool {
	return w != nil && w.dynamicCCD
}

func (w *World) stepFixed(dt float64) {
	w.steps++
	w.refreshInertia()
	w.integrateForces(dt)
	w.generateContacts()
	w.wakeTouchedBodies()
	w.prepareContacts()
	if w.warmStart {
		w.warmStartContacts()
	}
	w.prepareConstraints(dt)
	w.solveContactsAndConstraints(dt)
	if w.warmStart {
		w.cacheContactImpulses()
	}
	if w.dynamicCCD {
		w.integrateVelocitiesWithDynamicCCD(dt)
	} else {
		w.integrateVelocities(dt)
	}
	w.updateSleep(dt)
	w.updateTriggers()
}

// StepCount returns the number of fixed steps the world has run.
func (w *World) StepCount() uint64 {
	if w == nil {
		return 0
	}
	return w.steps
}

// wakeTouchedBodies wakes sleeping bodies whose connected-component island
// (spanning both contacts and constraints) contains a moving disturbance or an
// active constraint partner. A sleeping body takes no impulse, so it would sink
// through an arriving body or drift from an active joint without this pass.
func (w *World) wakeTouchedBodies() {
	n := len(w.bodies)
	if n == 0 {
		return
	}
	w.buildIslands()
	if cap(w.islandWake) < n {
		w.islandWake = make([]bool, n)
	}
	w.islandWake = w.islandWake[:n]
	for i := 0; i < n; i++ {
		w.islandWake[i] = false
	}

	for i := range w.contacts {
		manifold := &w.contacts[i]
		if manifold.IsTrigger() {
			continue
		}
		a, b := manifold.BodyA, manifold.BodyB
		// Wake only a sleeping island when an awake moving body disturbs it.
		if b != nil && b.IsDynamic() && b.IsSleeping() && bodyDisturbs(w, a) {
			w.islandWake[w.islandFind(b.islandPos)] = true
		}
		if a != nil && a.IsDynamic() && a.IsSleeping() && bodyDisturbs(w, b) {
			w.islandWake[w.islandFind(a.islandPos)] = true
		}
	}

	for _, c := range w.constraints {
		a, b := constraintBodies(c)
		if a == nil || b == nil {
			continue
		}
		if a.IsDynamic() && !a.IsSleeping() && b.IsDynamic() && b.IsSleeping() {
			w.islandWake[w.islandFind(b.islandPos)] = true
		}
		if b.IsDynamic() && !b.IsSleeping() && a.IsDynamic() && a.IsSleeping() {
			w.islandWake[w.islandFind(a.islandPos)] = true
		}
		if !a.IsDynamic() && bodyDisturbs(w, a) && b.IsDynamic() && b.IsSleeping() {
			w.islandWake[w.islandFind(b.islandPos)] = true
		}
		if !b.IsDynamic() && bodyDisturbs(w, b) && a.IsDynamic() && a.IsSleeping() {
			w.islandWake[w.islandFind(a.islandPos)] = true
		}
	}

	for _, body := range w.bodies {
		if body == nil || !body.IsDynamic() || !body.IsSleeping() {
			continue
		}
		if w.islandWake[w.islandFind(body.islandPos)] {
			body.Wake()
			body.refreshWorldInertia()
		}
	}
}

// bodyDisturbs reports whether a body moves fast enough to wake what it hits.
func bodyDisturbs(w *World, body *RigidBody) bool {
	if body == nil || body.IsSleeping() {
		return false
	}
	return body.Velocity.Len2() > w.sleepLinearSpeed*w.sleepLinearSpeed ||
		body.AngularVelocity.Len2() > w.sleepAngularSpeed*w.sleepAngularSpeed
}

// updateSleep puts connected-component simulation islands (spanning both
// contacts and constraints) to sleep once every body in the island can sleep
// and has stayed slow for long enough.
//
// Only a body whose BodyConfig sets CanSleep is eligible. Every other body
// keeps its island simulating, which preserves the behaviour callers had before.
func (w *World) updateSleep(dt float64) {
	if w.sleepTime <= 0 {
		return
	}
	n := len(w.bodies)
	if n == 0 {
		return
	}
	w.buildIslands()

	if cap(w.islandCanSleep) < n {
		w.islandCanSleep = make([]bool, n)
		w.islandSlow = make([]bool, n)
		w.islandMinTimer = make([]float64, n)
	}
	w.islandCanSleep = w.islandCanSleep[:n]
	w.islandSlow = w.islandSlow[:n]
	w.islandMinTimer = w.islandMinTimer[:n]
	for i := 0; i < n; i++ {
		w.islandCanSleep[i] = true
		w.islandSlow[i] = true
		w.islandMinTimer[i] = math.Inf(1)
	}

	linSq := float64(w.sleepLinearSpeed * w.sleepLinearSpeed)
	angSq := float64(w.sleepAngularSpeed * w.sleepAngularSpeed)
	for _, body := range w.bodies {
		if body == nil {
			continue
		}
		body.sleepBlocked = false
		body.sleepSlow = body.Velocity.Len2() <= linSq && body.AngularVelocity.Len2() <= angSq
		if !body.IsDynamic() || body.sleeping {
			continue
		}
		root := w.islandFind(body.islandPos)
		if !body.CanSleep {
			w.islandCanSleep[root] = false
		}
		if !body.sleepSlow {
			w.islandSlow[root] = false
		}
	}

	for i := range w.contacts {
		manifold := &w.contacts[i]
		if manifold.IsTrigger() {
			continue
		}
		a, b := manifold.BodyA, manifold.BodyB
		if a != nil && !a.IsDynamic() && !a.sleepSlow && b != nil && b.IsDynamic() && !b.sleeping {
			w.islandSlow[w.islandFind(b.islandPos)] = false
		}
		if b != nil && !b.IsDynamic() && !b.sleepSlow && a != nil && a.IsDynamic() && !a.sleeping {
			w.islandSlow[w.islandFind(a.islandPos)] = false
		}
	}

	for _, c := range w.constraints {
		a, b := constraintBodies(c)
		if a != nil && !a.IsDynamic() && !a.sleepSlow && b != nil && b.IsDynamic() && !b.sleeping {
			w.islandSlow[w.islandFind(b.islandPos)] = false
		}
		if b != nil && !b.IsDynamic() && !b.sleepSlow && a != nil && a.IsDynamic() && !a.sleeping {
			w.islandSlow[w.islandFind(a.islandPos)] = false
		}
	}

	for _, body := range w.bodies {
		if body == nil || !body.IsDynamic() || body.sleeping {
			continue
		}
		root := w.islandFind(body.islandPos)
		if !body.CanSleep || !w.islandCanSleep[root] || !w.islandSlow[root] {
			body.sleepBlocked = !w.islandSlow[root]
			body.sleepTimer = 0
			continue
		}
		body.sleepTimer += dt
		if body.sleepTimer < w.islandMinTimer[root] {
			w.islandMinTimer[root] = body.sleepTimer
		}
	}

	for _, body := range w.bodies {
		if body == nil || !body.CanSleep || !body.IsDynamic() || body.sleeping {
			continue
		}
		root := w.islandFind(body.islandPos)
		if w.islandCanSleep[root] && w.islandSlow[root] && w.islandMinTimer[root] >= w.sleepTime {
			body.sleeping = true
			body.sleepTimer = 0
			body.Velocity = Vec3{}
			body.AngularVelocity = Vec3{}
		}
	}
}

func (w *World) buildIslands() {
	n := len(w.bodies)
	if cap(w.islandParent) < n {
		w.islandParent = make([]int, n)
		w.islandRank = make([]int, n)
	}
	w.islandParent = w.islandParent[:n]
	w.islandRank = w.islandRank[:n]
	for i, body := range w.bodies {
		w.islandParent[i] = i
		w.islandRank[i] = 0
		if body != nil {
			body.islandPos = i
		}
	}
	for i := range w.contacts {
		manifold := &w.contacts[i]
		if manifold.IsTrigger() {
			continue
		}
		w.unionIslandBodies(manifold.BodyA, manifold.BodyB)
	}
	for _, c := range w.constraints {
		a, b := constraintBodies(c)
		w.unionIslandBodies(a, b)
	}
}

// buildIslandWork packs contacts and constraints into contiguous, deterministic
// ranges. Island order follows the first dynamic body in World.bodies; work
// within an island preserves the source contact/constraint order.
func (w *World) buildIslandWork() {
	w.buildIslands()
	n := len(w.bodies)
	if cap(w.islandRootWork) < n {
		w.islandRootWork = make([]int, n)
	} else {
		w.islandRootWork = w.islandRootWork[:n]
	}
	for i := range w.islandRootWork {
		w.islandRootWork[i] = -1
	}
	w.islandWorks = w.islandWorks[:0]

	for i, body := range w.bodies {
		if body == nil || !body.IsDynamic() {
			continue
		}
		root := w.islandFind(i)
		if w.islandRootWork[root] == -1 {
			w.islandRootWork[root] = len(w.islandWorks)
			w.islandWorks = append(w.islandWorks, islandWork{})
		}
	}

	for i := range w.contacts {
		manifold := &w.contacts[i]
		if manifold.IsTrigger() {
			continue
		}
		work := w.islandWorkForBody(manifold.BodyA)
		if work < 0 {
			work = w.islandWorkForBody(manifold.BodyB)
		}
		if work >= 0 {
			w.islandWorks[work].contactCount++
		}
	}

	orphanWork := -1
	for _, c := range w.constraints {
		if c == nil {
			continue
		}
		a, b := constraintBodies(c)
		work := w.islandWorkForBody(a)
		if work < 0 {
			work = w.islandWorkForBody(b)
		}
		if work < 0 {
			if orphanWork < 0 {
				orphanWork = len(w.islandWorks)
				w.islandWorks = append(w.islandWorks, islandWork{})
			}
			work = orphanWork
		}
		w.islandWorks[work].constraintCount++
	}

	contactTotal, constraintTotal := 0, 0
	for i := range w.islandWorks {
		work := &w.islandWorks[i]
		work.contactStart = contactTotal
		work.contactEnd = contactTotal + work.contactCount
		work.contactNext = work.contactStart
		contactTotal = work.contactEnd
		work.constraintStart = constraintTotal
		work.constraintEnd = constraintTotal + work.constraintCount
		work.constraintNext = work.constraintStart
		constraintTotal = work.constraintEnd
	}
	if cap(w.islandContactWork) < contactTotal {
		w.islandContactWork = make([]int, contactTotal)
	} else {
		w.islandContactWork = w.islandContactWork[:contactTotal]
	}
	if cap(w.islandConstraintWork) < constraintTotal {
		w.islandConstraintWork = make([]int, constraintTotal)
	} else {
		w.islandConstraintWork = w.islandConstraintWork[:constraintTotal]
	}

	for i := range w.contacts {
		manifold := &w.contacts[i]
		if manifold.IsTrigger() {
			continue
		}
		workIndex := w.islandWorkForBody(manifold.BodyA)
		if workIndex < 0 {
			workIndex = w.islandWorkForBody(manifold.BodyB)
		}
		if workIndex >= 0 {
			work := &w.islandWorks[workIndex]
			w.islandContactWork[work.contactNext] = i
			work.contactNext++
		}
	}

	orphanWork = -1
	for i, c := range w.constraints {
		if c == nil {
			continue
		}
		a, b := constraintBodies(c)
		workIndex := w.islandWorkForBody(a)
		if workIndex < 0 {
			workIndex = w.islandWorkForBody(b)
		}
		if workIndex < 0 {
			if orphanWork < 0 {
				orphanWork = len(w.islandWorks) - 1
			}
			workIndex = orphanWork
		}
		work := &w.islandWorks[workIndex]
		w.islandConstraintWork[work.constraintNext] = i
		work.constraintNext++
	}
}

func (w *World) islandWorkForBody(body *RigidBody) int {
	if body == nil || !body.IsDynamic() {
		return -1
	}
	pos := body.islandPos
	if pos < 0 || pos >= len(w.bodies) || w.bodies[pos] != body {
		return -1
	}
	root := w.islandFind(pos)
	if root < 0 || root >= len(w.islandRootWork) {
		return -1
	}
	return w.islandRootWork[root]
}

func (w *World) unionIslandBodies(a, b *RigidBody) {
	if a == nil || b == nil || a == b || !a.IsDynamic() || !b.IsDynamic() {
		return
	}
	w.islandUnion(a.islandPos, b.islandPos)
}

func (w *World) islandFind(x int) int {
	for w.islandParent[x] != x {
		w.islandParent[x] = w.islandParent[w.islandParent[x]]
		x = w.islandParent[x]
	}
	return x
}

func (w *World) islandUnion(a, b int) {
	ra := w.islandFind(a)
	rb := w.islandFind(b)
	if ra == rb {
		return
	}
	if w.islandRank[ra] < w.islandRank[rb] {
		ra, rb = rb, ra
	}
	w.islandParent[rb] = ra
	if w.islandRank[ra] == w.islandRank[rb] {
		w.islandRank[ra]++
	}
}

func orderedBodyPairKey(a, b int) bodyPairKey {
	if b < a {
		a, b = b, a
	}
	return bodyPairKey{a: a, b: b}
}

// IgnorePair disables narrowphase and broadphase collisions between bodies a and b
// within this world, waking any sleeping simulation island connected to a or b.
func (w *World) IgnorePair(a, b *RigidBody) {
	if w == nil || a == nil || b == nil || a == b || a.world != w || b.world != w {
		return
	}
	if w.ignoredPairs == nil {
		w.ignoredPairs = make(map[bodyPairKey]struct{})
	}
	key := orderedBodyPairKey(a.index, b.index)
	if _, exists := w.ignoredPairs[key]; exists {
		return
	}
	w.ignoredPairs[key] = struct{}{}
	w.wakeIslandsOf(a, b)
}

func (w *World) wakeIslandsOf(a, b *RigidBody) {
	if w == nil || len(w.bodies) == 0 {
		return
	}
	hasSleeping := false
	for _, body := range w.bodies {
		if body != nil && body.IsDynamic() && body.IsSleeping() {
			hasSleeping = true
			break
		}
	}
	if !hasSleeping {
		return
	}
	w.buildIslands()
	rootA := -1
	if a != nil && a.IsDynamic() && a.islandPos >= 0 && a.islandPos < len(w.bodies) {
		rootA = w.islandFind(a.islandPos)
	}
	rootB := -1
	if b != nil && b.IsDynamic() && b.islandPos >= 0 && b.islandPos < len(w.bodies) {
		rootB = w.islandFind(b.islandPos)
	}
	for _, body := range w.bodies {
		if body == nil || !body.IsDynamic() || !body.IsSleeping() {
			continue
		}
		root := w.islandFind(body.islandPos)
		if root == rootA || root == rootB {
			body.Wake()
			body.refreshWorldInertia()
		}
	}
}

// UnignorePair re-enables collisions between bodies a and b previously suppressed
// by IgnorePair.
func (w *World) UnignorePair(a, b *RigidBody) {
	if w == nil || a == nil || b == nil || len(w.ignoredPairs) == 0 {
		return
	}
	delete(w.ignoredPairs, orderedBodyPairKey(a.index, b.index))
}

// IsPairIgnored reports whether collisions between a and b are suppressed by IgnorePair.
func (w *World) IsPairIgnored(a, b *RigidBody) bool {
	if w == nil || a == nil || b == nil || len(w.ignoredPairs) == 0 || a.world != w || b.world != w {
		return false
	}
	_, ignored := w.ignoredPairs[orderedBodyPairKey(a.index, b.index)]
	return ignored
}

func (w *World) pruneIgnoredPairsForBody(bodyIndex int) {
	if w == nil || len(w.ignoredPairs) == 0 || bodyIndex == 0 {
		return
	}
	//gosx:allow map-range deletes entries matching a removed body index, so order does not matter
	for key := range w.ignoredPairs {
		if key.a == bodyIndex || key.b == bodyIndex {
			delete(w.ignoredPairs, key)
		}
	}
}

// WakeAll wakes every sleeping body. Call it after changing the world in a way
// the contact pass cannot see, such as teleporting geometry.
func (w *World) WakeAll() {
	if w == nil {
		return
	}
	for _, body := range w.bodies {
		body.Wake()
	}
}

// refreshInertia rebuilds the world inverse inertia tensor of every dynamic
// body from its current rotation. Contacts and constraints both read it, so it
// must run before contact generation.
func (w *World) refreshInertia() {
	for _, body := range w.bodies {
		if body == nil || !body.IsDynamic() || body.IsSleeping() {
			continue
		}
		body.refreshWorldInertia()
	}
}

func (w *World) prepareConstraints(dt float64) {
	for _, c := range w.constraints {
		if c == nil {
			continue
		}
		a, b := constraintBodies(c)
		if constraintActive(a, b) {
			c.Prepare(dt)
		}
	}
	w.buildIslandWork()
}

// solveContactsAndConstraints runs the interleaved sequential-impulse solver
// for contacts and constraints. Constraints and contacts share the same
// iteration budget; each iteration runs all contact impulses then all
// constraint impulses, which is the standard Box2D-style ordering.
func (w *World) solveContactsAndConstraints(dt float64) {
	if len(w.islandWorks) == 0 && (len(w.contacts) > 0 || len(w.constraints) > 0) {
		w.buildIslandWork()
	}
	iterations := w.solverIterations
	if iterations <= 0 {
		iterations = 1
	}
	for iter := 0; iter < iterations; iter++ {
		w.solveIslandContactVelocities()
		for workIndex := range w.islandWorks {
			work := &w.islandWorks[workIndex]
			for i := work.constraintStart; i < work.constraintEnd; i++ {
				c := w.constraints[w.islandConstraintWork[i]]
				if c != nil {
					c.SolveVelocity()
				}
			}
		}
	}
	w.solveContactPositions(dt)
	if w.constraintSubsteps > 1 && dt > 0 {
		// Keep constraints without an XPBD position solver on their legacy
		// position-iteration path. XPBD constraints (distance, hinge, fixed,
		// prismatic, and cone-twist) opt into substepped projection; do not
		// also apply their full-step NGS correction first.
		for workIndex := range w.islandWorks {
			work := &w.islandWorks[workIndex]
			for i := work.constraintStart; i < work.constraintEnd; i++ {
				c := w.constraints[w.islandConstraintWork[i]]
				if xpbd, ok := c.(xpbdConstraint); ok {
					xpbd.resetXPBD()
				} else {
					for iter := 0; iter < positionIterations; iter++ {
						c.SolvePosition()
					}
				}
			}
		}
		dtSub := dt / float64(w.constraintSubsteps)
		for step := 0; step < w.constraintSubsteps; step++ {
			for workIndex := range w.islandWorks {
				work := &w.islandWorks[workIndex]
				for i := work.constraintStart; i < work.constraintEnd; i++ {
					if xpbd, ok := w.constraints[w.islandConstraintWork[i]].(xpbdConstraint); ok {
						xpbd.solveXPBDPosition(dtSub)
					}
				}
			}
		}
	} else {
		for iter := 0; iter < positionIterations; iter++ {
			for workIndex := range w.islandWorks {
				work := &w.islandWorks[workIndex]
				for i := work.constraintStart; i < work.constraintEnd; i++ {
					c := w.constraints[w.islandConstraintWork[i]]
					if c != nil {
						c.SolvePosition()
					}
				}
			}
		}
	}
}

// solveContactPositions removes the remaining overlap with a pseudo velocity
// pass, then integrates the pseudo velocities into positions and rotations.
//
// The pass gives a body an angular correction as well as a linear one, so a box
// that lands on one corner rotates down onto its face instead of sinking.
func (w *World) solveContactPositions(dt float64) {
	if dt <= 0 || len(w.contacts) == 0 {
		return
	}
	w.pseudoBodies = w.pseudoBodies[:0]
	for iter := 0; iter < positionIterations; iter++ {
		w.pseudoBodies = w.solveIslandContactPositions(dt, w.pseudoBodies)
	}
	for i, body := range w.pseudoBodies {
		if body.pseudoVelocity.Len2() > 0 {
			body.Position = body.Position.Add(body.pseudoVelocity.Mul(dt))
		}
		if speed := body.pseudoAngular.Len(); speed > epsilon {
			delta := QuatFromAxisAngle(body.pseudoAngular.Div(speed), float64(speed*dt))
			body.Rotation = delta.Mul(body.Rotation).Normalize()
			body.refreshWorldInertia()
		}
		body.pseudoVelocity = Vec3{}
		body.pseudoAngular = Vec3{}
		body.pseudoActive = false
		// Drop the reference so a removed body can be collected.
		w.pseudoBodies[i] = nil
	}
	w.pseudoBodies = w.pseudoBodies[:0]
}

// warmStartContacts seeds newly-generated contact manifolds with cached
// normal impulses from the previous frame and applies those impulses to body
// velocities. This accelerates convergence on stable stacks where the solver
// otherwise has to rebuild equilibrium from zero each tick.
//
// Matching: for each new contact point, find the cached point with the closest
// (LocalA, LocalB) pair within a tolerance. Matched points inherit the cached
// normal and friction impulses; unmatched points start from zero.
//
// The friction basis is derived from the contact normal alone, so a cached
// friction impulse still names the same direction on the next step. That is
// what lets a resting stack hold its lateral grip without rebuilding it.
func (w *World) warmStartContacts() {
	if w.contactCache == nil {
		return
	}
	const matchToleranceSq = 0.04 * 0.04 // 4cm in combined-local distance

	for mi := range w.contacts {
		m := &w.contacts[mi]
		state := &w.solveState[mi]
		if !state.active {
			continue
		}
		key := manifoldCacheKey(m)
		cached, ok := w.contactCache[key]
		if !ok {
			continue
		}
		for pi := 0; pi < state.count; pi++ {
			p := &m.Points[pi]
			slot := &state.points[pi]
			best := -1
			bestDist := matchToleranceSq
			for ci := 0; ci < cached.Count; ci++ {
				c := cached.Points[ci]
				d := p.LocalA.Sub(c.LocalA).Len2() + p.LocalB.Sub(c.LocalB).Len2()
				if d < bestDist {
					bestDist = d
					best = ci
				}
			}
			if best < 0 {
				continue
			}
			seededNormal := cached.Points[best].NormalImpulse
			seededTangent := cached.Points[best].TangentImpulse
			if seededNormal <= 0 {
				continue
			}
			p.NormalImpulse = seededNormal
			p.TangentImpulse = seededTangent
			impulse := state.normal.Mul(seededNormal).
				Add(state.tangent[0].Mul(seededTangent[0])).
				Add(state.tangent[1].Mul(seededTangent[1]))
			applyImpulseAtOffset(m.BodyA, impulse.Neg(), slot.rA)
			applyImpulseAtOffset(m.BodyB, impulse, slot.rB)
		}
	}
}

// cacheContactImpulses stores the post-solve normal impulses keyed by
// collider pair for warm-starting the next frame.
//
// The map persists across steps instead of being rebuilt: a pair already
// cached gets its entry updated in place, a new pair takes a *cachedManifold
// from the pool (or allocates one, the only case that can allocate), and
// pruneContactCache below removes a pair that broke this step. A resting
// scene touches the same pairs every step, so after the first few steps this
// pass allocates nothing.
func (w *World) cacheContactImpulses() {
	if w.contactCache == nil {
		w.contactCache = make(map[contactCacheKey]*cachedManifold)
	}
	for mi := range w.contacts {
		m := &w.contacts[mi]
		if m.IsTrigger() || m.PointCount == 0 {
			continue
		}
		key := manifoldCacheKey(m)
		cm, ok := w.contactCache[key]
		if !ok {
			cm = w.takeCacheEntry()
			w.contactCache[key] = cm
		}
		cm.Count = 0
		for pi := 0; pi < m.PointCount; pi++ {
			cm.Points[cm.Count] = cachedContactPoint{
				LocalA:         m.Points[pi].LocalA,
				LocalB:         m.Points[pi].LocalB,
				NormalImpulse:  m.Points[pi].NormalImpulse,
				TangentImpulse: m.Points[pi].TangentImpulse,
			}
			cm.Count++
		}
		cm.touchedStep = w.steps
	}
	w.pruneContactCache()
}

// takeCacheEntry returns a *cachedManifold from the free list, or a fresh one
// when the list is empty. The fresh-allocation case only happens the first
// time a given collider-pair count grows past what the world has ever held
// live at once.
func (w *World) takeCacheEntry() *cachedManifold {
	if n := len(w.cachePool); n > 0 {
		entry := w.cachePool[n-1]
		w.cachePool[n-1] = nil
		w.cachePool = w.cachePool[:n-1]
		return entry
	}
	return &cachedManifold{}
}

// pruneContactCache removes a cache entry this step's contact pass did not
// touch, which means the pair no longer overlaps, and returns the entry to
// the pool. Ranging the map costs time proportional to the live pair count
// but allocates nothing, unlike the map-rebuild this replaced.
func (w *World) pruneContactCache() {
	//gosx:allow map-range pooled entries are interchangeable: reuse rewrites Count, Points[:Count] and touchedStep, the only fields read
	for key, cm := range w.contactCache {
		if cm.touchedStep == w.steps {
			continue
		}
		delete(w.contactCache, key)
		w.cachePool = append(w.cachePool, cm)
	}
}

func manifoldCacheKey(m *ContactManifold) contactCacheKey {
	ai, bi := 0, 0
	if m.ColliderA != nil {
		ai = m.ColliderA.index
	}
	if m.ColliderB != nil {
		bi = m.ColliderB.index
	}
	if bi < ai {
		ai, bi = bi, ai
	}
	return contactCacheKey{a: ai, b: bi}
}

func (w *World) integrateForces(dt float64) {
	for _, body := range w.bodies {
		if !body.IsDynamic() || body.IsSleeping() {
			body.clearForces()
			continue
		}
		acceleration := w.gravity.Add(body.force.Mul(body.InvMass))
		body.Velocity = body.Velocity.Add(acceleration.Mul(dt))
		if !body.invInertiaWorld.isZero() && body.torque.Len2() > 0 {
			// Angular acceleration is the inverse inertia tensor applied to the
			// torque, not the torque divided by mass.
			body.AngularVelocity = body.AngularVelocity.
				Add(body.invInertiaWorld.mul(body.torque).Mul(dt))
		}
		body.Velocity = body.Velocity.Mul(dampingFactor(body.LinearDamping, dt))
		body.AngularVelocity = body.AngularVelocity.Mul(dampingFactor(body.AngularDamping, dt))
		body.clearForces()
	}
}

func (w *World) generateContacts() {
	pairs := w.broadphase.CandidatePairs(w.colliders)
	w.broadphaseStep = w.steps
	w.contacts = w.contacts[:0]
	for _, pair := range pairs {
		w.contacts = CollideAll(pair.A, pair.B, w.contacts)
	}
}

// ensureBroadphase rebuilds the grid when the current step has not filled it
// yet. The swept pass reads the static cell map, and a stale map would let a
// fast body pass through geometry.
func (w *World) ensureBroadphase() {
	if w.broadphaseStep == w.steps && w.broadphase.Built() > 0 {
		return
	}
	w.broadphase.Rebuild(w.colliders)
	w.broadphaseStep = w.steps
}

func (w *World) integrateVelocities(dt float64) {
	for _, body := range w.bodies {
		if !body.IsDynamic() || body.IsSleeping() {
			continue
		}
		displacement := body.Velocity.Mul(dt)
		swept := false
		if w.continuousCollision && bodyNeedsSweep(body, displacement) {
			w.ensureBroadphase()
			if hit, ok := w.sweepBody(body, displacement); ok {
				totalDist := displacement.Len()
				travel := maxFloat(0, hit.Distance-ccdSlop)
				if totalDist > epsilon {
					body.Position = body.Position.Add(displacement.Div(totalDist).Mul(travel))
				}
				resolveCCDVelocity(body, hit)
				remFrac := 1 - travel/maxFloat(totalDist, epsilon)
				if remFrac > 1e-6 && body.Velocity.Len2() > epsilon {
					remDisp := body.Velocity.Mul(float64(dt * remFrac))
					if hit2, ok2 := w.sweepBody(body, remDisp); ok2 {
						remDist := remDisp.Len()
						travel2 := maxFloat(0, hit2.Distance-ccdSlop)
						if remDist > epsilon {
							body.Position = body.Position.Add(remDisp.Div(remDist).Mul(travel2))
						}
						resolveCCDVelocity(body, hit2)
					} else {
						body.Position = body.Position.Add(remDisp)
					}
				}
				swept = true
			}
		}
		if !swept {
			body.Position = body.Position.Add(displacement)
		}
		angularSpeed := body.AngularVelocity.Len()
		if angularSpeed > epsilon {
			delta := QuatFromAxisAngle(body.AngularVelocity.Div(angularSpeed), float64(angularSpeed*dt))
			body.Rotation = delta.Mul(body.Rotation).Normalize()
			body.refreshWorldInertia()
		}
	}
}

func (w *World) registerCollider(collider *Collider) {
	if collider == nil {
		return
	}
	if collider.index == 0 {
		w.nextColliderIndex++
		collider.index = w.nextColliderIndex
	}
	w.colliders = append(w.colliders, collider)
	w.colliderVersion++
}

func dampingFactor(damping, dt float64) float64 {
	if damping <= 0 {
		return 1
	}
	return maxFloat(0, 1-float64(damping*dt))
}

// Topic returns the WorldConfig.Topic the world was built with.
func (w *World) Topic() string {
	if w == nil {
		return ""
	}
	return w.topic
}

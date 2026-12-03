// Package bus provides a typed multi-stage GPU compute graph bus layered over
// m31labs.dev/gosx/render/compute and m31labs.dev/gosx/render/gpu.
//
// It manages typed buffer and 3D texture handles, ping-pong A/B state,
// indirect dispatch descriptors, deterministic topological scheduling, and
// Metal-safe command-buffer chunking annotations.
package bus

import (
	"fmt"
	"sort"
	"strings"

	"m31labs.dev/gosx/render/compute"
	"m31labs.dev/gosx/render/gpu"
)

// DefaultMaxPassesPerCommandBuffer matches the Metal command-buffer safety
// budget (< 64 compute passes per command buffer) used by the WebGPU runtime.
const DefaultMaxPassesPerCommandBuffer = 48

// IndirectDispatchArgsStride is the byte size of a WebGPU indirect compute
// dispatch buffer: [workgroupCountX, workgroupCountY, workgroupCountZ] (3 x u32).
const IndirectDispatchArgsStride = 12

// ResourceKind identifies the concrete GPU resource family of a typed handle.
type ResourceKind uint8

const (
	KindInvalid ResourceKind = iota
	KindBuffer
	KindTexture3D
)

// String returns the canonical name of the resource kind.
func (k ResourceKind) String() string {
	switch k {
	case KindBuffer:
		return "buffer"
	case KindTexture3D:
		return "texture_3d"
	default:
		return "invalid"
	}
}

// ElementType names the WGSL/bus scalar or vector type stored in a typed buffer.
type ElementType string

const (
	ElemF32   ElementType = "f32"
	ElemU32   ElementType = "u32"
	ElemI32   ElementType = "i32"
	ElemVec2F ElementType = "vec2<f32>"
	ElemVec3F ElementType = "vec3<f32>"
	ElemVec4F ElementType = "vec4<f32>"
	ElemVec4U ElementType = "vec4<u32>"
	ElemMat4F ElementType = "mat4x4<f32>"
)

// ByteSize returns the tight element byte size for standard ElementType values,
// or 0 if custom.
func (e ElementType) ByteSize() int {
	switch e {
	case ElemF32, ElemU32, ElemI32:
		return 4
	case ElemVec2F:
		return 8
	case ElemVec3F:
		return 12
	case ElemVec4F, ElemVec4U:
		return 16
	case ElemMat4F:
		return 64
	default:
		return 0
	}
}

// Texture3DUsage is a bitset of GPU usages valid for a 3D voxel texture.
type Texture3DUsage uint32

const (
	Texture3DUsageSampled Texture3DUsage = 1 << 0
	Texture3DUsageStorage Texture3DUsage = 1 << 1
	Texture3DUsageCopyDst Texture3DUsage = 1 << 2
	Texture3DUsageCopySrc Texture3DUsage = 1 << 3
)

// Has reports whether u includes bit.
func (u Texture3DUsage) Has(bit Texture3DUsage) bool { return u&bit == bit }

// HandleID uniquely identifies a registered resource on a GraphBus.
type HandleID uint64

// BufferHandle is a typed handle to a GPU buffer registered on a GraphBus.
type BufferHandle struct {
	ID           HandleID
	Name         string
	Role         compute.ResourceRole
	ElementType  ElementType
	ElementBytes int
	Count        int
	Usage        gpu.BufferUsage
	Layout       compute.ElementLayout
	PingPongSlot string
}

// ByteSize returns the aligned allocation byte size of the buffer (at least 16).
func (h BufferHandle) ByteSize() int {
	stride := h.ElementBytes
	if stride <= 0 && h.Layout.Stride > 0 {
		stride = h.Layout.Stride
	}
	if stride <= 0 {
		stride = h.ElementType.ByteSize()
	}
	if stride <= 0 || h.Count <= 0 {
		return 0
	}
	raw := stride * h.Count
	aligned := ((raw + 3) / 4) * 4
	if aligned < 16 {
		return 16
	}
	return aligned
}

// ToGPUResource projects this typed handle into a render/compute.GPUResource
// wrapping a concrete gpu.Buffer.
func (h BufferHandle) ToGPUResource(buf gpu.Buffer, access compute.Access) compute.GPUResource {
	layout := h.Layout
	if layout.Stride == 0 && h.ElementBytes > 0 {
		layout.Stride = h.ElementBytes
	}
	return compute.GPUResource{
		Name:    h.Name,
		Buffer:  buf,
		Role:    h.Role,
		Element: layout,
		Count:   h.Count,
		Access:  access,
	}
}

// Texture3DHandle is a typed handle to a 3D GPU texture registered on a GraphBus.
type Texture3DHandle struct {
	ID           HandleID
	Name         string
	Width        int
	Height       int
	Depth        int
	MipLevels    int
	Format       gpu.TextureFormat
	Usage        Texture3DUsage
	Role         compute.ResourceRole
	PingPongSlot string
}

// VoxelCount returns Width * Height * Depth.
func (h Texture3DHandle) VoxelCount() int {
	if h.Width <= 0 || h.Height <= 0 || h.Depth <= 0 {
		return 0
	}
	return h.Width * h.Height * h.Depth
}

// ToGPUResource projects this typed handle into a render/compute.GPUResource
// wrapping concrete gpu.Texture / gpu.TextureView handles.
func (h Texture3DHandle) ToGPUResource(tex gpu.Texture, view gpu.TextureView, access compute.Access) compute.GPUResource {
	return compute.GPUResource{
		Name:        h.Name,
		Texture:     tex,
		TextureView: view,
		Role:        h.Role,
		Count:       h.VoxelCount(),
		Access:      access,
	}
}

// IndirectDispatchArgsLayout returns the canonical 12-byte compute indirect
// dispatch buffer layout: [workgroupCountX, workgroupCountY, workgroupCountZ].
func IndirectDispatchArgsLayout() compute.ElementLayout {
	return compute.ElementLayout{
		Stride: IndirectDispatchArgsStride,
		Fields: []compute.FieldDesc{
			{Name: "workgroupCountX", Location: 0, Offset: 0, Format: gpu.VertexFormatUint32},
			{Name: "workgroupCountY", Location: 1, Offset: 4, Format: gpu.VertexFormatUint32},
			{Name: "workgroupCountZ", Location: 2, Offset: 8, Format: gpu.VertexFormatUint32},
		},
	}
}

// PingPongPair tracks alternating front/back handles for multi-stage simulation
// state without raw pointer aliasing hazards.
type PingPongPair struct {
	Name   string
	Kind   ResourceKind
	Front  string
	Back   string
	Parity uint64
}

// ReadTarget returns the resource name to sample/read in the current parity.
func (p PingPongPair) ReadTarget() string {
	if p.Parity%2 == 0 {
		return p.Front
	}
	return p.Back
}

// WriteTarget returns the resource name to mutate/write in the current parity.
func (p PingPongPair) WriteTarget() string {
	if p.Parity%2 == 0 {
		return p.Back
	}
	return p.Front
}

// Swap advances parity by one step.
func (p *PingPongPair) Swap() {
	if p != nil {
		p.Parity++
	}
}

// DispatchKind selects direct or GPU-indirect compute dispatch.
type DispatchKind uint8

const (
	DispatchDirect DispatchKind = iota
	DispatchIndirect
)

// IndirectDispatchDesc describes a dispatchWorkgroupsIndirect source buffer
// and byte offset.
type IndirectDispatchDesc struct {
	BufferHandle string
	ByteOffset   int
}

// DispatchDesc specifies either direct workgroup counts, domain/workgroup
// dimensions (auto-ceiled), or an indirect dispatch descriptor.
type DispatchDesc struct {
	Kind          DispatchKind
	Workgroups    [3]uint32
	DomainSize    [3]uint32
	WorkgroupSize [3]uint32
	Indirect      *IndirectDispatchDesc
}

// ResolveWorkgroups returns concrete [x,y,z] workgroup counts for direct
// dispatches.
func (d DispatchDesc) ResolveWorkgroups() ([3]uint32, error) {
	if d.Kind == DispatchIndirect {
		if d.Indirect == nil || strings.TrimSpace(d.Indirect.BufferHandle) == "" {
			return [3]uint32{}, fmt.Errorf("bus: indirect dispatch requires BufferHandle")
		}
		if d.Indirect.ByteOffset < 0 || d.Indirect.ByteOffset%4 != 0 {
			return [3]uint32{}, fmt.Errorf("bus: indirect dispatch ByteOffset %d must be non-negative and 4-byte aligned", d.Indirect.ByteOffset)
		}
		return [3]uint32{}, nil
	}
	if d.Workgroups[0] > 0 || d.Workgroups[1] > 0 || d.Workgroups[2] > 0 {
		x, y, z := d.Workgroups[0], d.Workgroups[1], d.Workgroups[2]
		if x == 0 {
			x = 1
		}
		if y == 0 {
			y = 1
		}
		if z == 0 {
			z = 1
		}
		return [3]uint32{x, y, z}, nil
	}
	if d.DomainSize[0] > 0 && d.WorkgroupSize[0] > 0 {
		wx := d.WorkgroupSize[0]
		wy := maxU32(d.WorkgroupSize[1], 1)
		wz := maxU32(d.WorkgroupSize[2], 1)
		dx := d.DomainSize[0]
		dy := maxU32(d.DomainSize[1], 1)
		dz := maxU32(d.DomainSize[2], 1)
		return [3]uint32{
			(dx + wx - 1) / wx,
			(dy + wy - 1) / wy,
			(dz + wz - 1) / wz,
		}, nil
	}
	return [3]uint32{}, fmt.Errorf("bus: direct dispatch requires positive Workgroups or DomainSize/WorkgroupSize")
}

func maxU32(a, b uint32) uint32 {
	if a > b {
		return a
	}
	return b
}

// BindingKind identifies how a compute shader stage accesses a resource slot.
type BindingKind uint8

const (
	BindUniform BindingKind = iota
	BindStorageRead
	BindStorageRW
	BindSampledTexture3D
	BindStorageTexture3D
	BindIndirectArgs
)

// BindingDesc binds a resource (or ping-pong pair slot) to a WGSL binding index.
type BindingDesc struct {
	Slot         int
	Name         string
	Resource     string
	PingPongPair string
	PingPongSide string // "read" or "write" when PingPongPair is set
	Kind         BindingKind
	MipLevel     int
}

// StageDesc declares one compute stage on a GraphBus.
type StageDesc struct {
	Name      string
	Phase     compute.PassPhase
	Order     int
	Kernel    string
	Entry     string
	Bindings  []BindingDesc
	DependsOn []string
	Dispatch  DispatchDesc
	SwapAfter []string
	Condition string
}

// ResolvedBinding records concrete resource resolution for one stage execution.
type ResolvedBinding struct {
	Slot         int
	Name         string
	Resource     string
	Kind         BindingKind
	Access       compute.Access
	ResourceKind ResourceKind
	MipLevel     int
}

// BarrierHint flags a GPU pipeline barrier or hazard transition needed before a stage.
type BarrierHint struct {
	Resource string
	From     compute.Access
	To       compute.Access
}

// ScheduledStage is a compiled, topologically ordered compute stage in a SchedulePlan.
type ScheduledStage struct {
	StageIndex   int
	CommandChunk int
	Desc         StageDesc
	Workgroups   [3]uint32
	Bindings     []ResolvedBinding
	Barriers     []BarrierHint
	SwapAfter    []string
}

// SchedulePlan is the validated, deterministic execution plan produced by GraphBus.Compile.
type SchedulePlan struct {
	Stages                    []ScheduledStage
	ChunkCount                int
	MaxPassesPerCommandBuffer int
	InitialPingPongParity     map[string]uint64
	FinalPingPongParity       map[string]uint64
	HasIndirectDispatches     bool
}

type busResource struct {
	kind  ResourceKind
	buf   *BufferHandle
	tex3d *Texture3DHandle
}

// GraphBus holds typed compute resources, ping-pong pairs, and compute stages
// for deterministic multi-stage GPU graph compilation.
type GraphBus struct {
	nextID                    HandleID
	resources                 map[string]busResource
	pingPongs                 map[string]*PingPongPair
	stages                    []StageDesc
	stageNames                map[string]int
	maxPassesPerCommandBuffer int
}

// NewGraphBus creates an empty typed compute graph bus.
func NewGraphBus() *GraphBus {
	return &GraphBus{
		nextID:                    1,
		resources:                 make(map[string]busResource),
		pingPongs:                 make(map[string]*PingPongPair),
		stageNames:                make(map[string]int),
		maxPassesPerCommandBuffer: DefaultMaxPassesPerCommandBuffer,
	}
}

// SetMaxPassesPerCommandBuffer configures the Metal-safe command-buffer chunk limit.
func (b *GraphBus) SetMaxPassesPerCommandBuffer(limit int) error {
	if limit < 1 {
		return fmt.Errorf("bus: max passes per command buffer must be >= 1, got %d", limit)
	}
	b.maxPassesPerCommandBuffer = limit
	return nil
}

// RegisterBuffer registers a typed GPU buffer descriptor on the bus.
func (b *GraphBus) RegisterBuffer(desc BufferHandle) (BufferHandle, error) {
	name := strings.TrimSpace(desc.Name)
	if name == "" {
		return BufferHandle{}, fmt.Errorf("bus: buffer name must not be empty")
	}
	if _, exists := b.resources[name]; exists {
		return BufferHandle{}, fmt.Errorf("bus: duplicate resource %q", name)
	}
	if desc.Count <= 0 {
		return BufferHandle{}, fmt.Errorf("bus: buffer %q count must be > 0, got %d", name, desc.Count)
	}
	desc.Name = name
	if desc.ElementBytes <= 0 && desc.Layout.Stride > 0 {
		desc.ElementBytes = desc.Layout.Stride
	}
	if desc.ElementBytes <= 0 {
		desc.ElementBytes = desc.ElementType.ByteSize()
	}
	if desc.ByteSize() <= 0 {
		return BufferHandle{}, fmt.Errorf("bus: buffer %q has invalid element stride/type", name)
	}
	if desc.Usage == gpu.BufferUsageNone {
		desc.Usage = gpu.BufferUsageStorage | gpu.BufferUsageCopyDst
	}
	desc.ID = b.nextID
	b.nextID++
	copyDesc := desc
	b.resources[name] = busResource{kind: KindBuffer, buf: &copyDesc}
	return copyDesc, nil
}

// RegisterTexture3D registers a typed 3D texture descriptor on the bus.
func (b *GraphBus) RegisterTexture3D(desc Texture3DHandle) (Texture3DHandle, error) {
	name := strings.TrimSpace(desc.Name)
	if name == "" {
		return Texture3DHandle{}, fmt.Errorf("bus: texture_3d name must not be empty")
	}
	if _, exists := b.resources[name]; exists {
		return Texture3DHandle{}, fmt.Errorf("bus: duplicate resource %q", name)
	}
	if desc.Width <= 0 || desc.Height <= 0 || desc.Depth <= 0 {
		return Texture3DHandle{}, fmt.Errorf("bus: texture_3d %q dimensions must be > 0, got [%d %d %d]",
			name, desc.Width, desc.Height, desc.Depth)
	}
	if desc.Format == gpu.FormatUndefined {
		desc.Format = gpu.FormatRGBA16Float
	}
	if desc.MipLevels <= 0 {
		desc.MipLevels = 1
	}
	if desc.Usage == 0 {
		desc.Usage = Texture3DUsageSampled | Texture3DUsageStorage
	}
	if desc.Role == 0 {
		desc.Role = compute.RoleStorageTexture
	}
	desc.Name = name
	desc.ID = b.nextID
	b.nextID++
	copyDesc := desc
	b.resources[name] = busResource{kind: KindTexture3D, tex3d: &copyDesc}
	return copyDesc, nil
}

// RegisterPingPong registers an A/B ping-pong pair over two matching registered
// buffers or 3D textures.
func (b *GraphBus) RegisterPingPong(pairName, frontName, backName string) (PingPongPair, error) {
	pairName = strings.TrimSpace(pairName)
	frontName = strings.TrimSpace(frontName)
	backName = strings.TrimSpace(backName)
	if pairName == "" || frontName == "" || backName == "" {
		return PingPongPair{}, fmt.Errorf("bus: ping-pong pair requires non-empty pair, front, and back names")
	}
	if frontName == backName {
		return PingPongPair{}, fmt.Errorf("bus: ping-pong pair %q front and back must be distinct", pairName)
	}
	if _, exists := b.pingPongs[pairName]; exists {
		return PingPongPair{}, fmt.Errorf("bus: duplicate ping-pong pair %q", pairName)
	}
	fRes, okF := b.resources[frontName]
	bRes, okB := b.resources[backName]
	if !okF || !okB {
		return PingPongPair{}, fmt.Errorf("bus: ping-pong pair %q references missing resource (%v, %v)", pairName, okF, okB)
	}
	if fRes.kind != bRes.kind {
		return PingPongPair{}, fmt.Errorf("bus: ping-pong pair %q kind mismatch (%s != %s)", pairName, fRes.kind, bRes.kind)
	}
	if fRes.kind == KindBuffer {
		if fRes.buf.ByteSize() != bRes.buf.ByteSize() || fRes.buf.ElementType != bRes.buf.ElementType {
			return PingPongPair{}, fmt.Errorf("bus: ping-pong pair %q buffer shape mismatch", pairName)
		}
		fRes.buf.PingPongSlot = pairName
		bRes.buf.PingPongSlot = pairName
	} else if fRes.kind == KindTexture3D {
		if fRes.tex3d.Width != bRes.tex3d.Width || fRes.tex3d.Height != bRes.tex3d.Height ||
			fRes.tex3d.Depth != bRes.tex3d.Depth || fRes.tex3d.Format != bRes.tex3d.Format {
			return PingPongPair{}, fmt.Errorf("bus: ping-pong pair %q texture_3d shape/format mismatch", pairName)
		}
		fRes.tex3d.PingPongSlot = pairName
		bRes.tex3d.PingPongSlot = pairName
	}
	pair := &PingPongPair{
		Name:  pairName,
		Kind:  fRes.kind,
		Front: frontName,
		Back:  backName,
	}
	b.pingPongs[pairName] = pair
	return *pair, nil
}

// Buffer returns the typed BufferHandle registered under name.
func (b *GraphBus) Buffer(name string) (BufferHandle, bool) {
	r, ok := b.resources[name]
	if !ok || r.kind != KindBuffer || r.buf == nil {
		return BufferHandle{}, false
	}
	return *r.buf, true
}

// Texture3D returns the typed Texture3DHandle registered under name.
func (b *GraphBus) Texture3D(name string) (Texture3DHandle, bool) {
	r, ok := b.resources[name]
	if !ok || r.kind != KindTexture3D || r.tex3d == nil {
		return Texture3DHandle{}, false
	}
	return *r.tex3d, true
}

// PingPong returns the current PingPongPair state for pairName.
func (b *GraphBus) PingPong(pairName string) (PingPongPair, bool) {
	p, ok := b.pingPongs[pairName]
	if !ok || p == nil {
		return PingPongPair{}, false
	}
	return *p, true
}

// SwapPingPong advances a registered ping-pong pair by one parity step.
func (b *GraphBus) SwapPingPong(pairName string) error {
	p, ok := b.pingPongs[pairName]
	if !ok {
		return fmt.Errorf("bus: unknown ping-pong pair %q", pairName)
	}
	p.Swap()
	return nil
}

// AddStage registers a compute stage on the bus.
func (b *GraphBus) AddStage(stage StageDesc) error {
	name := strings.TrimSpace(stage.Name)
	if name == "" {
		return fmt.Errorf("bus: stage name must not be empty")
	}
	if _, exists := b.stageNames[name]; exists {
		return fmt.Errorf("bus: duplicate stage %q", name)
	}
	if strings.TrimSpace(stage.Kernel) == "" {
		return fmt.Errorf("bus: stage %q requires Kernel", name)
	}
	if strings.TrimSpace(stage.Entry) == "" {
		stage.Entry = stage.Kernel
	}
	stage.Name = name
	b.stageNames[name] = len(b.stages)
	b.stages = append(b.stages, stage)
	return nil
}

// Compile validates all typed bindings, indirect dispatch buffers, and dependencies,
// and emits a deterministic topological SchedulePlan with Metal CB chunking and
// ping-pong parity resolution.
func (b *GraphBus) Compile() (*SchedulePlan, error) {
	if len(b.stages) == 0 {
		return nil, fmt.Errorf("bus: cannot compile empty compute graph")
	}

	n := len(b.stages)
	adj := make([][]int, n)
	inDegree := make([]int, n)

	// Build explicit dependency edges and validate existence.
	for i, st := range b.stages {
		seenDep := make(map[string]bool)
		for _, depName := range st.DependsOn {
			depName = strings.TrimSpace(depName)
			if depName == st.Name {
				return nil, fmt.Errorf("bus: stage %q cannot depend on itself", st.Name)
			}
			depIdx, ok := b.stageNames[depName]
			if !ok {
				return nil, fmt.Errorf("bus: stage %q depends on unknown stage %q", st.Name, depName)
			}
			if seenDep[depName] {
				continue
			}
			seenDep[depName] = true
			if b.stages[depIdx].Phase > st.Phase {
				return nil, fmt.Errorf("bus: stage %q (phase %d) cannot depend on later-phase stage %q (phase %d)",
					st.Name, st.Phase, depName, b.stages[depIdx].Phase)
			}
			adj[depIdx] = append(adj[depIdx], i)
			inDegree[i]++
		}
	}

	// Deterministic topological sort (Kahn's algorithm) ordered by:
	// (Phase, Order, registration index, Name).
	var ready []int
	for i := 0; i < n; i++ {
		if inDegree[i] == 0 {
			ready = append(ready, i)
		}
	}
	sortReady := func() {
		sort.Slice(ready, func(a, c int) bool {
			sa, sc := b.stages[ready[a]], b.stages[ready[c]]
			if sa.Phase != sc.Phase {
				return sa.Phase < sc.Phase
			}
			if sa.Order != sc.Order {
				return sa.Order < sc.Order
			}
			if ready[a] != ready[c] {
				return ready[a] < ready[c]
			}
			return sa.Name < sc.Name
		})
	}

	var orderedIndices []int
	for len(ready) > 0 {
		sortReady()
		cur := ready[0]
		ready = ready[1:]
		orderedIndices = append(orderedIndices, cur)
		for _, nxt := range adj[cur] {
			inDegree[nxt]--
			if inDegree[nxt] == 0 {
				ready = append(ready, nxt)
			}
		}
	}
	if len(orderedIndices) != n {
		return nil, fmt.Errorf("bus: cycle detected in compute stage dependencies")
	}

	// Simulate ping-pong parity deterministically across compiled stages.
	simParity := make(map[string]uint64, len(b.pingPongs))
	initialParity := make(map[string]uint64, len(b.pingPongs))
	pairNames := make([]string, 0, len(b.pingPongs))
	for name := range b.pingPongs {
		pairNames = append(pairNames, name)
	}
	sort.Strings(pairNames)
	for _, name := range pairNames {
		p := b.pingPongs[name]
		simParity[name] = p.Parity
		initialParity[name] = p.Parity
	}

	lastAccess := make(map[string]compute.Access)
	plan := &SchedulePlan{
		Stages:                    make([]ScheduledStage, 0, n),
		MaxPassesPerCommandBuffer: b.maxPassesPerCommandBuffer,
		InitialPingPongParity:     initialParity,
	}

	for execIdx, stageIdx := range orderedIndices {
		st := b.stages[stageIdx]
		wg, err := st.Dispatch.ResolveWorkgroups()
		if err != nil {
			return nil, fmt.Errorf("bus: stage %q: %w", st.Name, err)
		}
		if st.Dispatch.Kind == DispatchIndirect {
			plan.HasIndirectDispatches = true
			ind := st.Dispatch.Indirect
			res, ok := b.resources[ind.BufferHandle]
			if !ok || res.kind != KindBuffer || res.buf == nil {
				return nil, fmt.Errorf("bus: stage %q indirect buffer %q is missing or not a buffer", st.Name, ind.BufferHandle)
			}
			if !res.buf.Usage.Has(gpu.BufferUsageIndirect) {
				return nil, fmt.Errorf("bus: stage %q indirect buffer %q lacks BufferUsageIndirect", st.Name, ind.BufferHandle)
			}
			if ind.ByteOffset+IndirectDispatchArgsStride > res.buf.ByteSize() {
				return nil, fmt.Errorf("bus: stage %q indirect buffer %q too small (%d < %d)",
					st.Name, ind.BufferHandle, res.buf.ByteSize(), ind.ByteOffset+IndirectDispatchArgsStride)
			}
		}

		resolved, barriers, err := b.resolveStageBindings(st, simParity, lastAccess)
		if err != nil {
			return nil, err
		}

		for _, swapPair := range st.SwapAfter {
			if _, ok := b.pingPongs[swapPair]; !ok {
				return nil, fmt.Errorf("bus: stage %q SwapAfter references unknown ping-pong pair %q", st.Name, swapPair)
			}
			simParity[swapPair]++
		}

		chunk := execIdx / b.maxPassesPerCommandBuffer
		plan.Stages = append(plan.Stages, ScheduledStage{
			StageIndex:   execIdx,
			CommandChunk: chunk,
			Desc:         st,
			Workgroups:   wg,
			Bindings:     resolved,
			Barriers:     barriers,
			SwapAfter:    append([]string(nil), st.SwapAfter...),
		})
	}

	if len(plan.Stages) > 0 {
		plan.ChunkCount = plan.Stages[len(plan.Stages)-1].CommandChunk + 1
	}
	plan.FinalPingPongParity = simParity
	return plan, nil
}

func (b *GraphBus) resolveStageBindings(
	st StageDesc,
	simParity map[string]uint64,
	lastAccess map[string]compute.Access,
) ([]ResolvedBinding, []BarrierHint, error) {
	resolved := make([]ResolvedBinding, 0, len(st.Bindings))
	var barriers []BarrierHint
	seenSlots := make(map[int]bool)
	stageResourceAccess := make(map[string]compute.Access)

	for _, bind := range st.Bindings {
		if seenSlots[bind.Slot] {
			return nil, nil, fmt.Errorf("bus: stage %q has duplicate binding slot %d", st.Name, bind.Slot)
		}
		seenSlots[bind.Slot] = true

		targetRes := strings.TrimSpace(bind.Resource)
		if bind.PingPongPair != "" {
			pair, ok := b.pingPongs[bind.PingPongPair]
			if !ok {
				return nil, nil, fmt.Errorf("bus: stage %q references unknown ping-pong pair %q", st.Name, bind.PingPongPair)
			}
			pCopy := *pair
			pCopy.Parity = simParity[bind.PingPongPair]
			switch strings.ToLower(strings.TrimSpace(bind.PingPongSide)) {
			case "read", "":
				targetRes = pCopy.ReadTarget()
			case "write":
				targetRes = pCopy.WriteTarget()
			default:
				return nil, nil, fmt.Errorf("bus: stage %q invalid PingPongSide %q", st.Name, bind.PingPongSide)
			}
		}

		res, ok := b.resources[targetRes]
		if !ok {
			return nil, nil, fmt.Errorf("bus: stage %q binding %q references unknown resource %q", st.Name, bind.Name, targetRes)
		}
		access, err := validateBindingCompatibility(st.Name, bind, res)
		if err != nil {
			return nil, nil, err
		}

		if prev, has := stageResourceAccess[targetRes]; has {
			if prev == compute.ReadWrite || access == compute.ReadWrite {
				return nil, nil, fmt.Errorf("bus: stage %q binds resource %q with conflicting simultaneous write access", st.Name, targetRes)
			}
		}
		stageResourceAccess[targetRes] = access

		if prevStageAccess, existed := lastAccess[targetRes]; existed {
			if prevStageAccess == compute.ReadWrite || access == compute.ReadWrite {
				barriers = append(barriers, BarrierHint{
					Resource: targetRes,
					From:     prevStageAccess,
					To:       access,
				})
			}
		}

		resolved = append(resolved, ResolvedBinding{
			Slot:         bind.Slot,
			Name:         bind.Name,
			Resource:     targetRes,
			Kind:         bind.Kind,
			Access:       access,
			ResourceKind: res.kind,
			MipLevel:     bind.MipLevel,
		})
	}

	// Commit stage accesses after validating all slots.
	for resName, acc := range stageResourceAccess {
		lastAccess[resName] = acc
	}
	return resolved, barriers, nil
}

func validateBindingCompatibility(stageName string, bind BindingDesc, res busResource) (compute.Access, error) {
	switch bind.Kind {
	case BindUniform:
		if res.kind != KindBuffer || !res.buf.Usage.Has(gpu.BufferUsageUniform) {
			return compute.Read, fmt.Errorf("bus: stage %q binding %q requires uniform buffer, got %s", stageName, bind.Name, res.kind)
		}
		return compute.Read, nil
	case BindStorageRead:
		if res.kind != KindBuffer || !res.buf.Usage.Has(gpu.BufferUsageStorage) {
			return compute.Read, fmt.Errorf("bus: stage %q binding %q requires storage buffer, got %s", stageName, bind.Name, res.kind)
		}
		return compute.Read, nil
	case BindStorageRW:
		if res.kind != KindBuffer || !res.buf.Usage.Has(gpu.BufferUsageStorage) {
			return compute.ReadWrite, fmt.Errorf("bus: stage %q binding %q requires read-write storage buffer, got %s", stageName, bind.Name, res.kind)
		}
		return compute.ReadWrite, nil
	case BindIndirectArgs:
		if res.kind != KindBuffer || !res.buf.Usage.Has(gpu.BufferUsageIndirect) {
			return compute.ReadWrite, fmt.Errorf("bus: stage %q binding %q requires indirect buffer, got %s", stageName, bind.Name, res.kind)
		}
		return compute.ReadWrite, nil
	case BindSampledTexture3D:
		if res.kind != KindTexture3D || !res.tex3d.Usage.Has(Texture3DUsageSampled) {
			return compute.Read, fmt.Errorf("bus: stage %q binding %q requires sampled texture_3d, got %s", stageName, bind.Name, res.kind)
		}
		return compute.Read, nil
	case BindStorageTexture3D:
		if res.kind != KindTexture3D || !res.tex3d.Usage.Has(Texture3DUsageStorage) {
			return compute.ReadWrite, fmt.Errorf("bus: stage %q binding %q requires storage texture_3d, got %s", stageName, bind.Name, res.kind)
		}
		return compute.ReadWrite, nil
	default:
		return compute.Read, fmt.Errorf("bus: stage %q binding %q has unknown kind %d", stageName, bind.Name, bind.Kind)
	}
}

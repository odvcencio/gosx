package scene

import (
	"fmt"
	"sort"
	"strings"
)

// RenderPassKind classifies a node in a RenderGraph DAG.
type RenderPassKind string

const (
	RenderPassKindRender  RenderPassKind = "render"
	RenderPassKindCompute RenderPassKind = "compute"
	RenderPassKindCopy    RenderPassKind = "copy"
)

// ResourceAccess specifies how a RenderPassNode accesses a RenderTargetDesc.
type ResourceAccess string

const (
	ResourceAccessRead      ResourceAccess = "read"
	ResourceAccessWrite     ResourceAccess = "write"
	ResourceAccessReadWrite ResourceAccess = "readwrite"
)

// ResourceEdge declares a pass's read/write dependency on a named target.
type ResourceEdge struct {
	Target     string         `json:"target"`
	Access     ResourceAccess `json:"access"`
	Stage      string         `json:"stage,omitempty"`
	LoadOp     string         `json:"loadOp,omitempty"`
	StoreOp    string         `json:"storeOp,omitempty"`
	MipLevel   int            `json:"mipLevel,omitempty"`
	ArrayLayer int            `json:"arrayLayer,omitempty"`
}

// RenderPassNode declares one render, compute, or copy pass in a RenderGraph.
type RenderPassNode struct {
	Name          string             `json:"name"`
	Kind          RenderPassKind     `json:"kind"`
	Edges         []ResourceEdge     `json:"edges,omitempty"`
	DependsOn     []string           `json:"dependsOn,omitempty"`
	SideEffect    bool               `json:"sideEffect,omitempty"`
	WorkgroupSize [3]int             `json:"workgroupSize,omitempty"`
	Dispatch      [3]int             `json:"dispatch,omitempty"`
	Label         string             `json:"label,omitempty"`
	Params        map[string]float64 `json:"params,omitempty"`
}

// RenderGraph describes a declarative DAG of offscreen targets and passes.
type RenderGraph struct {
	Targets []RenderTargetDesc `json:"targets"`
	Passes  []RenderPassNode   `json:"passes"`
	Outputs []string           `json:"outputs,omitempty"`
}

// AliasedSlot represents a pooled GPU texture allocation shared by transient
// targets whose lifetimes do not overlap.
type AliasedSlot struct {
	SlotIndex          int                   `json:"slotIndex"`
	AliasKey           string                `json:"aliasKey"`
	Kind               RenderTargetKind      `json:"kind"`
	Format             RenderTargetFormat    `json:"format"`
	Dimension          RenderTargetDimension `json:"dimension"`
	Width              int                   `json:"width"`
	Height             int                   `json:"height"`
	DepthOrArrayLayers int                   `json:"depthOrArrayLayers"`
	SampleCount        int                   `json:"sampleCount"`
	MipLevelCount      int                   `json:"mipLevelCount"`
	Usage              []RenderTargetUsage   `json:"usage"`
	EstimatedBytes     int64                 `json:"estimatedBytes"`
	FirstPass          int                   `json:"firstPass"`
	LastPass           int                   `json:"lastPass"`
	Resources          []string              `json:"resources"`
}

// ResourceLifetime tracks the pass index span of one live target in a CompiledRenderGraph.
type ResourceLifetime struct {
	Name        string               `json:"name"`
	Lifetime    RenderTargetLifetime `json:"lifetime"`
	FirstPass   int                  `json:"firstPass"`
	LastPass    int                  `json:"lastPass"`
	AliasedSlot int                  `json:"aliasedSlot"`
}

// CompiledPass pairs a topologically ordered RenderPassNode with its direct dependencies
// and transient resources whose lifetime ends after this pass.
type CompiledPass struct {
	Index        int            `json:"index"`
	Pass         RenderPassNode `json:"pass"`
	DependsOn    []string       `json:"dependsOn,omitempty"`
	ReleaseAfter []string       `json:"releaseAfter,omitempty"`
}

// CompiledRenderGraph is the validated, pruned, topologically sorted, and alias-planned
// output of CompileRenderGraph.
type CompiledRenderGraph struct {
	ViewportWidth    int                         `json:"viewportWidth"`
	ViewportHeight   int                         `json:"viewportHeight"`
	OrderedPasses    []CompiledPass              `json:"orderedPasses"`
	PrunedPasses     []string                    `json:"prunedPasses,omitempty"`
	Targets          map[string]RenderTargetDesc `json:"targets"`
	Lifetimes        []ResourceLifetime          `json:"lifetimes"`
	AliasedSlots     []AliasedSlot               `json:"aliasedSlots,omitempty"`
	UnaliasedBytes   int64                       `json:"unaliasedBytes"`
	AliasedBytes     int64                       `json:"aliasedBytes"`
	MemorySavedBytes int64                       `json:"memorySavedBytes"`
}

// AddTarget appends a render target descriptor to the graph.
func (g *RenderGraph) AddTarget(rt RenderTargetDesc) {
	g.Targets = append(g.Targets, rt)
}

// AddPass appends a pass node to the graph.
func (g *RenderGraph) AddPass(p RenderPassNode) {
	g.Passes = append(g.Passes, p)
}

// Compile validates g, detects cycles, prunes unreachable passes, produces a deterministic
// topological pass order, and plans AliasedSlot reuse across non-overlapping transient lifetimes.
func (g RenderGraph) Compile(viewportW, viewportH int) (CompiledRenderGraph, error) {
	return CompileRenderGraph(g, viewportW, viewportH)
}

// CompileRenderGraph compiles a declarative RenderGraph at viewportW x viewportH.
func CompileRenderGraph(g RenderGraph, viewportW, viewportH int) (CompiledRenderGraph, error) {
	if viewportW < 1 {
		viewportW = 1
	}
	if viewportH < 1 {
		viewportH = 1
	}
	targets, sortedTargetNames, err := normalizeGraphTargets(g.Targets)
	if err != nil {
		return CompiledRenderGraph{}, err
	}
	for _, name := range sortedTargetNames {
		desc := targets[name]
		w, h, d := desc.ResolveDimensions(viewportW, viewportH)
		depthArg := 1
		if desc.Dimension == RenderTargetDimension3D {
			depthArg = d
		}
		if maxMips := MaxRenderTargetMipLevels(w, h, depthArg); desc.MipLevelCount > maxMips {
			return CompiledRenderGraph{}, fmt.Errorf("scene: render target %q mipLevelCount %d exceeds max %d for %dx%dx%d", desc.Name, desc.MipLevelCount, maxMips, w, h, depthArg)
		}
	}
	passes, passIndexByName, err := normalizeGraphPasses(g.Passes, targets)
	if err != nil {
		return CompiledRenderGraph{}, err
	}
	for _, outName := range g.Outputs {
		name := strings.TrimSpace(outName)
		if _, ok := targets[name]; !ok {
			return CompiledRenderGraph{}, fmt.Errorf("scene: render graph output %q references unknown target", outName)
		}
	}

	adj, deps, resWriters, err := buildPassDependencyDAG(passes, passIndexByName, targets, sortedTargetNames)
	if err != nil {
		return CompiledRenderGraph{}, err
	}
	if err := detectGraphCycle(passes, adj); err != nil {
		return CompiledRenderGraph{}, err
	}

	liveMask := computeLivePassMask(passes, deps, resWriters, targets, sortedTargetNames, g.Outputs)
	orderedIndices := topoSortLivePasses(passes, adj, deps, liveMask)

	pruned := make([]string, 0)
	for i, p := range passes {
		if !liveMask[i] {
			pruned = append(pruned, p.Name)
		}
	}

	orderedPos := make([]int, len(passes))
	for i := range orderedPos {
		orderedPos[i] = -1
	}
	for pos, origIdx := range orderedIndices {
		orderedPos[origIdx] = pos
	}

	lifetimes, slots, releaseByPass, unaliasedBytes, aliasedBytes := planResourceLifetimesAndAliases(
		passes, orderedIndices, targets, sortedTargetNames, viewportW, viewportH,
	)

	compiledPasses := make([]CompiledPass, len(orderedIndices))
	for pos, origIdx := range orderedIndices {
		p := passes[origIdx]
		depNames := make([]string, 0, len(deps[origIdx]))
		for _, depIdx := range deps[origIdx] {
			if liveMask[depIdx] {
				depNames = append(depNames, passes[depIdx].Name)
			}
		}
		sort.Strings(depNames)
		rel := releaseByPass[pos]
		sort.Strings(rel)
		compiledPasses[pos] = CompiledPass{
			Index:        pos,
			Pass:         p,
			DependsOn:    depNames,
			ReleaseAfter: rel,
		}
	}

	return CompiledRenderGraph{
		ViewportWidth:    viewportW,
		ViewportHeight:   viewportH,
		OrderedPasses:    compiledPasses,
		PrunedPasses:     pruned,
		Targets:          targets,
		Lifetimes:        lifetimes,
		AliasedSlots:     slots,
		UnaliasedBytes:   unaliasedBytes,
		AliasedBytes:     aliasedBytes,
		MemorySavedBytes: unaliasedBytes - aliasedBytes,
	}, nil
}

func normalizeGraphTargets(raw []RenderTargetDesc) (map[string]RenderTargetDesc, []string, error) {
	targets := make(map[string]RenderTargetDesc, len(raw))
	names := make([]string, 0, len(raw))
	for _, rt := range raw {
		norm, err := rt.Normalized()
		if err != nil {
			return nil, nil, err
		}
		if _, exists := targets[norm.Name]; exists {
			return nil, nil, fmt.Errorf("scene: duplicate render target %q", norm.Name)
		}
		targets[norm.Name] = norm
		names = append(names, norm.Name)
	}
	sort.Strings(names)
	return targets, names, nil
}

func normalizeGraphPasses(raw []RenderPassNode, targets map[string]RenderTargetDesc) ([]RenderPassNode, map[string]int, error) {
	passes := make([]RenderPassNode, len(raw))
	indexByName := make(map[string]int, len(raw))
	for i, p := range raw {
		name := strings.TrimSpace(p.Name)
		if name == "" {
			return nil, nil, fmt.Errorf("scene: render pass %d has empty name", i)
		}
		if _, exists := indexByName[name]; exists {
			return nil, nil, fmt.Errorf("scene: duplicate render pass %q", name)
		}
		if p.Kind == "" {
			p.Kind = RenderPassKindRender
		}
		switch p.Kind {
		case RenderPassKindRender, RenderPassKindCompute, RenderPassKindCopy:
		default:
			return nil, nil, fmt.Errorf("scene: render pass %q has unknown kind %q", name, p.Kind)
		}
		edges := make([]ResourceEdge, len(p.Edges))
		for ei, e := range p.Edges {
			tName := strings.TrimSpace(e.Target)
			if _, ok := targets[tName]; !ok {
				return nil, nil, fmt.Errorf("scene: render pass %q edge %d references unknown target %q", name, ei, e.Target)
			}
			switch e.Access {
			case ResourceAccessRead, ResourceAccessWrite, ResourceAccessReadWrite:
			default:
				return nil, nil, fmt.Errorf("scene: render pass %q edge on %q has invalid access %q", name, tName, e.Access)
			}
			e.Target = tName
			edges[ei] = e
		}
		p.Name = name
		p.Edges = edges
		passes[i] = p
		indexByName[name] = i
	}
	return passes, indexByName, nil
}

type targetPassRef struct {
	passIdx int
	access  ResourceAccess
}

func buildPassDependencyDAG(
	passes []RenderPassNode,
	passIndexByName map[string]int,
	targets map[string]RenderTargetDesc,
	targetNames []string,
) ([][]int, [][]int, map[string][]int, error) {
	n := len(passes)
	// Sparse edge set: graphs with many passes and few edges must not pay
	// for an n x n matrix.
	hasEdge := make(map[[2]int]struct{})
	adj := make([][]int, n)
	deps := make([][]int, n)
	addEdge := func(from, to int) {
		key := [2]int{from, to}
		if from == to {
			return
		}
		if _, dup := hasEdge[key]; dup {
			return
		}
		hasEdge[key] = struct{}{}
		adj[from] = append(adj[from], to)
		deps[to] = append(deps[to], from)
	}

	// Explicit pass dependencies (including self-cycle detection).
	for i, p := range passes {
		for _, depName := range p.DependsOn {
			trimmed := strings.TrimSpace(depName)
			depIdx, ok := passIndexByName[trimmed]
			if !ok {
				return nil, nil, nil, fmt.Errorf("scene: render pass %q depends on unknown pass %q", p.Name, depName)
			}
			if depIdx == i {
				return nil, nil, nil, fmt.Errorf("scene: render graph cycle detected at pass %q -> %q", p.Name, p.Name)
			}
			addEdge(depIdx, i)
		}
	}

	refsByTarget := make(map[string][]targetPassRef, len(targets))
	writersByTarget := make(map[string][]int, len(targets))
	for i, p := range passes {
		for _, e := range p.Edges {
			refsByTarget[e.Target] = append(refsByTarget[e.Target], targetPassRef{passIdx: i, access: e.Access})
			if e.Access == ResourceAccessWrite || e.Access == ResourceAccessReadWrite {
				writersByTarget[e.Target] = append(writersByTarget[e.Target], i)
			}
		}
	}

	for _, tName := range targetNames {
		refs := refsByTarget[tName]
		writers := writersByTarget[tName]
		if len(refs) == 0 {
			continue
		}
		// Single-writer SSA fast path for transient targets: unambiguous regardless of declaration order.
		if len(writers) == 1 && targets[tName].Lifetime == RenderTargetLifetimeTransient {
			w := writers[0]
			isPureWrite := true
			for _, r := range refs {
				if r.passIdx == w && r.access == ResourceAccessReadWrite {
					isPureWrite = false
					break
				}
			}
			if isPureWrite {
				for _, r := range refs {
					if r.passIdx != w && r.access == ResourceAccessRead {
						addEdge(w, r.passIdx)
					}
				}
				continue
			}
		}
		// Multi-writer / readwrite sequence preserves declaration order for RAW, WAW, WAR.
		lastWriter := -1
		var readersSinceWrite []int
		for _, r := range refs {
			switch r.access {
			case ResourceAccessRead:
				if lastWriter >= 0 && lastWriter != r.passIdx {
					addEdge(lastWriter, r.passIdx)
				}
				readersSinceWrite = append(readersSinceWrite, r.passIdx)
			case ResourceAccessWrite, ResourceAccessReadWrite:
				if lastWriter >= 0 && lastWriter != r.passIdx {
					addEdge(lastWriter, r.passIdx)
				}
				for _, rd := range readersSinceWrite {
					addEdge(rd, r.passIdx)
				}
				lastWriter = r.passIdx
				readersSinceWrite = nil
			}
		}
	}

	for i := 0; i < n; i++ {
		sort.Ints(adj[i])
		sort.Ints(deps[i])
	}
	return adj, deps, writersByTarget, nil
}

func detectGraphCycle(passes []RenderPassNode, adj [][]int) error {
	const (
		unvisited = 0
		visiting  = 1
		visited   = 2
	)
	state := make([]int, len(passes))
	stack := make([]int, 0, len(passes))

	var dfs func(u int) error
	dfs = func(u int) error {
		state[u] = visiting
		stack = append(stack, u)
		for _, v := range adj[u] {
			if state[v] == visiting {
				cycle := formatCyclePath(passes, stack, v)
				return fmt.Errorf("scene: render graph cycle detected: %s", cycle)
			}
			if state[v] == unvisited {
				if err := dfs(v); err != nil {
					return err
				}
			}
		}
		stack = stack[:len(stack)-1]
		state[u] = visited
		return nil
	}

	for i := range passes {
		if state[i] == unvisited {
			if err := dfs(i); err != nil {
				return err
			}
		}
	}
	return nil
}

func formatCyclePath(passes []RenderPassNode, stack []int, target int) string {
	start := 0
	for i, idx := range stack {
		if idx == target {
			start = i
			break
		}
	}
	parts := make([]string, 0, len(stack)-start+1)
	for i := start; i < len(stack); i++ {
		parts = append(parts, passes[stack[i]].Name)
	}
	parts = append(parts, passes[target].Name)
	return strings.Join(parts, " -> ")
}

func computeLivePassMask(
	passes []RenderPassNode,
	deps [][]int,
	writersByTarget map[string][]int,
	targets map[string]RenderTargetDesc,
	targetNames []string,
	outputs []string,
) []bool {
	live := make([]bool, len(passes))
	queue := make([]int, 0, len(passes))
	enqueue := func(idx int) {
		if idx >= 0 && idx < len(passes) && !live[idx] {
			live[idx] = true
			queue = append(queue, idx)
		}
	}

	for i, p := range passes {
		if p.SideEffect {
			enqueue(i)
		}
	}

	if len(outputs) > 0 {
		for _, raw := range outputs {
			name := strings.TrimSpace(raw)
			for _, w := range writersByTarget[name] {
				enqueue(w)
			}
		}
	} else {
		// Without explicit graph outputs, any pass writing an external or persistent target is a root.
		for _, name := range targetNames {
			lt := targets[name].Lifetime
			if lt == RenderTargetLifetimeExternal || lt == RenderTargetLifetimePersistent {
				for _, w := range writersByTarget[name] {
					enqueue(w)
				}
			}
		}
	}

	for head := 0; head < len(queue); head++ {
		cur := queue[head]
		for _, depIdx := range deps[cur] {
			enqueue(depIdx)
		}
	}
	return live
}

func topoSortLivePasses(
	passes []RenderPassNode,
	adj [][]int,
	deps [][]int,
	liveMask []bool,
) []int {
	inDegree := make([]int, len(passes))
	ready := make([]int, 0, len(passes))
	for i := range passes {
		if !liveMask[i] {
			continue
		}
		deg := 0
		for _, d := range deps[i] {
			if liveMask[d] {
				deg++
			}
		}
		inDegree[i] = deg
		if deg == 0 {
			ready = append(ready, i)
		}
	}
	sort.Ints(ready)

	ordered := make([]int, 0, len(passes))
	for len(ready) > 0 {
		u := ready[0]
		ready = ready[1:]
		ordered = append(ordered, u)
		for _, v := range adj[u] {
			if !liveMask[v] {
				continue
			}
			inDegree[v]--
			if inDegree[v] == 0 {
				ready = append(ready, v)
				sort.Ints(ready)
			}
		}
	}
	return ordered
}

func planResourceLifetimesAndAliases(
	passes []RenderPassNode,
	orderedIndices []int,
	targets map[string]RenderTargetDesc,
	targetNames []string,
	viewportW, viewportH int,
) (
	lifetimes []ResourceLifetime,
	slots []AliasedSlot,
	releaseByPass map[int][]string,
	unaliasedBytes int64,
	aliasedBytes int64,
) {
	firstUse := make(map[string]int, len(targets))
	lastUse := make(map[string]int, len(targets))
	for pos, origIdx := range orderedIndices {
		for _, e := range passes[origIdx].Edges {
			if _, seen := firstUse[e.Target]; !seen {
				firstUse[e.Target] = pos
			}
			lastUse[e.Target] = pos
		}
	}

	usedNames := make([]string, 0, len(firstUse))
	for _, name := range targetNames {
		if _, ok := firstUse[name]; ok {
			usedNames = append(usedNames, name)
		}
	}

	type transientSpan struct {
		name      string
		desc      RenderTargetDesc
		firstPass int
		lastPass  int
		aliasKey  string
		bytes     int64
	}
	var transients []transientSpan
	nonAliasedBytes := int64(0)

	lifetimesByName := make(map[string]ResourceLifetime, len(usedNames))
	for _, name := range usedNames {
		desc := targets[name]
		f := firstUse[name]
		l := lastUse[name]
		bytes := EstimateTargetBytes(desc, viewportW, viewportH)
		if desc.Lifetime == RenderTargetLifetimeTransient {
			unaliasedBytes += bytes
			transients = append(transients, transientSpan{
				name:      name,
				desc:      desc,
				firstPass: f,
				lastPass:  l,
				aliasKey:  desc.AliasKey(viewportW, viewportH),
				bytes:     bytes,
			})
		} else {
			if desc.Lifetime == RenderTargetLifetimePersistent {
				unaliasedBytes += bytes
				nonAliasedBytes += bytes
			}
			lifetimesByName[name] = ResourceLifetime{
				Name:        name,
				Lifetime:    desc.Lifetime,
				FirstPass:   f,
				LastPass:    l,
				AliasedSlot: -1,
			}
		}
	}

	// Deterministic interval coloring for transient resources by (firstPass, lastPass, name).
	sort.Slice(transients, func(i, j int) bool {
		if transients[i].firstPass != transients[j].firstPass {
			return transients[i].firstPass < transients[j].firstPass
		}
		if transients[i].lastPass != transients[j].lastPass {
			return transients[i].lastPass < transients[j].lastPass
		}
		return transients[i].name < transients[j].name
	})

	releaseByPass = make(map[int][]string)
	for _, tr := range transients {
		chosenSlot := -1
		for si := range slots {
			slot := &slots[si]
			if slot.AliasKey == tr.aliasKey && slot.LastPass < tr.firstPass {
				chosenSlot = si
				break
			}
		}
		if chosenSlot < 0 {
			w, h, d := tr.desc.ResolveDimensions(viewportW, viewportH)
			usageCopy := make([]RenderTargetUsage, len(tr.desc.Usage))
			copy(usageCopy, tr.desc.Usage)
			chosenSlot = len(slots)
			slots = append(slots, AliasedSlot{
				SlotIndex:          chosenSlot,
				AliasKey:           tr.aliasKey,
				Kind:               tr.desc.Kind,
				Format:             tr.desc.Format,
				Dimension:          tr.desc.Dimension,
				Width:              w,
				Height:             h,
				DepthOrArrayLayers: d,
				SampleCount:        tr.desc.SampleCount,
				MipLevelCount:      tr.desc.MipLevelCount,
				Usage:              usageCopy,
				EstimatedBytes:     tr.bytes,
				FirstPass:          tr.firstPass,
				LastPass:           tr.lastPass,
				Resources:          []string{tr.name},
			})
		} else {
			slot := &slots[chosenSlot]
			slot.LastPass = tr.lastPass
			slot.Resources = append(slot.Resources, tr.name)
		}

		lifetimesByName[tr.name] = ResourceLifetime{
			Name:        tr.name,
			Lifetime:    tr.desc.Lifetime,
			FirstPass:   tr.firstPass,
			LastPass:    tr.lastPass,
			AliasedSlot: chosenSlot,
		}
		releaseByPass[tr.lastPass] = append(releaseByPass[tr.lastPass], tr.name)
	}

	aliasedBytes = nonAliasedBytes
	for _, slot := range slots {
		aliasedBytes += slot.EstimatedBytes
	}

	lifetimes = make([]ResourceLifetime, 0, len(lifetimesByName))
	for _, name := range usedNames {
		lifetimes = append(lifetimes, lifetimesByName[name])
	}
	sort.Slice(lifetimes, func(i, j int) bool {
		if lifetimes[i].FirstPass != lifetimes[j].FirstPass {
			return lifetimes[i].FirstPass < lifetimes[j].FirstPass
		}
		return lifetimes[i].Name < lifetimes[j].Name
	})

	return lifetimes, slots, releaseByPass, unaliasedBytes, aliasedBytes
}

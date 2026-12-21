package assetpipe

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"m31labs.dev/gosx/assetpipe/audiobake"
	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/assetpipe/meshlet"
	"m31labs.dev/gosx/assetpipe/splatstream"
	"m31labs.dev/gosx/assetpipe/texture"
)

// Action status values. Plan only ever emits the first four. Execute writes
// the last three, so a reader can always tell a plan from a result.
const (
	StatusCandidate = "candidate"
	StatusPlanned   = "planned"
	StatusPresent   = "present"
	StatusReady     = "ready"
	StatusExecuted  = "executed"
	StatusSkipped   = "skipped"
	StatusFailed    = "failed"
)

// Variant state values. An empty State means the variant is a plan, which
// keeps the JSON that `gosx assets plan` writes unchanged.
const (
	VariantPlanned = "planned"
	VariantBuilt   = "built"
)

// ExecuteSchemaVersion versions the execution report contract.
const ExecuteSchemaVersion = 1

// DefaultMaxExecuteBytes bounds how much of one source asset the executor
// reads into memory. Planning caps reads at MaxProbeBytes because it only
// needs headers. Execution must read a whole asset, so the bound is larger,
// but it still refuses a file that would dominate a build machine. A 16K
// equirectangular HDR file holds about 400 MB, so 512 MiB accepts every
// practical environment map and rejects a runaway one.
const DefaultMaxExecuteBytes = int64(512 << 20)

// ExecuteOptions controls the build step that turns a plan into files.
type ExecuteOptions struct {
	// Root is the directory the report's asset paths are relative to. When
	// empty, Execute uses the first root of the report.
	Root string
	// OutputDir receives the generated variants. When empty, Execute writes
	// each variant next to its source, at the URI the plan named.
	OutputDir string
	// MaxExecuteBytes bounds one source read. Zero selects
	// DefaultMaxExecuteBytes.
	MaxExecuteBytes int64
	// Only restricts execution to the named actions. An empty slice runs
	// every action the executor supports.
	Only []string
	// IBL controls the environment stage.
	IBL IBLOptions
	// LOD controls the mesh simplification stage.
	LOD LODOptions
	// Optimize controls the mesh optimization stage.
	Optimize OptimizeOptions
	// Texture controls the raster texture and KTX2 transcoding stage.
	Texture TextureOptions
	// Audio controls the optional Opus encoding parameters for build-audiobake.
	Audio audiobake.Opus
	// CacheDir stores content+options SHA-256 build artifacts across runs.
	// Empty uses the user cache directory (os.UserCacheDir) unless NoCache is set.
	CacheDir string
	// NoCache disables reading and writing the incremental build cache.
	NoCache bool
}

// ExecutionReport records what the build step did. It never claims a file the
// executor did not write.
type ExecutionReport struct {
	SchemaVersion int            `json:"schemaVersion"`
	Root          string         `json:"root"`
	OutputDir     string         `json:"outputDir"`
	Results       []ActionResult `json:"results,omitempty"`
	Warnings      []string       `json:"warnings,omitempty"`
	Totals        ExecuteTotals  `json:"totals"`
	DAG           *DAGReport     `json:"dag,omitempty"`
}

// ExecuteTotals summarizes an execution run.
type ExecuteTotals struct {
	Executed      int   `json:"executed"`
	Cached        int   `json:"cached,omitempty"`
	Skipped       int   `json:"skipped"`
	Failed        int   `json:"failed"`
	OutputFiles   int   `json:"outputFiles"`
	OutputBytes   int64 `json:"outputBytes"`
	DurationMS    int64 `json:"durationMs"`
	SourceBytes   int64 `json:"sourceBytes"`
	PeakReadBytes int64 `json:"peakReadBytes,omitempty"`
}

// ActionResult records one executed, skipped, or failed action.
type ActionResult struct {
	Path        string            `json:"path"`
	Action      string            `json:"action"`
	Status      string            `json:"status"`
	Reason      string            `json:"reason,omitempty"`
	DurationMS  int64             `json:"durationMs,omitempty"`
	SourceBytes int64             `json:"sourceBytes,omitempty"`
	OutputBytes int64             `json:"outputBytes,omitempty"`
	Outputs     []Variant         `json:"outputs,omitempty"`
	Metrics     map[string]string `json:"metrics,omitempty"`
}

// reportBaseRoot returns the common directory of a report's roots, which is
// the base every asset path in the report is relative to. A root that names
// a file contributes its containing directory.
func reportBaseRoot(roots []string) string {
	var bases []string
	for _, root := range roots {
		root = strings.TrimSpace(root)
		if root == "" {
			continue
		}
		absRoot, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		if info, err := os.Stat(absRoot); err == nil && !info.IsDir() {
			absRoot = filepath.Dir(absRoot)
		}
		bases = append(bases, absRoot)
	}
	if len(bases) == 0 {
		return ""
	}
	return commonDirectory(bases)
}

// executor runs one action for one asset.
type executor struct {
	action string
	kinds  []string
	run    func(*executeContext, Asset) (actionOutcome, error)
}

// actionOutcome is what an executor produces for one asset.
type actionOutcome struct {
	outputs []Variant
	metrics map[string]string
	// skipReason marks a deliberate skip. The action status becomes
	// "skipped" and the plan keeps its original status.
	skipReason string
}

type executeContext struct {
	root      string
	outputDir string
	maxBytes  int64
	opts      ExecuteOptions
	warnings  []string
	// brdfLUT caches the scene-independent split-sum table across assets.
	brdfLUT       []byte
	brdfLUTPath   string
	sourceBytes   int64
	peakReadBytes int64
	cache         *buildCache
	sourceCache   map[string][]byte
	externalCache map[string][]byte
	written       map[string][]byte
}

var errSourceTooLarge = errors.New("asset exceeds the execution read bound")

// Execute materializes the actions in report that the pipeline can run in
// pure Go. It returns an updated plan report and a record of the work.
//
// Execute never mutates the input report. Planning stays fast and free of
// side effects, so `gosx assets plan` keeps its behaviour.
func Execute(report Report, opts ExecuteOptions) (Report, ExecutionReport, error) {
	start := time.Now()
	root := strings.TrimSpace(opts.Root)
	if root == "" && len(report.Roots) > 0 {
		root = reportBaseRoot(report.Roots)
		if root == "" {
			root = report.Roots[0]
		}
	}
	if root == "" {
		return report, ExecutionReport{}, fmt.Errorf("assetpipe: execute needs a root directory")
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return report, ExecutionReport{}, fmt.Errorf("assetpipe: resolve root: %w", err)
	}
	outputDir := strings.TrimSpace(opts.OutputDir)
	if outputDir == "" {
		outputDir = absRoot
	}
	absOutput, err := filepath.Abs(outputDir)
	if err != nil {
		return report, ExecutionReport{}, fmt.Errorf("assetpipe: resolve output directory: %w", err)
	}
	maxBytes := opts.MaxExecuteBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxExecuteBytes
	}
	cache := openBuildCache(opts.CacheDir, opts.NoCache)
	allowed := map[string]bool{}
	for _, name := range opts.Only {
		allowed[strings.TrimSpace(name)] = true
	}

	out := Report{
		SchemaVersion: report.SchemaVersion,
		Roots:         append([]string(nil), report.Roots...),
		Assets:        make([]Asset, 0, len(report.Assets)),
		Warnings:      append([]string(nil), report.Warnings...),
		Diagnostics:   append([]Diagnostic(nil), report.Diagnostics...),
		SkinManifest:  report.SkinManifest,
	}
	execReport := ExecutionReport{SchemaVersion: ExecuteSchemaVersion, Root: filepath.ToSlash(absRoot), OutputDir: filepath.ToSlash(absOutput)}
	results := make([]assetExecutionResult, len(report.Assets))
	pending := make([]int, len(report.Assets))
	for i := range pending {
		pending[i] = i
	}
	workers := runtime.GOMAXPROCS(0)
	if workers < 1 {
		workers = 1
	}
	for len(pending) > 0 {
		batch := make([]int, 0, workers)
		deferred := make([]int, 0, len(pending))
		used := make([]DAGNode, 0, workers)
		for _, index := range pending {
			asset := report.Assets[index]
			node := DAGNode{OutDir: absOutput, OutputPaths: assetOutputPaths(asset, opts, allowed)}
			conflict := len(batch) >= workers
			for _, prior := range used {
				if dagNodesConflict(prior, node) {
					conflict = true
					break
				}
			}
			if conflict {
				deferred = append(deferred, index)
				continue
			}
			used = append(used, node)
			batch = append(batch, index)
		}
		jobs := make(chan int)
		var wg sync.WaitGroup
		workerCount := workers
		if workerCount > len(batch) {
			workerCount = len(batch)
		}
		for w := 0; w < workerCount; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for index := range jobs {
					ctx := &executeContext{
						root: absRoot, outputDir: absOutput, maxBytes: maxBytes,
						opts: opts, cache: cache, sourceCache: map[string][]byte{},
					}
					results[index] = executeOneAsset(report.Assets[index], opts, allowed, ctx)
				}
			}()
		}
		for _, index := range batch {
			jobs <- index
		}
		close(jobs)
		wg.Wait()
		pending = deferred
	}

	for i := range results {
		item := results[i]
		execReport.Results = append(execReport.Results, item.actionResults...)
		execReport.Totals.Failed += item.totals.Failed
		execReport.Totals.Skipped += item.totals.Skipped
		execReport.Totals.Executed += item.totals.Executed
		execReport.Totals.Cached += item.totals.Cached
		execReport.Totals.OutputBytes += item.totals.OutputBytes
		execReport.Totals.OutputFiles += item.totals.OutputFiles
		if item.ctx != nil {
			execReport.Warnings = append(execReport.Warnings, item.ctx.warnings...)
			execReport.Totals.SourceBytes += item.ctx.sourceBytes
			if item.ctx.peakReadBytes > execReport.Totals.PeakReadBytes {
				execReport.Totals.PeakReadBytes = item.ctx.peakReadBytes
			}
		}
		if item.dag != nil && len(item.dag.Order) > 0 {
			if execReport.DAG == nil {
				execReport.DAG = &DAGReport{Results: map[string]DAGNodeResult{}}
			}
			execReport.DAG.Order = append(execReport.DAG.Order, item.dag.Order...)
			for k, v := range item.dag.Results {
				execReport.DAG.Results[k] = v
			}
			execReport.DAG.Executed += item.dag.Executed
			execReport.DAG.Cached += item.dag.Cached
			execReport.DAG.Skipped += item.dag.Skipped
		}
		if item.err != nil {
			return out, execReport, item.err
		}
		out.Assets = append(out.Assets, item.updated)
	}

	out.Totals = reportTotals(out.Assets)
	out.Budget = reportBudget(out.Assets)
	out.Totals.ExpectedGPUBytes = out.Budget.ExpectedGPUBytes
	out.Totals.FirstFrameUploadBytes = out.Budget.FirstFrameUploadBytes
	execReport.Totals.DurationMS = time.Since(start).Milliseconds()
	return out, execReport, nil
}

type assetExecutionResult struct {
	updated       Asset
	actionResults []ActionResult
	totals        ExecuteTotals
	dag           *DAGReport
	ctx           *executeContext
	err           error
}

func executeOneAsset(asset Asset, opts ExecuteOptions, allowed map[string]bool, ctx *executeContext) assetExecutionResult {
	if ctx != nil {
		defer func() { ctx.sourceCache = nil }()
	}
	result := assetExecutionResult{updated: cloneAsset(asset), ctx: ctx}
	updated := &result.updated
	executedActions := map[string]bool{}
	var built []Variant
	dag := NewBuildDAG()
	type actionStep struct {
		idx  int
		exec executor
	}
	byAction := map[string]string{}
	var steps []actionStep
	for i, action := range updated.Actions {
		if len(allowed) > 0 && !allowed[action.Name] {
			continue
		}
		if action.Status == StatusExecuted {
			continue
		}
		exec, ok := executorFor(action.Name, updated.Kind)
		if !ok {
			if actionIsRegistered(action.Name) {
				reason := fmt.Sprintf("action %q does not support asset kind %q", action.Name, updated.Kind)
				updated.Actions[i].Status = StatusFailed
				updated.Actions[i].Reason = reason
				result.actionResults = append(result.actionResults, ActionResult{Path: updated.Path, Action: action.Name, Status: StatusFailed, Reason: reason})
				result.totals.Failed++
			}
			continue
		}
		nodeID := updated.Path + "#" + action.Name
		byAction[action.Name] = nodeID
		steps = append(steps, actionStep{idx: i, exec: exec})
	}
	for _, st := range steps {
		step := st
		nodeID := byAction[step.exec.action]
		var deps []string
		for _, depAction := range actionDAGDependencies(step.exec.action) {
			if depID, ok := byAction[depAction]; ok {
				deps = append(deps, depID)
			}
		}
		if err := dag.Add(DAGNode{
			ID: nodeID, Kind: "action:" + step.exec.action, Deps: deps, OutDir: ctx.outputDir,
			Run: func(_ *DAGRunContext) (DAGOutput, error) {
				actionStart := time.Now()
				outcome, err, cacheHit := runCachedAction(ctx, *updated, step.exec)
				elapsed := time.Since(actionStart)
				actionResult := ActionResult{
					Path: updated.Path, Action: step.exec.action,
					DurationMS: elapsed.Milliseconds(), Metrics: outcome.metrics,
				}
				switch {
				case err != nil:
					actionResult.Status = StatusFailed
					actionResult.Reason = err.Error()
					updated.Actions[step.idx].Status = StatusFailed
					updated.Actions[step.idx].Reason = err.Error()
					result.totals.Failed++
				case outcome.skipReason != "":
					actionResult.Status = StatusSkipped
					actionResult.Reason = outcome.skipReason
					result.totals.Skipped++
				default:
					actionResult.Status = StatusExecuted
					actionResult.Outputs = outcome.outputs
					updated.Actions[step.idx].Status = StatusExecuted
					executedActions[step.exec.action] = true
					built = append(built, outcome.outputs...)
					result.totals.Executed++
					if cacheHit {
						result.totals.Cached++
					}
					for _, output := range outcome.outputs {
						actionResult.OutputBytes += output.Bytes
						result.totals.OutputBytes += output.Bytes
						result.totals.OutputFiles++
					}
				}
				result.actionResults = append(result.actionResults, actionResult)
				return DAGOutput{Outputs: outcome.outputs, Metrics: outcome.metrics, SkipReason: outcome.skipReason}, nil
			},
		}); err != nil {
			result.err = err
			return result
		}
	}
	dagRep, err := dag.executeWithCache(nil)
	if err != nil {
		result.err = err
		return result
	}
	if len(dagRep.Order) > 0 {
		result.dag = &dagRep
	}
	if len(executedActions) > 0 {
		updated.Variants = mergeVariants(updated.Variants, built, executedActions)
	}
	return result
}

func assetOutputPaths(asset Asset, opts ExecuteOptions, allowed map[string]bool) []string {
	paths := make([]string, 0, len(asset.Variants)+8)
	add := func(uri string) {
		if uri != "" {
			paths = append(paths, filepath.ToSlash(uri))
		}
	}
	for _, variant := range asset.Variants {
		add(variant.URI)
	}
	for _, action := range asset.Actions {
		if len(allowed) > 0 && !allowed[action.Name] {
			continue
		}
		if action.Status == StatusExecuted {
			continue
		}
		if _, ok := executorFor(action.Name, asset.Kind); !ok {
			continue
		}
		switch action.Name {
		case "optimize-mesh":
			add(plannedVariantURI(asset, action.Name, ".opt", ".glb"))
		case "build-lod-stack":
			ratios := opts.LOD.Ratios
			if len(ratios) == 0 {
				ratios = DefaultLODRatios
			}
			for level := range ratios {
				add(lodVariantURI(asset, level))
			}
			add(siblingVariant(asset.Path, ".lod", ".json"))
		case "meshopt-compress":
			add(plannedVariantURI(asset, action.Name, ".meshopt", ".glb"))
		case DAGActionBuildMeshlets:
			add(plannedVariantURI(asset, action.Name, ".meshlets", ".bin"))
		case DAGActionBuildSplatstream:
			uri := plannedVariantURI(asset, action.Name, ".splatstream", ".bin")
			add(uri)
			add(uri + ".json")
		case DAGActionBuildAudiobake:
			add(plannedVariantURI(asset, action.Name, "", ".opus"))
		case "texture-transcode-ktx2":
			base := strings.TrimSuffix(asset.Path, filepath.Ext(asset.Path))
			add(filepath.ToSlash(base + ".textures.json"))
			if effectiveTextureOptions(opts.Texture).MipStream {
				add(filepath.ToSlash(base + ".mipstream-preview.ktx2"))
				add(filepath.ToSlash(base + ".mipstream-refinement.ktx2"))
			}
			if len(asset.Variants) == 0 {
				paths = append(paths, filepath.ToSlash(filepath.Dir(filepath.FromSlash(asset.Path))))
			}
		case "prefilter-ibl-ggx":
			add(plannedVariantURI(asset, action.Name, ".ibl", ".ktx2"))
			add(siblingVariant(asset.Path, ".irradiance", ".ktx2"))
			add(siblingVariant(asset.Path, ".ibl", ".json"))
		case "generate-split-sum-lut":
			uri := strings.TrimSpace(opts.IBL.BRDFLUTPath)
			if uri == "" {
				uri = plannedVariantURI(asset, action.Name, ".brdf-lut", ".ktx2")
			}
			add(uri)
		}
	}
	sort.Strings(paths)
	out := paths[:0]
	for _, item := range paths {
		if len(out) == 0 || out[len(out)-1] != item {
			out = append(out, item)
		}
	}
	return out
}

// mergeVariants drops the planned variants of every executed action and keeps
// the real outputs in their place. Variants of actions that did not run stay
// as plans.
func actionDAGDependencies(action string) []string {
	switch action {
	case "build-lod-stack":
		return []string{"optimize-mesh"}
	case "meshopt-compress":
		return []string{"build-lod-stack", "optimize-mesh"}
	case "generate-mips":
		return []string{"texture-transcode-ktx2"}
	case "prefilter-ibl-ggx":
		return []string{"generate-split-sum-lut"}
	default:
		return nil
	}
}

func mergeVariants(planned, built []Variant, executed map[string]bool) []Variant {
	out := make([]Variant, 0, len(planned)+len(built))
	for _, variant := range planned {
		if executed[variant.SourceAction] {
			continue
		}
		out = append(out, variant)
	}
	out = append(out, built...)
	sort.SliceStable(out, func(i, j int) bool { return out[i].URI < out[j].URI })
	return out
}

func cloneAsset(asset Asset) Asset {
	out := asset
	out.Actions = append([]Action(nil), asset.Actions...)
	out.Variants = append([]Variant(nil), asset.Variants...)
	out.Warnings = append([]string(nil), asset.Warnings...)
	out.Diagnostics = append([]Diagnostic(nil), asset.Diagnostics...)
	return out
}

func executorFor(action, kind string) (executor, bool) {
	for _, candidate := range executors {
		if candidate.action != action {
			continue
		}
		if len(candidate.kinds) == 0 {
			return candidate, true
		}
		for _, allowed := range candidate.kinds {
			if allowed == kind {
				return candidate, true
			}
		}
	}
	return executor{}, false
}

var executors = []executor{
	{action: DAGActionBuildMeshlets, kinds: []string{"glb", "gltf"}, run: runBuildMeshlets},
	{action: DAGActionBuildSplatstream, kinds: []string{"splat", "gaussian-splat"}, run: runBuildSplatstream},
	{action: DAGActionBuildAudiobake, kinds: []string{"audio"}, run: runBuildAudiobake},
	{action: "prefilter-ibl-ggx", kinds: []string{"environment"}, run: runPrefilterIBL},
	{action: "generate-split-sum-lut", kinds: []string{"environment"}, run: runSplitSumLUT},
	{action: "build-lod-stack", kinds: []string{"glb", "gltf"}, run: runBuildLODStack},
	{action: "optimize-mesh", kinds: []string{"glb", "gltf"}, run: runOptimizeMesh},
	{action: "meshopt-compress", kinds: []string{"glb", "gltf"}, run: runMeshoptCompress},
	{action: "texture-transcode-ktx2", kinds: []string{"texture"}, run: runTextureKTX2},
	{action: "generate-mips", kinds: []string{"texture"}, run: runGenerateMips},
}

func actionIsRegistered(action string) bool {
	for _, candidate := range executors {
		if candidate.action == action {
			return true
		}
	}
	return false
}

// SupportedActions lists the action names Execute can materialize.
func SupportedActions() []string {
	out := make([]string, 0, len(executors))
	for _, candidate := range executors {
		out = append(out, candidate.action)
	}
	sort.Strings(out)
	return out
}

// readSource reads one asset with the execution bound applied.
func (c *executeContext) readSource(relPath string) ([]byte, error) {
	if cached, ok := c.sourceCache[relPath]; ok {
		return cached, nil
	}
	path := filepath.Join(c.root, filepath.FromSlash(relPath))
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Size() > c.maxBytes {
		return nil, fmt.Errorf("%w: %s is %d bytes, bound is %d", errSourceTooLarge, relPath, info.Size(), c.maxBytes)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	c.sourceBytes += int64(len(data))
	if int64(len(data)) > c.peakReadBytes {
		c.peakReadBytes = int64(len(data))
	}
	c.sourceCache[relPath] = data
	return data, nil
}

// writeOutput writes one generated file below the output directory and
// returns its size.
func (c *executeContext) writeOutput(relURI string, data []byte) (int64, error) {
	path, err := rootedOutputPath(c.outputDir, relURI)
	if err != nil {
		return 0, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return 0, fmt.Errorf("create output directory: %w", err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		return 0, fmt.Errorf("write %s: %w", relURI, err)
	}
	if c.written != nil {
		c.written[relURI] = data
	}
	return int64(len(data)), nil
}

func runCachedAction(ctx *executeContext, asset Asset, exec executor) (actionOutcome, error, bool) {
	if ctx.cache == nil {
		outcome, err := exec.run(ctx, asset)
		return outcome, err, false
	}
	key, err := computeActionCacheKey(ctx, asset, exec.action)
	if err != nil {
		return actionOutcome{}, err, false
	}
	if key != "" {
		if outcome, warnings, hit := ctx.cache.loadAction(key, ctx.outputDir); hit {
			for _, w := range warnings {
				ctx.warnings = append(ctx.warnings, w)
			}
			return outcome, nil, true
		}
	}
	warnStart := len(ctx.warnings)
	ctx.written = map[string][]byte{}
	outcome, err := exec.run(ctx, asset)
	written := ctx.written
	ctx.written = nil
	if err != nil {
		return actionOutcome{}, err, false
	}
	if key != "" && (len(written) > 0 || outcome.skipReason != "") {
		newWarnings := append([]string(nil), ctx.warnings[warnStart:]...)
		_ = ctx.cache.storeAction(key, exec.action, outcome, written, newWarnings)
		if outcome.metrics == nil {
			outcome.metrics = map[string]string{}
		}
		outcome.metrics["cache"] = "miss"
	}
	return outcome, nil, false
}

func computeActionCacheKey(ctx *executeContext, asset Asset, action string) (string, error) {
	if action == "generate-split-sum-lut" {
		uri := strings.TrimSpace(ctx.opts.IBL.BRDFLUTPath)
		if uri == "" {
			uri = plannedVariantURI(asset, "generate-split-sum-lut", ".brdf-lut", ".ktx2")
		}
		return hashJSONKey(action, struct {
			URI           string `json:"uri"`
			Size          int    `json:"size"`
			Samples       int    `json:"samples"`
			Supercompress bool   `json:"supercompress"`
		}{
			URI:           uri,
			Size:          ctx.opts.IBL.BRDFLUTSize,
			Samples:       ctx.opts.IBL.BRDFSamples,
			Supercompress: false,
		})
	}
	src, err := ctx.readSource(asset.Path)
	if err != nil {
		return "", err
	}
	var optsPayload any
	var extra [][]byte
	extra = append(extra, src)
	switch action {
	case "texture-transcode-ktx2":
		optsPayload = struct {
			Path string         `json:"path"`
			Opts TextureOptions `json:"opts"`
		}{Path: asset.Path, Opts: effectiveTextureOptions(ctx.opts.Texture)}
	case "generate-mips":
		texOpts := effectiveTextureOptions(ctx.opts.Texture)
		optsPayload = struct {
			Path           string         `json:"path"`
			Filter         string         `json:"filter"`
			ColorSpace     string         `json:"colorSpace,omitempty"`
			Role           string         `json:"role,omitempty"`
			Tiers          []texture.Tier `json:"tiers,omitempty"`
			MipStream      bool           `json:"mipStream,omitempty"`
			MipStreamSplit int            `json:"mipStreamSplit,omitempty"`
		}{
			Path:           asset.Path,
			Filter:         texOpts.Filter,
			ColorSpace:     texOpts.ColorSpace,
			Role:           texOpts.Role,
			Tiers:          texOpts.Tiers,
			MipStream:      texOpts.MipStream,
			MipStreamSplit: texOpts.MipStreamSplit,
		}
	case "prefilter-ibl-ggx":
		optsPayload = struct {
			Path    string     `json:"path"`
			SpecURI string     `json:"specUri"`
			LutURI  string     `json:"lutUri"`
			IBL     IBLOptions `json:"ibl"`
		}{
			Path:    asset.Path,
			SpecURI: plannedVariantURI(asset, "prefilter-ibl-ggx", ".ibl", ".ktx2"),
			LutURI:  plannedVariantURI(asset, "generate-split-sum-lut", ".brdf-lut", ".ktx2"),
			IBL:     ctx.opts.IBL,
		}
	case "build-lod-stack":
		optsPayload = struct {
			Path string     `json:"path"`
			Opts LODOptions `json:"opts"`
		}{Path: asset.Path, Opts: ctx.opts.LOD}
		digest, err := gltfExternalDigest(ctx, asset, src)
		if err != nil {
			return "", err
		}
		extra = append(extra, digest...)
	case "optimize-mesh":
		optsPayload = struct {
			Path string          `json:"path"`
			URI  string          `json:"uri"`
			Opts OptimizeOptions `json:"opts"`
		}{Path: asset.Path, URI: plannedVariantURI(asset, "optimize-mesh", ".opt", ".glb"), Opts: ctx.opts.Optimize}
		digest, err := gltfExternalDigest(ctx, asset, src)
		if err != nil {
			return "", err
		}
		extra = append(extra, digest...)
	case "meshopt-compress":
		optsPayload = struct {
			Path string `json:"path"`
			URI  string `json:"uri"`
		}{Path: asset.Path, URI: plannedVariantURI(asset, "meshopt-compress", ".meshopt", ".glb")}
		digest, err := gltfExternalDigest(ctx, asset, src)
		if err != nil {
			return "", err
		}
		extra = append(extra, digest...)
	case DAGActionBuildMeshlets:
		optsPayload = struct {
			Path string `json:"path"`
			URI  string `json:"uri"`
		}{Path: asset.Path, URI: plannedVariantURI(asset, DAGActionBuildMeshlets, ".meshlets", ".bin")}
		digest, err := gltfExternalDigest(ctx, asset, src)
		if err != nil {
			return "", err
		}
		extra = append(extra, digest...)
	case DAGActionBuildSplatstream:
		optsPayload = struct {
			Path     string `json:"path"`
			URI      string `json:"uri"`
			PageSize int    `json:"pageSize"`
		}{Path: asset.Path, URI: plannedVariantURI(asset, DAGActionBuildSplatstream, ".splatstream", ".bin"), PageSize: 256}
	case DAGActionBuildAudiobake:
		optsPayload = struct {
			Path string         `json:"path"`
			URI  string         `json:"uri"`
			Opts audiobake.Opus `json:"opts"`
		}{Path: asset.Path, URI: plannedVariantURI(asset, DAGActionBuildAudiobake, "", ".opus"), Opts: ctx.opts.Audio}
	default:
		return "", nil
	}
	return hashJSONKey(action, optsPayload, extra...)
}

// gltfExternalDigest hashes the external buffers a glTF (JSON or GLB)
// document references, through the same bounded resolver the actions use.
// Errors propagate so an oversized dependency is refused here, before any
// action reads it in full.
func gltfExternalDigest(ctx *executeContext, asset Asset, src []byte) ([][]byte, error) {
	if asset.Kind != "gltf" && asset.Kind != "glb" {
		return nil, nil
	}
	jsonData := src
	if asset.Kind == "glb" || (len(src) >= 4 && string(src[:4]) == "glTF") {
		chunk, ok := glbJSONChunk(src)
		if !ok {
			return nil, nil
		}
		jsonData = chunk
	}
	var doc struct {
		Buffers []struct {
			URI string `json:"uri"`
		} `json:"buffers"`
	}
	if json.Unmarshal(jsonData, &doc) != nil {
		return nil, nil
	}
	resolve := gltfBufferResolver(ctx, asset.Path)
	var parts [][]byte
	for _, b := range doc.Buffers {
		if b.URI == "" || strings.HasPrefix(b.URI, "data:") {
			continue
		}
		payload, err := resolve(b.URI)
		if err != nil {
			return nil, err
		}
		parts = append(parts, []byte(b.URI), payload)
	}
	return parts, nil
}

// glbJSONChunk returns the JSON chunk of a GLB container.
func glbJSONChunk(data []byte) ([]byte, bool) {
	if len(data) < 20 || string(data[:4]) != "glTF" {
		return nil, false
	}
	offset := 12
	for offset+8 <= len(data) {
		length := int(binary.LittleEndian.Uint32(data[offset:]))
		kind := binary.LittleEndian.Uint32(data[offset+4:])
		start := offset + 8
		if start+length > len(data) {
			return nil, false
		}
		if kind == 0x4E4F534A {
			return data[start : start+length], true
		}
		offset = start + length
		if pad := offset % 4; pad != 0 {
			offset += 4 - pad
		}
	}
	return nil, false
}

func runMeshoptCompress(ctx *executeContext, asset Asset) (actionOutcome, error) {
	if asset.GLTF != nil && hasAnyExtension(*asset.GLTF, MeshoptExtension) {
		return actionOutcome{skipReason: "already EXT_meshopt_compression compressed"}, nil
	}
	data, err := ctx.readSource(asset.Path)
	if err != nil {
		return actionOutcome{}, err
	}
	glb := data
	if asset.Kind == "gltf" {
		document, err := gltfedit.Parse(data, gltfBufferResolver(ctx, asset.Path))
		if err != nil {
			return actionOutcome{}, fmt.Errorf("parse %s: %w", asset.Path, err)
		}
		glb, err = document.WriteGLB()
		if err != nil {
			return actionOutcome{}, err
		}
	}
	compressed, stats, err := compressMeshopt(glb)
	if err != nil {
		return actionOutcome{skipReason: fmt.Sprintf("meshopt skipped: %v", err)}, nil
	}
	if stats.Views == 0 {
		return actionOutcome{skipReason: "no compressible mesh buffer views"}, nil
	}
	uri := plannedVariantURI(asset, "meshopt-compress", ".meshopt", ".glb")
	size, err := ctx.writeOutput(uri, compressed)
	if err != nil {
		return actionOutcome{}, err
	}
	metrics := map[string]string{
		"bytesBefore":     strconv.Itoa(stats.BytesBefore),
		"bytesAfter":      strconv.Itoa(stats.BytesAfter),
		"views":           strconv.Itoa(stats.Views),
		"skipped":         strconv.Itoa(stats.Skipped),
		"viewBytesBefore": strconv.Itoa(stats.ViewBytesBefore),
		"viewBytesAfter":  strconv.Itoa(stats.ViewBytesAfter),
	}
	if stats.BytesBefore > 0 {
		metrics["ratio"] = strconv.FormatFloat(float64(stats.BytesAfter)/float64(stats.BytesBefore), 'f', 4, 64)
	}
	return actionOutcome{
		outputs: []Variant{{
			URI:                  uri,
			Kind:                 "model",
			Compression:          "meshopt",
			SourceAction:         "meshopt-compress",
			State:                VariantBuilt,
			Bytes:                size,
			RequiredCapabilities: []string{"meshopt"},
		}},
		metrics: metrics,
	}, nil
}

// runBuildMeshlets extracts triangle primitives from glTF and serializes packed GPU meshlet buffers.
func runBuildMeshlets(ctx *executeContext, asset Asset) (actionOutcome, error) {
	src, err := ctx.readSource(asset.Path)
	if err != nil {
		return actionOutcome{}, err
	}
	doc, err := gltfedit.Parse(src, gltfBufferResolver(ctx, asset.Path))
	if err != nil {
		return actionOutcome{}, fmt.Errorf("parse %s: %w", asset.Path, err)
	}
	var totalMeshlets, totalTriangles uint32
	var payload bytes.Buffer
	for mi, gltfMesh := range doc.Meshes {
		for pi, primitive := range gltfMesh.Primitives {
			positionIndex, ok := primitive.Attributes["POSITION"]
			if !ok {
				continue
			}
			positions, components, err := doc.ReadAccessor(positionIndex)
			if err != nil {
				return actionOutcome{}, fmt.Errorf("mesh %d primitive %d positions: %w", mi, pi, err)
			}
			if components != 3 {
				return actionOutcome{}, fmt.Errorf("mesh %d primitive %d POSITION is not VEC3", mi, pi)
			}
			mesh := meshlet.Mesh{Positions: make([]float32, len(positions))}
			for i, v := range positions {
				mesh.Positions[i] = float32(v)
			}
			if normalIndex, ok := primitive.Attributes["NORMAL"]; ok {
				values, _, err := doc.ReadAccessor(normalIndex)
				if err != nil {
					return actionOutcome{}, fmt.Errorf("mesh %d primitive %d normals: %w", mi, pi, err)
				}
				mesh.Normals = make([]float32, len(values))
				for i, v := range values {
					mesh.Normals[i] = float32(v)
				}
			}
			if index := primitive.Indices; index != nil {
				mesh.Indices, err = doc.ReadIndices(*index)
				if err != nil {
					return actionOutcome{}, fmt.Errorf("mesh %d primitive %d indices: %w", mi, pi, err)
				}
			} else {
				mesh.Indices = make([]uint32, len(mesh.Positions)/3)
				for i := range mesh.Indices {
					mesh.Indices[i] = uint32(i)
				}
			}
			built, err := meshlet.Build(mesh, meshlet.Options{})
			if err != nil {
				return actionOutcome{}, fmt.Errorf("mesh %d primitive %d: %w", mi, pi, err)
			}
			packed := meshlet.PackGPUBuffers(mesh, built.Meshlets)
			var header [16]byte
			copy(header[:4], "MSH1")
			binary.LittleEndian.PutUint32(header[4:8], packed.VertexCount)
			binary.LittleEndian.PutUint32(header[8:12], packed.IndexCount)
			binary.LittleEndian.PutUint32(header[12:16], packed.MeshletCount)
			payload.Write(header[:])
			payload.Write(packed.VertexPool)
			payload.Write(packed.IndexPool)
			payload.Write(packed.MeshletDescs)
			totalMeshlets += packed.MeshletCount
			totalTriangles += packed.TriangleCount
		}
	}
	uri := plannedVariantURI(asset, DAGActionBuildMeshlets, ".meshlets", ".bin")
	size, err := ctx.writeOutput(uri, payload.Bytes())
	if err != nil {
		return actionOutcome{}, err
	}
	return actionOutcome{outputs: []Variant{{URI: uri, Kind: "model", SourceAction: DAGActionBuildMeshlets, State: VariantBuilt, Bytes: size}}, metrics: map[string]string{"meshlets": strconv.FormatUint(uint64(totalMeshlets), 10), "triangles": strconv.FormatUint(uint64(totalTriangles), 10)}}, nil
}

// runBuildSplatstream reads a deterministic JSON point array and writes its stream and manifest.
func runBuildSplatstream(ctx *executeContext, asset Asset) (actionOutcome, error) {
	src, err := ctx.readSource(asset.Path)
	if err != nil {
		return actionOutcome{}, err
	}
	var points []splatstream.Point
	if err := json.Unmarshal(src, &points); err != nil {
		return actionOutcome{}, fmt.Errorf("decode splat points %s: %w", asset.Path, err)
	}
	var stream bytes.Buffer
	manifest, err := splatstream.Write(&stream, points, 256)
	if err != nil {
		return actionOutcome{}, fmt.Errorf("build splat stream %s: %w", asset.Path, err)
	}
	uri := plannedVariantURI(asset, DAGActionBuildSplatstream, ".splatstream", ".bin")
	size, err := ctx.writeOutput(uri, stream.Bytes())
	if err != nil {
		return actionOutcome{}, err
	}
	manifestURI := uri + ".json"
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		return actionOutcome{}, fmt.Errorf("encode splat manifest: %w", err)
	}
	manifestSize, err := ctx.writeOutput(manifestURI, manifestBytes)
	if err != nil {
		return actionOutcome{}, err
	}
	return actionOutcome{outputs: []Variant{
		{URI: uri, Kind: "splatstream", SourceAction: DAGActionBuildSplatstream, State: VariantBuilt, Bytes: size},
		{URI: manifestURI, Kind: "manifest", SourceAction: DAGActionBuildSplatstream, State: VariantBuilt, Bytes: manifestSize},
	}, metrics: map[string]string{"points": strconv.Itoa(len(points)), "pages": strconv.Itoa(len(manifest.Pages))}}, nil
}

// runBuildAudiobake encodes one WAV to Opus through audiobake.
func runBuildAudiobake(ctx *executeContext, asset Asset) (actionOutcome, error) {
	src, err := ctx.readSource(asset.Path)
	if err != nil {
		return actionOutcome{}, err
	}
	tmp, err := os.MkdirTemp("", "assetpipe-audiobake-")
	if err != nil {
		return actionOutcome{}, fmt.Errorf("create audio temp directory: %w", err)
	}
	defer os.RemoveAll(tmp)
	sourcePath := filepath.Join(tmp, "source.wav")
	encodedPath := filepath.Join(tmp, "encoded.ogg")
	if err := os.WriteFile(sourcePath, src, 0o600); err != nil {
		return actionOutcome{}, fmt.Errorf("stage audio source: %w", err)
	}
	if _, err := audiobake.EncodeOpus(sourcePath, encodedPath, ctx.opts.Audio); err != nil {
		return actionOutcome{}, fmt.Errorf("bake audio %s: %w", asset.Path, err)
	}
	encoded, err := os.ReadFile(encodedPath)
	if err != nil {
		return actionOutcome{}, fmt.Errorf("read encoded audio: %w", err)
	}
	uri := plannedVariantURI(asset, DAGActionBuildAudiobake, "", ".opus")
	size, err := ctx.writeOutput(uri, encoded)
	if err != nil {
		return actionOutcome{}, err
	}
	return actionOutcome{outputs: []Variant{{URI: uri, Kind: "audio", Compression: "opus", SourceAction: DAGActionBuildAudiobake, State: VariantBuilt, Bytes: size}}}, nil
}

func (c *executeContext) warn(format string, args ...any) {
	c.warnings = append(c.warnings, fmt.Sprintf(format, args...))
}

// plannedVariantURI finds the URI the plan reserved for an action, so the
// executor writes where the plan promised.
func plannedVariantURI(asset Asset, sourceAction, fallbackSuffix, fallbackExt string) string {
	for _, variant := range asset.Variants {
		if variant.SourceAction == sourceAction {
			return variant.URI
		}
	}
	return siblingVariant(asset.Path, fallbackSuffix, fallbackExt)
}

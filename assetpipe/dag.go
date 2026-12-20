package assetpipe

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
)

const dagCacheVersion = 1

// DAG action names materialized by Execute. Keep their build- prefix so the
// sorted supported-action list retains its historical leading build action.
const (
	DAGActionBuildMeshlets    = "build-meshlets"
	DAGActionBuildSplatstream = "build-splatstream"
	DAGActionBuildAudiobake   = "build-audiobake"
)

// DAGNode defines one incremental unit of work in a BuildDAG.
type DAGNode struct {
	ID          string
	Kind        string
	Deps        []string
	CacheKey    string
	BypassCache bool
	OutDir      string
	// OutputPaths lists relative files or directory prefixes written below OutDir.
	// Nodes without declarations are conservatively serialized against nodes in
	// overlapping output directories.
	OutputPaths []string
	Run         func(ctx *DAGRunContext) (DAGOutput, error)
}

// DAGOutput captures a node's deterministic output digest, generated files, and
// optional summary metrics.
type DAGOutput struct {
	ContentHash string            `json:"contentHash"`
	Outputs     []Variant         `json:"outputs,omitempty"`
	Metrics     map[string]string `json:"metrics,omitempty"`
	Warnings    []string          `json:"warnings,omitempty"`
	SkipReason  string            `json:"skipReason,omitempty"`
	Payload     any               `json:"-"`
}

// DAGRunContext provides upstream hashes, cached payload references, and
// tracked file emission to a running DAG node.
type DAGRunContext struct {
	NodeID     string
	DepHashes  map[string]string
	DepOutputs map[string][]Variant
	Files      map[string][]byte
	outDir     string
}

// WriteOutput writes relURI under the node's OutDir and records its bytes for
// content-addressed DAG caching.
func (c *DAGRunContext) WriteOutput(relURI string, data []byte) (int64, error) {
	if c == nil || c.outDir == "" {
		return 0, errors.New("assetpipe dag: output directory is empty")
	}
	if err := writeFileUnder(c.outDir, relURI, data); err != nil {
		return 0, err
	}
	if c.Files == nil {
		c.Files = map[string][]byte{}
	}
	copied := make([]byte, len(data))
	copy(copied, data)
	c.Files[filepath.ToSlash(relURI)] = copied
	return int64(len(data)), nil
}

// DAGNodeResult records execution and cache status for one DAG node.
type DAGNodeResult struct {
	ID         string            `json:"id"`
	Kind       string            `json:"kind"`
	Key        string            `json:"key"`
	OutputHash string            `json:"outputHash,omitempty"`
	Cached     bool              `json:"cached,omitempty"`
	Skipped    bool              `json:"skipped,omitempty"`
	SkipReason string            `json:"skipReason,omitempty"`
	Outputs    []Variant         `json:"outputs,omitempty"`
	Metrics    map[string]string `json:"metrics,omitempty"`
	Warnings   []string          `json:"warnings,omitempty"`
}

// DAGReport summarizes a full incremental DAG pass.
type DAGReport struct {
	Order    []string                 `json:"order"`
	Results  map[string]DAGNodeResult `json:"results"`
	Payloads map[string]any           `json:"-"`
	Executed int                      `json:"executed"`
	Cached   int                      `json:"cached"`
	Skipped  int                      `json:"skipped"`
}

type cachedDAGEntry struct {
	Version    int               `json:"version"`
	Key        string            `json:"key"`
	Kind       string            `json:"kind"`
	OutputHash string            `json:"outputHash"`
	Outputs    []Variant         `json:"outputs,omitempty"`
	Metrics    map[string]string `json:"metrics,omitempty"`
	Warnings   []string          `json:"warnings,omitempty"`
	Blobs      []cachedBlobRef   `json:"blobs,omitempty"`
}

// BuildDAG is a content-hashed directed acyclic build graph shared by Execute
// and BuildModels. Unchanged nodes hit the build cache and propagate stable
// output digests; changing an upstream node invalidates only affected
// downstream dependents.
type BuildDAG struct {
	nodes map[string]DAGNode
	order []string
}

// NewBuildDAG creates an empty incremental build graph.
func NewBuildDAG() *BuildDAG {
	return &BuildDAG{nodes: map[string]DAGNode{}}
}

// Add registers node in the graph, validating unique non-empty IDs.
func (d *BuildDAG) Add(node DAGNode) error {
	id := strings.TrimSpace(node.ID)
	if id == "" {
		return errors.New("assetpipe dag: node ID is empty")
	}
	if _, exists := d.nodes[id]; exists {
		return fmt.Errorf("assetpipe dag: duplicate node %q", id)
	}
	node.ID = id
	node.Deps = append([]string(nil), node.Deps...)
	node.OutputPaths = append([]string(nil), node.OutputPaths...)
	d.nodes[id] = node
	return nil
}

func dagNodesConflict(a, b DAGNode) bool {
	if a.OutDir == "" || b.OutDir == "" {
		return false
	}
	aDir, err := filepath.Abs(a.OutDir)
	if err != nil {
		aDir = filepath.Clean(a.OutDir)
	}
	bDir, err := filepath.Abs(b.OutDir)
	if err != nil {
		bDir = filepath.Clean(b.OutDir)
	}
	if !dagPathsOverlap(aDir, bDir) {
		return false
	}
	if len(a.OutputPaths) == 0 || len(b.OutputPaths) == 0 {
		return true
	}
	for _, aPath := range a.OutputPaths {
		aTarget, ok := dagOutputTarget(aDir, aPath)
		if !ok {
			return true
		}
		for _, bPath := range b.OutputPaths {
			bTarget, ok := dagOutputTarget(bDir, bPath)
			if !ok || dagPathsOverlap(aTarget, bTarget) {
				return true
			}
		}
	}
	return false
}

func dagOutputTarget(dir, rel string) (string, bool) {
	if rel == "" || filepath.IsAbs(filepath.FromSlash(rel)) {
		return "", false
	}
	clean := filepath.Clean(filepath.FromSlash(rel))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", false
	}
	target, err := filepath.Abs(filepath.Join(dir, clean))
	if err != nil {
		return "", false
	}
	return target, true
}

func dagPathsOverlap(a, b string) bool {
	rel, err := filepath.Rel(a, b)
	if err == nil && (rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))) {
		return true
	}
	rel, err = filepath.Rel(b, a)
	return err == nil && (rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))))
}

// Order computes a deterministic topological order using Kahn's algorithm,
// returning an error on missing dependencies or dependency cycles.
func (d *BuildDAG) Order() ([]string, error) {
	inDegree := make(map[string]int, len(d.nodes))
	dependents := make(map[string][]string, len(d.nodes))
	for id, node := range d.nodes {
		seen := map[string]bool{}
		for _, dep := range node.Deps {
			if _, ok := d.nodes[dep]; !ok {
				return nil, fmt.Errorf("assetpipe dag: node %q depends on unknown node %q", id, dep)
			}
			if seen[dep] {
				continue
			}
			seen[dep] = true
			inDegree[id]++
			dependents[dep] = append(dependents[dep], id)
		}
		if _, ok := inDegree[id]; !ok {
			inDegree[id] = 0
		}
	}

	var ready []string
	for id, deg := range inDegree {
		if deg == 0 {
			ready = append(ready, id)
		}
	}
	sort.Strings(ready)

	order := make([]string, 0, len(d.nodes))
	for len(ready) > 0 {
		id := ready[0]
		ready = ready[1:]
		order = append(order, id)
		nexts := dependents[id]
		sort.Strings(nexts)
		for _, nxt := range nexts {
			inDegree[nxt]--
			if inDegree[nxt] == 0 {
				ready = append(ready, nxt)
				sort.Strings(ready)
			}
		}
	}
	if len(order) != len(d.nodes) {
		return nil, errors.New("assetpipe dag: dependency cycle detected")
	}
	d.order = order
	return append([]string(nil), order...), nil
}

// Execute runs all nodes in topological order using cacheDir (when noCache is
// false) to skip unchanged nodes whose upstream dependency digests match.
func (d *BuildDAG) Execute(cacheDir string, noCache bool) (DAGReport, error) {
	return d.executeWithCache(openBuildCache(cacheDir, noCache))
}

func (d *BuildDAG) executeWithCache(cache *buildCache) (DAGReport, error) {
	order, err := d.Order()
	if err != nil {
		return DAGReport{}, err
	}
	rep := DAGReport{
		Order:    order,
		Results:  make(map[string]DAGNodeResult, len(order)),
		Payloads: make(map[string]any, len(order)),
	}
	outHashes := make(map[string]string, len(order))
	outVariants := make(map[string][]Variant, len(order))

	indegree := make(map[string]int, len(order))
	dependents := make(map[string][]string, len(order))
	for id, node := range d.nodes {
		seen := make(map[string]bool)
		for _, dep := range node.Deps {
			if !seen[dep] {
				seen[dep] = true
				indegree[id]++
				dependents[dep] = append(dependents[dep], id)
			}
		}
	}
	ready := make([]string, 0, len(order))
	for id := range d.nodes {
		if indegree[id] == 0 {
			ready = append(ready, id)
		}
	}
	sort.Strings(ready)

	type nodeTask struct {
		node       DAGNode
		key        string
		depHashes  map[string]string
		depOutputs map[string][]Variant
	}
	type nodeDone struct {
		result DAGNodeResult
		output DAGOutput
		hash   string
		err    error
	}
	var cacheMu sync.Mutex
	workers := runtime.GOMAXPROCS(0)
	if workers < 1 {
		workers = 1
	}

	for len(ready) > 0 {
		batch := make([]string, 0, len(ready))
		deferred := make([]string, 0, len(ready))
		used := make([]DAGNode, 0, len(ready))
		for _, id := range ready {
			node := d.nodes[id]
			conflicts := false
			for _, prior := range used {
				if dagNodesConflict(prior, node) {
					conflicts = true
					break
				}
			}
			if conflicts {
				deferred = append(deferred, id)
				continue
			}
			used = append(used, node)
			batch = append(batch, id)
		}
		tasks := make([]nodeTask, len(batch))
		for i, id := range batch {
			node := d.nodes[id]
			depHashes := make(map[string]string, len(node.Deps))
			depOutputs := make(map[string][]Variant, len(node.Deps))
			depPairs := make([]string, 0, len(node.Deps))
			for _, dep := range node.Deps {
				h := outHashes[dep]
				depHashes[dep] = h
				depOutputs[dep] = outVariants[dep]
				depPairs = append(depPairs, dep+"="+h)
			}
			sort.Strings(depPairs)
			key, keyErr := hashJSONKey("dag:"+node.Kind, map[string]any{
				"version": dagCacheVersion, "id": node.ID, "cacheKey": node.CacheKey, "deps": depPairs,
			})
			if keyErr != nil {
				return rep, keyErr
			}
			tasks[i] = nodeTask{node: node, key: key, depHashes: depHashes, depOutputs: depOutputs}
		}

		done := make([]nodeDone, len(tasks))
		jobs := make(chan int)
		var wg sync.WaitGroup
		workerCount := workers
		if workerCount > len(tasks) {
			workerCount = len(tasks)
		}
		for w := 0; w < workerCount; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range jobs {
					task := tasks[i]
					node := task.node
					if !node.BypassCache {
						cacheMu.Lock()
						entry, hit := cache.loadDAGNode(task.key, node.OutDir)
						cacheMu.Unlock()
						if hit {
							done[i] = nodeDone{result: DAGNodeResult{
								ID: node.ID, Kind: node.Kind, Key: task.key, OutputHash: entry.OutputHash,
								Cached: true, Outputs: entry.Outputs, Metrics: entry.Metrics, Warnings: entry.Warnings,
							}, hash: entry.OutputHash, output: DAGOutput{Outputs: entry.Outputs}}
							continue
						}
					}
					runCtx := &DAGRunContext{NodeID: node.ID, DepHashes: task.depHashes, DepOutputs: task.depOutputs, outDir: node.OutDir}
					var out DAGOutput
					var runErr error
					if node.Run != nil {
						out, runErr = node.Run(runCtx)
					}
					if runErr != nil {
						done[i].err = fmt.Errorf("dag node %q: %w", node.ID, runErr)
						continue
					}
					if out.ContentHash == "" {
						out.ContentHash = computeDAGOutputHash(task.key, out.Outputs, runCtx.Files, out.SkipReason)
					}
					res := DAGNodeResult{ID: node.ID, Kind: node.Kind, Key: task.key, OutputHash: out.ContentHash,
						Skipped: out.SkipReason != "", SkipReason: out.SkipReason, Outputs: out.Outputs, Metrics: out.Metrics, Warnings: out.Warnings}
					if out.SkipReason == "" && !node.BypassCache && cache != nil {
						cacheMu.Lock()
						_ = cache.storeDAGNode(task.key, node.Kind, out.ContentHash, out.Outputs, out.Metrics, out.Warnings, runCtx.Files)
						cacheMu.Unlock()
					}
					done[i] = nodeDone{result: res, output: out, hash: out.ContentHash}
				}
			}()
		}
		for i := range tasks {
			jobs <- i
		}
		close(jobs)
		wg.Wait()

		// Batch order is sorted, so both the selected error and report updates
		// are stable regardless of worker completion order.
		for i, id := range batch {
			if done[i].err != nil {
				return rep, done[i].err
			}
			item := done[i]
			rep.Results[id] = item.result
			if item.result.Cached {
				rep.Cached++
			} else if item.result.Skipped {
				rep.Skipped++
			} else {
				rep.Executed++
			}
			if item.output.Payload != nil {
				rep.Payloads[id] = item.output.Payload
			}
			outHashes[id] = item.hash
			outVariants[id] = item.result.Outputs
			for _, nxt := range dependents[id] {
				indegree[nxt]--
				if indegree[nxt] == 0 {
					deferred = append(deferred, nxt)
				}
			}
		}
		ready = deferred
		sort.Strings(ready)
	}
	return rep, nil
}

func computeDAGOutputHash(key string, outputs []Variant, files map[string][]byte, skipReason string) string {
	h := sha256.New()
	h.Write([]byte(key))
	h.Write([]byte(skipReason))
	if encoded, err := json.Marshal(outputs); err == nil {
		h.Write(encoded)
		h.Write([]byte{0})
	} else {
		for _, v := range outputs {
			h.Write([]byte(v.URI))
			h.Write([]byte{0})
		}
	}
	uris := make([]string, 0, len(files))
	for u := range files {
		uris = append(uris, u)
	}
	sort.Strings(uris)
	for _, u := range uris {
		sum := sha256.Sum256(files[u])
		h.Write([]byte(u))
		h.Write(sum[:])
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (c *buildCache) loadDAGNode(key, outDir string) (cachedDAGEntry, bool) {
	if c == nil || key == "" {
		return cachedDAGEntry{}, false
	}
	raw, err := os.ReadFile(c.entryPath("dag", key))
	if err != nil {
		return cachedDAGEntry{}, false
	}
	var entry cachedDAGEntry
	if err := json.Unmarshal(raw, &entry); err != nil || entry.Version != dagCacheVersion || entry.Key != key {
		return cachedDAGEntry{}, false
	}
	if len(entry.Blobs) > 0 {
		if outDir == "" {
			return cachedDAGEntry{}, false
		}
		if err := c.materializeBlobs(outDir, entry.Blobs); err != nil {
			return cachedDAGEntry{}, false
		}
	}
	metrics := make(map[string]string, len(entry.Metrics)+1)
	for k, v := range entry.Metrics {
		metrics[k] = v
	}
	metrics["cache"] = "hit"
	entry.Metrics = metrics
	return entry, true
}

func (c *buildCache) storeDAGNode(key, kind, outHash string, outputs []Variant, metrics map[string]string, warnings []string, files map[string][]byte) error {
	if c == nil || key == "" {
		return nil
	}
	uris := make([]string, 0, len(files))
	for uri := range files {
		uris = append(uris, uri)
	}
	sort.Strings(uris)
	blobs := make([]cachedBlobRef, 0, len(uris))
	for _, uri := range uris {
		data := files[uri]
		hash, err := c.storeBlob(data)
		if err != nil {
			return err
		}
		blobs = append(blobs, cachedBlobRef{URI: uri, SHA256: hash, Bytes: int64(len(data))})
	}
	entry := cachedDAGEntry{
		Version:    dagCacheVersion,
		Key:        key,
		Kind:       kind,
		OutputHash: outHash,
		Outputs:    outputs,
		Metrics:    metrics,
		Warnings:   warnings,
		Blobs:      blobs,
	}
	data, err := json.MarshalIndent(entry, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(c.entryPath("dag", key), append(data, '\n'))
}

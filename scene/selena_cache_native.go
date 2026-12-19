//go:build !js || !wasm

package scene

import (
	"container/list"
	"crypto/sha256"
	"encoding/json"
	"slices"
	"strings"
	"sync"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/selena"
	"m31labs.dev/selena/bindings"
	"m31labs.dev/selena/hir"
)

type selenaCacheKey struct {
	source                [32]byte
	material, targets     string
	modules               string
	mrt                   bool
	firstInstanceLocation int
	optimize              bool
}

type selenaCacheEntry struct {
	key    selenaCacheKey
	result selena.Result
	bytes  int
}

type selenaInflight struct {
	done   chan struct{}
	result selena.Result
	err    error
}

// SelenaCacheStats reports Selena compile cache telemetry.
type SelenaCacheStats struct {
	Hits      int64
	Misses    int64
	Warmups   int64
	Evictions int64
	Entries   int
	Bytes     int
}

// SelenaWarmupSpec describes one shader variant to pre-warm in the compile cache.
type SelenaWarmupSpec struct {
	Source  []byte
	Options SelenaMaterialOptions
}

var compiledSelena = struct {
	sync.Mutex
	entries   map[selenaCacheKey]*list.Element
	inflight  map[selenaCacheKey]*selenaInflight
	order     list.List
	bytes     int
	hits      int64
	misses    int64
	warmups   int64
	evictions int64
}{
	entries:  make(map[selenaCacheKey]*list.Element),
	inflight: make(map[selenaCacheKey]*selenaInflight),
}

// SelenaCompileCacheStats returns a consistent snapshot of the native Selena
// shader compile cache counters and current occupancy.
func SelenaCompileCacheStats() SelenaCacheStats {
	compiledSelena.Lock()
	defer compiledSelena.Unlock()
	return SelenaCacheStats{
		Hits:      compiledSelena.hits,
		Misses:    compiledSelena.misses,
		Warmups:   compiledSelena.warmups,
		Evictions: compiledSelena.evictions,
		Entries:   compiledSelena.order.Len(),
		Bytes:     compiledSelena.bytes,
	}
}

// ResetSelenaCompileCache clears all cached compiled Selena results and resets
// the cache telemetry counters.
func ResetSelenaCompileCache() {
	compiledSelena.Lock()
	defer compiledSelena.Unlock()
	clear(compiledSelena.entries)
	compiledSelena.order.Init()
	compiledSelena.bytes = 0
	compiledSelena.hits = 0
	compiledSelena.misses = 0
	compiledSelena.warmups = 0
	compiledSelena.evictions = 0
}

// WarmupSelenaMaterial pre-compiles and caches one Selena material if it is not
// already present in the compile cache. It returns true when the entry was
// already warm (a cache hit) and false when a new warmup compile occurred.
func WarmupSelenaMaterial(source []byte, opts SelenaMaterialOptions) (bool, error) {
	_, hit, err := compileSelenaCachedWithMode(source, selena.CompileOptions{
		Material:              opts.Material,
		SpecularMRT:           opts.SpecularMRT,
		Targets:               selenaMaterialTargets(opts),
		FirstInstanceLocation: opts.FirstInstanceLocation,
		Optimize:              true,
	}, opts.Modules, true)
	return hit, err
}

// WarmupSelenaCache pre-warms a batch of Selena materials into the compile cache
// and returns the resulting cache telemetry snapshot.
func WarmupSelenaCache(specs ...SelenaWarmupSpec) (SelenaCacheStats, error) {
	for _, spec := range specs {
		if _, err := WarmupSelenaMaterial(spec.Source, spec.Options); err != nil {
			return SelenaCompileCacheStats(), err
		}
	}
	return SelenaCompileCacheStats(), nil
}

func compileSelenaCached(source []byte, opts selena.CompileOptions, modules []string) (selena.Result, error) {
	res, _, err := compileSelenaCachedWithMode(source, opts, modules, false)
	return res, err
}

func compileSelenaCachedWithMode(source []byte, opts selena.CompileOptions, modules []string, warmup bool) (selena.Result, bool, error) {
	var targets strings.Builder
	for _, target := range opts.Targets {
		targets.WriteString(string(target))
		targets.WriteByte(0)
	}
	key := selenaCacheKey{sha256.Sum256(source), opts.Material, targets.String(), strings.Join(modules, "\x00"), opts.SpecularMRT, opts.FirstInstanceLocation, opts.Optimize}
	compiledSelena.Lock()
	if entry := compiledSelena.entries[key]; entry != nil {
		compiledSelena.order.MoveToFront(entry)
		compiledSelena.hits++
		result := entry.Value.(selenaCacheEntry).result
		compiledSelena.Unlock()
		result.Layout = cloneSelenaLayout(result.Layout)
		return result, true, nil
	}
	if flight := compiledSelena.inflight[key]; flight != nil {
		compiledSelena.Unlock()
		<-flight.done
		if flight.err != nil {
			return flight.result, false, flight.err
		}
		compiledSelena.Lock()
		compiledSelena.hits++
		compiledSelena.Unlock()
		result := flight.result
		result.Layout = cloneSelenaLayout(result.Layout)
		return result, true, nil
	}
	flight := &selenaInflight{done: make(chan struct{})}
	compiledSelena.inflight[key] = flight
	compiledSelena.Unlock()

	result, err := selenaCompile(source, opts, modules)
	if err != nil {
		compiledSelena.Lock()
		delete(compiledSelena.inflight, key)
		if !warmup {
			compiledSelena.misses++
		}
		compiledSelena.Unlock()
		flight.result = result
		flight.err = err
		close(flight.done)
		return result, false, err
	}
	// Retain the binding contract and shader strings; release parser and IR data.
	result = selena.Result{Material: hir.Material{Name: strings.Clone(result.Material.Name)}, Layout: result.Layout, Artifacts: result.Artifacts}
	encoded, _ := json.Marshal(result.Layout)
	size := 2048 + 2*len(encoded) + len(key.material) + len(key.targets)
	for _, a := range result.Artifacts {
		size += 2 * (len(a.Source) + len(a.Vertex) + len(a.Fragment))
		if a.SpecularMRT != nil {
			size += 2 * (len(a.SpecularMRT.Source) + len(a.SpecularMRT.Fragment))
		}
	}
	compiledSelena.Lock()
	delete(compiledSelena.inflight, key)
	if warmup {
		compiledSelena.warmups++
	} else {
		compiledSelena.misses++
	}
	if size <= 8<<20 {
		if compiledSelena.entries[key] == nil {
			for compiledSelena.order.Len() >= 64 || compiledSelena.bytes+size > 8<<20 {
				old := compiledSelena.order.Back()
				value := old.Value.(selenaCacheEntry)
				delete(compiledSelena.entries, value.key)
				compiledSelena.bytes -= value.bytes
				compiledSelena.evictions++
				compiledSelena.order.Remove(old)
			}
			key.material = strings.Clone(key.material)
			key.modules = strings.Clone(key.modules)
			compiledSelena.entries[key] = compiledSelena.order.PushFront(selenaCacheEntry{key, result, size})
			compiledSelena.bytes += size
		}
	}
	compiledSelena.Unlock()
	flight.result = result
	close(flight.done)
	result.Layout = cloneSelenaLayout(result.Layout)
	return result, false, nil
}

func cloneSelenaLayout(layout bindings.Layout) bindings.Layout {
	layout.UniformBlock.Fields = slices.Clone(layout.UniformBlock.Fields)
	layout.UniformBlock.Defaults = slices.Clone(layout.UniformBlock.Defaults)
	for i := range layout.UniformBlock.Defaults {
		layout.UniformBlock.Defaults[i].Values = append([]float32(nil), layout.UniformBlock.Defaults[i].Values...)
	}
	layout.Attributes = slices.Clone(layout.Attributes)
	layout.Textures = slices.Clone(layout.Textures)
	layout.States = slices.Clone(layout.States)
	layout.Context = slices.Clone(layout.Context)
	layout.InstanceAttributes = slices.Clone(layout.InstanceAttributes)
	layout.Requires.GLExtensions = slices.Clone(layout.Requires.GLExtensions)
	layout.Requires.GLTexSizeUniforms = slices.Clone(layout.Requires.GLTexSizeUniforms)
	if layout.SpecularOutput != nil {
		copy := *layout.SpecularOutput
		copy.GLExtensions = slices.Clone(copy.GLExtensions)
		layout.SpecularOutput = &copy
	}
	if layout.Grid != nil {
		copy := *layout.Grid
		layout.Grid = &copy
	}
	if layout.Surface != nil {
		copy := *layout.Surface
		copy.TextureNames = slices.Clone(copy.TextureNames)
		copy.Outputs = slices.Clone(copy.Outputs)
		layout.Surface = &copy
	}
	if layout.Pipeline != nil {
		copy := *layout.Pipeline
		layout.Pipeline = &copy
	}
	return layout
}

// ShaderProgram returns an authored target artifact retained in the descriptor.
// Availability describes transport, not execution support on the current host.
func (m CustomMaterial) ShaderProgram(target string) (engine.ShaderProgram, bool) {
	return engine.ShaderProgramFromLayout(m.ShaderLayout, target)
}

// ShaderProgram returns a retained target artifact from canonical material IR.
func (m IRMaterial) ShaderProgram(target string) (engine.ShaderProgram, bool) {
	return engine.ShaderProgramFromLayout(m.ShaderLayout, target)
}

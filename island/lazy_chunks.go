package island

import (
	"bytes"
	"encoding/json"
	"html"
	"strings"
)

// Canonical v0.70 content-gated Lazy Scene3D feature keys.
// These match scene.LazyFeature* without importing package scene into
// package island's production dependency graph.
const (
	LazyChunkVisBuffer        = "visbuffer"
	LazyChunkVSM              = "vsm"
	LazyChunkTAAU             = "taau"
	LazyChunkHairSSS          = "hair-sss"
	LazyChunkGPUBVH           = "gpu-bvh"
	LazyChunkGI               = "gi"
	LazyChunkPathTracer       = "pathtracer"
	LazyChunkElioVFX          = "elio-vfx"
	LazyChunkElioSynth        = "elio-synth"
	LazyChunkWorldStream      = "world-stream"
	LazyChunkPipelineIDBCache = "pipeline-idb-cache"
)

// LazyChunkSpec describes one content-gated v0.70 Scene3D lazy feature chunk.
type LazyChunkSpec struct {
	Key           string // Feature flag key, e.g. "visbuffer"
	FeatureName   string // build.json runtime.features key, e.g. "scene3d-visbuffer"
	ChunkFile     string // Unhashed chunk filename, e.g. "bootstrap-feature-scene3d-visbuffer.js"
	DefaultPath   string // Compatibility URL path, e.g. "/gosx/bootstrap-feature-scene3d-visbuffer.js"
	DataAttr      string // HTML data attribute for lazy URL, e.g. "data-gosx-scene3d-visbuffer-url"
	IntegrityAttr string // HTML data attribute for SRI digest, e.g. "data-gosx-scene3d-visbuffer-integrity"
}

func makeLazyChunkSpec(key string) LazyChunkSpec {
	featureName := "scene3d-" + key
	chunkFile := "bootstrap-feature-" + featureName + ".js"
	return LazyChunkSpec{
		Key:           key,
		FeatureName:   featureName,
		ChunkFile:     chunkFile,
		DefaultPath:   "/gosx/" + chunkFile,
		DataAttr:      "data-gosx-" + featureName + "-url",
		IntegrityAttr: "data-gosx-" + featureName + "-integrity",
	}
}

var lazyChunkRegistry = [...]LazyChunkSpec{
	makeLazyChunkSpec(LazyChunkVisBuffer),
	makeLazyChunkSpec(LazyChunkVSM),
	makeLazyChunkSpec(LazyChunkTAAU),
	makeLazyChunkSpec(LazyChunkHairSSS),
	makeLazyChunkSpec(LazyChunkGPUBVH),
	makeLazyChunkSpec(LazyChunkGI),
	makeLazyChunkSpec(LazyChunkPathTracer),
	makeLazyChunkSpec(LazyChunkElioVFX),
	makeLazyChunkSpec(LazyChunkElioSynth),
	makeLazyChunkSpec(LazyChunkWorldStream),
	makeLazyChunkSpec(LazyChunkPipelineIDBCache),
}

// LazyChunkSpecs returns the canonical ordered table of content-gated
// v0.70 Lazy Scene3D lazy chunks.
func LazyChunkSpecs() []LazyChunkSpec {
	out := make([]LazyChunkSpec, len(lazyChunkRegistry))
	copy(out, lazyChunkRegistry[:])
	return out
}

// LookupLazyChunkSpec looks up a LazyChunkSpec by its feature key
// (for example, "visbuffer" or "hair-sss") or manifest feature name
// (for example, "scene3d-visbuffer").
func LookupLazyChunkSpec(key string) (LazyChunkSpec, bool) {
	normalized := strings.TrimSpace(strings.ToLower(key))
	for _, spec := range lazyChunkRegistry {
		if spec.Key == normalized || spec.FeatureName == normalized {
			return spec, true
		}
	}
	return LazyChunkSpec{}, false
}

// ResolvedLazyChunk pairs a LazyChunkSpec with its resolved public URL
// and optional SRI integrity string.
type ResolvedLazyChunk struct {
	Spec      LazyChunkSpec
	URL       string
	Integrity string
}

// HasAnyLazyChunkFlag reports whether flags enables at least one registered
// Lazy Scene3D chunk.
func HasAnyLazyChunkFlag(flags map[string]bool) bool {
	if len(flags) == 0 {
		return false
	}
	for _, spec := range lazyChunkRegistry {
		if flags[spec.Key] || flags[spec.FeatureName] {
			return true
		}
	}
	return false
}

// ResolveLazyChunkURLs resolves lazy chunk URLs only for enabled Lazy
// features in deterministic registry order. When flags is nil, empty, or all
// false, it returns nil without invoking resolver, guaranteeing zero extra URLs
// or wire bytes for simple scenes.
//
// If resolver is nil, spec.DefaultPath is used. If resolver returns an empty
// string for a feature, that feature is omitted.
func ResolveLazyChunkURLs(flags map[string]bool, resolver func(LazyChunkSpec) string) []ResolvedLazyChunk {
	if !HasAnyLazyChunkFlag(flags) {
		return nil
	}
	var resolved []ResolvedLazyChunk
	for _, spec := range lazyChunkRegistry {
		if !flags[spec.Key] && !flags[spec.FeatureName] {
			continue
		}
		rawURL := spec.DefaultPath
		if resolver != nil {
			rawURL = resolver(spec)
		}
		rawURL = strings.TrimSpace(rawURL)
		if rawURL == "" {
			continue
		}
		resolved = append(resolved, ResolvedLazyChunk{
			Spec: spec,
			URL:  rawURL,
		})
	}
	if len(resolved) == 0 {
		return nil
	}
	return resolved
}

// ResolveLazyChunkURLsWithIntegrity behaves like ResolveLazyChunkURLs
// while also attaching optional SRI integrity metadata from resolver.
func ResolveLazyChunkURLsWithIntegrity(flags map[string]bool, resolver func(LazyChunkSpec) (url string, integrity string)) []ResolvedLazyChunk {
	if !HasAnyLazyChunkFlag(flags) {
		return nil
	}
	var resolved []ResolvedLazyChunk
	for _, spec := range lazyChunkRegistry {
		if !flags[spec.Key] && !flags[spec.FeatureName] {
			continue
		}
		rawURL := spec.DefaultPath
		integrity := ""
		if resolver != nil {
			rawURL, integrity = resolver(spec)
		}
		rawURL = strings.TrimSpace(rawURL)
		integrity = strings.TrimSpace(integrity)
		if rawURL == "" {
			continue
		}
		resolved = append(resolved, ResolvedLazyChunk{
			Spec:      spec,
			URL:       rawURL,
			Integrity: integrity,
		})
	}
	if len(resolved) == 0 {
		return nil
	}
	return resolved
}

// AppendLazyChunkDataAttrs appends HTML data-gosx-scene3d-<key>-url (and
// optional -integrity) attributes for resolved chunks to b. When resolved is
// empty, it writes zero bytes.
func AppendLazyChunkDataAttrs(b *strings.Builder, resolved []ResolvedLazyChunk) {
	if b == nil || len(resolved) == 0 {
		return
	}
	for _, item := range resolved {
		url := strings.TrimSpace(item.URL)
		if url == "" {
			continue
		}
		b.WriteByte(' ')
		b.WriteString(item.Spec.DataAttr)
		b.WriteString(`="`)
		b.WriteString(html.EscapeString(url))
		b.WriteByte('"')
		if integrity := strings.TrimSpace(item.Integrity); integrity != "" {
			b.WriteByte(' ')
			b.WriteString(item.Spec.IntegrityAttr)
			b.WriteString(`="`)
			b.WriteString(html.EscapeString(integrity))
			b.WriteByte('"')
		}
	}
}

// FormatLazyChunkDataAttrs returns the formatted HTML data attributes for
// resolved chunks, or "" (zero bytes) when resolved is empty.
func FormatLazyChunkDataAttrs(resolved []ResolvedLazyChunk) string {
	if len(resolved) == 0 {
		return ""
	}
	var b strings.Builder
	AppendLazyChunkDataAttrs(&b, resolved)
	return b.String()
}

// ResolveLazyChunks resolves any enabled Lazy lazy chunks against r's
// configured build manifest or /gosx/ compatibility URLs and SRI digests.
// It returns nil when no Lazy features are enabled.
func (r *Renderer) ResolveLazyChunks(flags map[string]bool) []ResolvedLazyChunk {
	if r == nil || !HasAnyLazyChunkFlag(flags) {
		return nil
	}
	return ResolveLazyChunkURLsWithIntegrity(flags, func(spec LazyChunkSpec) (string, string) {
		path := r.requiredFeaturePath(spec.FeatureName)
		if strings.TrimSpace(path) == "" {
			return "", ""
		}
		integrity := r.compatRuntimeIntegrity(path)
		if integrity == "" {
			integrity = sriIntegrity(r.compatRuntimeHash(path))
		}
		return path, integrity
	})
}

func (r *Renderer) writeLazyChunkURLs(b *strings.Builder, flags map[string]bool) {
	if r == nil || b == nil || !HasAnyLazyChunkFlag(flags) {
		return
	}
	AppendLazyChunkDataAttrs(b, r.ResolveLazyChunks(flags))
}

// Scene3DLazyChunkFlags inspects every GoSXScene3D engine registered on r
// and returns the union of enabled Lazy chunk keys, or nil when none of
// the scenes opt into any Lazy feature.
func (r *Renderer) Scene3DLazyChunkFlags() map[string]bool {
	if r == nil || r.manifest == nil {
		return nil
	}
	var merged map[string]bool
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		detected := DetectLazyChunkFlags(entry.Props)
		if len(detected) == 0 {
			continue
		}
		if merged == nil {
			merged = map[string]bool{}
		}
		for _, spec := range lazyChunkRegistry {
			if detected[spec.Key] {
				merged[spec.Key] = true
			}
		}
	}
	return merged
}

// DetectLazyChunkFlags inspects a serialized Scene3D props payload without
// importing package scene and returns the enabled Lazy feature keys, or nil
// when no Lazy features are opted in.
func DetectLazyChunkFlags(propsJSON []byte) map[string]bool {
	trimmed := bytes.TrimSpace(propsJSON)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil
	}
	var root rawLazyChunkEnvelope
	if json.Unmarshal(trimmed, &root) != nil {
		return nil
	}
	var flags map[string]bool
	add := func(key string) {
		if flags == nil {
			flags = map[string]bool{}
		}
		flags[key] = true
	}
	collectLazyChunkEnvelope(&root, add)
	if root.Environment != nil {
		collectLazyChunkEnvelope(root.Environment, add)
	}
	if root.Scene != nil {
		collectLazyChunkEnvelope(root.Scene, add)
		if root.Scene.Environment != nil {
			collectLazyChunkEnvelope(root.Scene.Environment, add)
		}
	}
	return flags
}

type rawLazyChunkPostEffect struct {
	Kind    string `json:"kind"`
	Enabled *bool  `json:"enabled"`
}

type rawLazyChunkNode struct {
	HairSSS        json.RawMessage `json:"hairSSS"`
	HairSSSKebab   json.RawMessage `json:"hair-sss"`
	ElioVFX        json.RawMessage `json:"elioVFX"`
	ElioVFXKebab   json.RawMessage `json:"elio-vfx"`
	ElioSynth      json.RawMessage `json:"elioSynth"`
	ElioSynthKebab json.RawMessage `json:"elio-synth"`
}

type rawLazyChunkEnvelope struct {
	VisBuffer             json.RawMessage          `json:"visBuffer"`
	VSM                   json.RawMessage          `json:"vsm"`
	TAAU                  json.RawMessage          `json:"taau"`
	HairSSS               json.RawMessage          `json:"hairSSS"`
	HairSSSKebab          json.RawMessage          `json:"hair-sss"`
	GPUBVH                json.RawMessage          `json:"gpuBVH"`
	GPUBVHKebab           json.RawMessage          `json:"gpu-bvh"`
	GI                    json.RawMessage          `json:"gi"`
	PathTracer            json.RawMessage          `json:"pathTracer"`
	ElioVFX               json.RawMessage          `json:"elioVFX"`
	ElioVFXKebab          json.RawMessage          `json:"elio-vfx"`
	ElioSynth             json.RawMessage          `json:"elioSynth"`
	ElioSynthKebab        json.RawMessage          `json:"elio-synth"`
	FloatingOrigin        json.RawMessage          `json:"floatingOrigin"`
	FloatingOriginKebab   json.RawMessage          `json:"floating-origin"`
	WorldStream           json.RawMessage          `json:"worldStream"`
	WorldStreamKebab      json.RawMessage          `json:"world-stream"`
	PipelineIDBCache      json.RawMessage          `json:"pipelineIDBCache"`
	PipelineIDBCacheKebab json.RawMessage          `json:"pipeline-idb-cache"`
	AreaLights            []json.RawMessage        `json:"areaLights"`
	PostEffects           []rawLazyChunkPostEffect `json:"postEffects"`
	PostFX                []rawLazyChunkPostEffect `json:"postFX"`
	Materials             []rawLazyChunkNode       `json:"materials"`
	Objects               []rawLazyChunkNode       `json:"objects"`
	ComputeParticles      []rawLazyChunkNode       `json:"computeParticles"`
	Environment           *rawLazyChunkEnvelope    `json:"environment"`
	Scene                 *rawLazyChunkEnvelope    `json:"scene"`
}

func collectLazyChunkEnvelope(env *rawLazyChunkEnvelope, add func(string)) {
	if env == nil {
		return
	}
	if isLazyFieldEnabled(env.VisBuffer) {
		add(LazyChunkVisBuffer)
	}
	if isLazyFieldEnabled(env.VSM) {
		add(LazyChunkVSM)
	}
	if isLazyFieldEnabled(env.TAAU) || hasLazyPostEffect(env.PostEffects, LazyChunkTAAU) || hasLazyPostEffect(env.PostFX, LazyChunkTAAU) {
		add(LazyChunkTAAU)
	}
	if isLazyFieldEnabledTwo(env.HairSSS, env.HairSSSKebab) || len(env.AreaLights) > 0 || anyNodeLazyField(env.Materials, env.Objects, func(n rawLazyChunkNode) bool {
		return isLazyFieldEnabledTwo(n.HairSSS, n.HairSSSKebab)
	}) {
		add(LazyChunkHairSSS)
	}
	if isLazyFieldEnabledTwo(env.GPUBVH, env.GPUBVHKebab) {
		add(LazyChunkGPUBVH)
	}
	if isLazyFieldEnabled(env.GI) {
		add(LazyChunkGI)
		add(LazyChunkGPUBVH)
	}
	if isLazyFieldEnabled(env.PathTracer) {
		add(LazyChunkPathTracer)
		add(LazyChunkGPUBVH)
	}
	if isLazyFieldEnabledTwo(env.ElioVFX, env.ElioVFXKebab) || anyNodeLazyField(env.ComputeParticles, nil, func(n rawLazyChunkNode) bool {
		return isLazyFieldEnabledTwo(n.ElioVFX, n.ElioVFXKebab)
	}) {
		add(LazyChunkElioVFX)
	}
	if isLazyFieldEnabledTwo(env.ElioSynth, env.ElioSynthKebab) || anyNodeLazyField(env.Materials, env.Objects, func(n rawLazyChunkNode) bool {
		return isLazyFieldEnabledTwo(n.ElioSynth, n.ElioSynthKebab)
	}) {
		add(LazyChunkElioSynth)
	}
	if isLazyFieldEnabledTwo(env.FloatingOrigin, env.FloatingOriginKebab) || isLazyFieldEnabledTwo(env.WorldStream, env.WorldStreamKebab) {
		add(LazyChunkWorldStream)
	}
	if isLazyFieldEnabledTwo(env.PipelineIDBCache, env.PipelineIDBCacheKebab) {
		add(LazyChunkPipelineIDBCache)
	}
}

func anyNodeLazyField(a, b []rawLazyChunkNode, match func(rawLazyChunkNode) bool) bool {
	for i := range a {
		if match(a[i]) {
			return true
		}
	}
	for i := range b {
		if match(b[i]) {
			return true
		}
	}
	return false
}

func hasLazyPostEffect(effects []rawLazyChunkPostEffect, kind string) bool {
	for _, fx := range effects {
		if strings.EqualFold(strings.TrimSpace(fx.Kind), kind) && (fx.Enabled == nil || *fx.Enabled) {
			return true
		}
	}
	return false
}

func isLazyFieldEnabledTwo(primary, fallback json.RawMessage) bool {
	if len(bytes.TrimSpace(primary)) > 0 && !bytes.Equal(bytes.TrimSpace(primary), []byte("null")) {
		return isLazyFieldEnabled(primary)
	}
	return isLazyFieldEnabled(fallback)
}

func isLazyFieldEnabled(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("false")) {
		return false
	}
	if bytes.Equal(trimmed, []byte("true")) {
		return true
	}
	if trimmed[0] != '{' {
		return false
	}
	var opt struct {
		Enabled bool `json:"enabled"`
	}
	if json.Unmarshal(trimmed, &opt) != nil {
		return false
	}
	return opt.Enabled
}

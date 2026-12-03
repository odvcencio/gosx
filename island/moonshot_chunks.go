package island

import (
	"bytes"
	"encoding/json"
	"html"
	"strings"
)

// Canonical v0.70 content-gated Moonshot Scene3D feature keys.
// These match scene.MoonshotFeature* without importing package scene into
// package island's production dependency graph.
const (
	MoonshotChunkVisBuffer        = "visbuffer"
	MoonshotChunkVSM              = "vsm"
	MoonshotChunkTAAU             = "taau"
	MoonshotChunkHairSSS          = "hair-sss"
	MoonshotChunkGPUBVH           = "gpu-bvh"
	MoonshotChunkGI               = "gi"
	MoonshotChunkPathTracer       = "pathtracer"
	MoonshotChunkElioVFX          = "elio-vfx"
	MoonshotChunkElioSynth        = "elio-synth"
	MoonshotChunkWorldStream      = "world-stream"
	MoonshotChunkPipelineIDBCache = "pipeline-idb-cache"
)

// MoonshotChunkSpec describes one content-gated v0.70 Scene3D lazy feature chunk.
type MoonshotChunkSpec struct {
	Key           string // Feature flag key, e.g. "visbuffer"
	FeatureName   string // build.json runtime.features key, e.g. "scene3d-visbuffer"
	ChunkFile     string // Unhashed chunk filename, e.g. "bootstrap-feature-scene3d-visbuffer.js"
	DefaultPath   string // Compatibility URL path, e.g. "/gosx/bootstrap-feature-scene3d-visbuffer.js"
	DataAttr      string // HTML data attribute for lazy URL, e.g. "data-gosx-scene3d-visbuffer-url"
	IntegrityAttr string // HTML data attribute for SRI digest, e.g. "data-gosx-scene3d-visbuffer-integrity"
}

func makeMoonshotChunkSpec(key string) MoonshotChunkSpec {
	featureName := "scene3d-" + key
	chunkFile := "bootstrap-feature-" + featureName + ".js"
	return MoonshotChunkSpec{
		Key:           key,
		FeatureName:   featureName,
		ChunkFile:     chunkFile,
		DefaultPath:   "/gosx/" + chunkFile,
		DataAttr:      "data-gosx-" + featureName + "-url",
		IntegrityAttr: "data-gosx-" + featureName + "-integrity",
	}
}

var moonshotChunkRegistry = [...]MoonshotChunkSpec{
	makeMoonshotChunkSpec(MoonshotChunkVisBuffer),
	makeMoonshotChunkSpec(MoonshotChunkVSM),
	makeMoonshotChunkSpec(MoonshotChunkTAAU),
	makeMoonshotChunkSpec(MoonshotChunkHairSSS),
	makeMoonshotChunkSpec(MoonshotChunkGPUBVH),
	makeMoonshotChunkSpec(MoonshotChunkGI),
	makeMoonshotChunkSpec(MoonshotChunkPathTracer),
	makeMoonshotChunkSpec(MoonshotChunkElioVFX),
	makeMoonshotChunkSpec(MoonshotChunkElioSynth),
	makeMoonshotChunkSpec(MoonshotChunkWorldStream),
	makeMoonshotChunkSpec(MoonshotChunkPipelineIDBCache),
}

// MoonshotChunkSpecs returns the canonical ordered table of content-gated
// v0.70 Moonshot Scene3D lazy chunks.
func MoonshotChunkSpecs() []MoonshotChunkSpec {
	out := make([]MoonshotChunkSpec, len(moonshotChunkRegistry))
	copy(out, moonshotChunkRegistry[:])
	return out
}

// LookupMoonshotChunkSpec looks up a MoonshotChunkSpec by its feature key
// (for example, "visbuffer" or "hair-sss") or manifest feature name
// (for example, "scene3d-visbuffer").
func LookupMoonshotChunkSpec(key string) (MoonshotChunkSpec, bool) {
	normalized := strings.TrimSpace(strings.ToLower(key))
	for _, spec := range moonshotChunkRegistry {
		if spec.Key == normalized || spec.FeatureName == normalized {
			return spec, true
		}
	}
	return MoonshotChunkSpec{}, false
}

// ResolvedMoonshotChunk pairs a MoonshotChunkSpec with its resolved public URL
// and optional SRI integrity string.
type ResolvedMoonshotChunk struct {
	Spec      MoonshotChunkSpec
	URL       string
	Integrity string
}

// HasAnyMoonshotChunkFlag reports whether flags enables at least one registered
// Moonshot Scene3D chunk.
func HasAnyMoonshotChunkFlag(flags map[string]bool) bool {
	if len(flags) == 0 {
		return false
	}
	for _, spec := range moonshotChunkRegistry {
		if flags[spec.Key] || flags[spec.FeatureName] {
			return true
		}
	}
	return false
}

// ResolveMoonshotChunkURLs resolves lazy chunk URLs only for enabled Moonshot
// features in deterministic registry order. When flags is nil, empty, or all
// false, it returns nil without invoking resolver, guaranteeing zero extra URLs
// or wire bytes for simple scenes.
//
// If resolver is nil, spec.DefaultPath is used. If resolver returns an empty
// string for a feature, that feature is omitted.
func ResolveMoonshotChunkURLs(flags map[string]bool, resolver func(MoonshotChunkSpec) string) []ResolvedMoonshotChunk {
	if !HasAnyMoonshotChunkFlag(flags) {
		return nil
	}
	var resolved []ResolvedMoonshotChunk
	for _, spec := range moonshotChunkRegistry {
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
		resolved = append(resolved, ResolvedMoonshotChunk{
			Spec: spec,
			URL:  rawURL,
		})
	}
	if len(resolved) == 0 {
		return nil
	}
	return resolved
}

// ResolveMoonshotChunkURLsWithIntegrity behaves like ResolveMoonshotChunkURLs
// while also attaching optional SRI integrity metadata from resolver.
func ResolveMoonshotChunkURLsWithIntegrity(flags map[string]bool, resolver func(MoonshotChunkSpec) (url string, integrity string)) []ResolvedMoonshotChunk {
	if !HasAnyMoonshotChunkFlag(flags) {
		return nil
	}
	var resolved []ResolvedMoonshotChunk
	for _, spec := range moonshotChunkRegistry {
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
		resolved = append(resolved, ResolvedMoonshotChunk{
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

// AppendMoonshotChunkDataAttrs appends HTML data-gosx-scene3d-<key>-url (and
// optional -integrity) attributes for resolved chunks to b. When resolved is
// empty, it writes zero bytes.
func AppendMoonshotChunkDataAttrs(b *strings.Builder, resolved []ResolvedMoonshotChunk) {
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

// FormatMoonshotChunkDataAttrs returns the formatted HTML data attributes for
// resolved chunks, or "" (zero bytes) when resolved is empty.
func FormatMoonshotChunkDataAttrs(resolved []ResolvedMoonshotChunk) string {
	if len(resolved) == 0 {
		return ""
	}
	var b strings.Builder
	AppendMoonshotChunkDataAttrs(&b, resolved)
	return b.String()
}

// ResolveMoonshotChunks resolves any enabled Moonshot lazy chunks against r's
// configured build manifest or /gosx/ compatibility URLs and SRI digests.
// It returns nil when no Moonshot features are enabled.
func (r *Renderer) ResolveMoonshotChunks(flags map[string]bool) []ResolvedMoonshotChunk {
	if r == nil || !HasAnyMoonshotChunkFlag(flags) {
		return nil
	}
	return ResolveMoonshotChunkURLsWithIntegrity(flags, func(spec MoonshotChunkSpec) (string, string) {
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

func (r *Renderer) writeMoonshotChunkURLs(b *strings.Builder, flags map[string]bool) {
	if r == nil || b == nil || !HasAnyMoonshotChunkFlag(flags) {
		return
	}
	AppendMoonshotChunkDataAttrs(b, r.ResolveMoonshotChunks(flags))
}

// Scene3DMoonshotChunkFlags inspects every GoSXScene3D engine registered on r
// and returns the union of enabled Moonshot chunk keys, or nil when none of
// the scenes opt into any Moonshot feature.
func (r *Renderer) Scene3DMoonshotChunkFlags() map[string]bool {
	if r == nil || r.manifest == nil {
		return nil
	}
	var merged map[string]bool
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		detected := DetectMoonshotChunkFlags(entry.Props)
		if len(detected) == 0 {
			continue
		}
		if merged == nil {
			merged = map[string]bool{}
		}
		for _, spec := range moonshotChunkRegistry {
			if detected[spec.Key] {
				merged[spec.Key] = true
			}
		}
	}
	return merged
}

// DetectMoonshotChunkFlags inspects a serialized Scene3D props payload without
// importing package scene and returns the enabled Moonshot feature keys, or nil
// when no Moonshot features are opted in.
func DetectMoonshotChunkFlags(propsJSON []byte) map[string]bool {
	trimmed := bytes.TrimSpace(propsJSON)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil
	}
	var root rawMoonshotChunkEnvelope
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
	collectMoonshotChunkEnvelope(&root, add)
	if root.Environment != nil {
		collectMoonshotChunkEnvelope(root.Environment, add)
	}
	if root.Scene != nil {
		collectMoonshotChunkEnvelope(root.Scene, add)
		if root.Scene.Environment != nil {
			collectMoonshotChunkEnvelope(root.Scene.Environment, add)
		}
	}
	return flags
}

type rawMoonshotChunkPostEffect struct {
	Kind    string `json:"kind"`
	Enabled *bool  `json:"enabled"`
}

type rawMoonshotChunkNode struct {
	HairSSS        json.RawMessage `json:"hairSSS"`
	HairSSSKebab   json.RawMessage `json:"hair-sss"`
	ElioVFX        json.RawMessage `json:"elioVFX"`
	ElioVFXKebab   json.RawMessage `json:"elio-vfx"`
	ElioSynth      json.RawMessage `json:"elioSynth"`
	ElioSynthKebab json.RawMessage `json:"elio-synth"`
}

type rawMoonshotChunkEnvelope struct {
	VisBuffer             json.RawMessage              `json:"visBuffer"`
	VSM                   json.RawMessage              `json:"vsm"`
	TAAU                  json.RawMessage              `json:"taau"`
	HairSSS               json.RawMessage              `json:"hairSSS"`
	HairSSSKebab          json.RawMessage              `json:"hair-sss"`
	GPUBVH                json.RawMessage              `json:"gpuBVH"`
	GPUBVHKebab           json.RawMessage              `json:"gpu-bvh"`
	GI                    json.RawMessage              `json:"gi"`
	PathTracer            json.RawMessage              `json:"pathTracer"`
	ElioVFX               json.RawMessage              `json:"elioVFX"`
	ElioVFXKebab          json.RawMessage              `json:"elio-vfx"`
	ElioSynth             json.RawMessage              `json:"elioSynth"`
	ElioSynthKebab        json.RawMessage              `json:"elio-synth"`
	FloatingOrigin        json.RawMessage              `json:"floatingOrigin"`
	FloatingOriginKebab   json.RawMessage              `json:"floating-origin"`
	WorldStream           json.RawMessage              `json:"worldStream"`
	WorldStreamKebab      json.RawMessage              `json:"world-stream"`
	PipelineIDBCache      json.RawMessage              `json:"pipelineIDBCache"`
	PipelineIDBCacheKebab json.RawMessage              `json:"pipeline-idb-cache"`
	AreaLights            []json.RawMessage            `json:"areaLights"`
	PostEffects           []rawMoonshotChunkPostEffect `json:"postEffects"`
	PostFX                []rawMoonshotChunkPostEffect `json:"postFX"`
	Materials             []rawMoonshotChunkNode       `json:"materials"`
	Objects               []rawMoonshotChunkNode       `json:"objects"`
	ComputeParticles      []rawMoonshotChunkNode       `json:"computeParticles"`
	Environment           *rawMoonshotChunkEnvelope    `json:"environment"`
	Scene                 *rawMoonshotChunkEnvelope    `json:"scene"`
}

func collectMoonshotChunkEnvelope(env *rawMoonshotChunkEnvelope, add func(string)) {
	if env == nil {
		return
	}
	if isMoonshotFieldEnabled(env.VisBuffer) {
		add(MoonshotChunkVisBuffer)
	}
	if isMoonshotFieldEnabled(env.VSM) {
		add(MoonshotChunkVSM)
	}
	if isMoonshotFieldEnabled(env.TAAU) || hasMoonshotPostEffect(env.PostEffects, MoonshotChunkTAAU) || hasMoonshotPostEffect(env.PostFX, MoonshotChunkTAAU) {
		add(MoonshotChunkTAAU)
	}
	if isMoonshotFieldEnabledTwo(env.HairSSS, env.HairSSSKebab) || len(env.AreaLights) > 0 || anyNodeMoonshotField(env.Materials, env.Objects, func(n rawMoonshotChunkNode) bool {
		return isMoonshotFieldEnabledTwo(n.HairSSS, n.HairSSSKebab)
	}) {
		add(MoonshotChunkHairSSS)
	}
	if isMoonshotFieldEnabledTwo(env.GPUBVH, env.GPUBVHKebab) {
		add(MoonshotChunkGPUBVH)
	}
	if isMoonshotFieldEnabled(env.GI) {
		add(MoonshotChunkGI)
		add(MoonshotChunkGPUBVH)
	}
	if isMoonshotFieldEnabled(env.PathTracer) {
		add(MoonshotChunkPathTracer)
		add(MoonshotChunkGPUBVH)
	}
	if isMoonshotFieldEnabledTwo(env.ElioVFX, env.ElioVFXKebab) || anyNodeMoonshotField(env.ComputeParticles, nil, func(n rawMoonshotChunkNode) bool {
		return isMoonshotFieldEnabledTwo(n.ElioVFX, n.ElioVFXKebab)
	}) {
		add(MoonshotChunkElioVFX)
	}
	if isMoonshotFieldEnabledTwo(env.ElioSynth, env.ElioSynthKebab) || anyNodeMoonshotField(env.Materials, env.Objects, func(n rawMoonshotChunkNode) bool {
		return isMoonshotFieldEnabledTwo(n.ElioSynth, n.ElioSynthKebab)
	}) {
		add(MoonshotChunkElioSynth)
	}
	if isMoonshotFieldEnabledTwo(env.FloatingOrigin, env.FloatingOriginKebab) || isMoonshotFieldEnabledTwo(env.WorldStream, env.WorldStreamKebab) {
		add(MoonshotChunkWorldStream)
	}
	if isMoonshotFieldEnabledTwo(env.PipelineIDBCache, env.PipelineIDBCacheKebab) {
		add(MoonshotChunkPipelineIDBCache)
	}
}

func anyNodeMoonshotField(a, b []rawMoonshotChunkNode, match func(rawMoonshotChunkNode) bool) bool {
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

func hasMoonshotPostEffect(effects []rawMoonshotChunkPostEffect, kind string) bool {
	for _, fx := range effects {
		if strings.EqualFold(strings.TrimSpace(fx.Kind), kind) && (fx.Enabled == nil || *fx.Enabled) {
			return true
		}
	}
	return false
}

func isMoonshotFieldEnabledTwo(primary, fallback json.RawMessage) bool {
	if len(bytes.TrimSpace(primary)) > 0 && !bytes.Equal(bytes.TrimSpace(primary), []byte("null")) {
		return isMoonshotFieldEnabled(primary)
	}
	return isMoonshotFieldEnabled(fallback)
}

func isMoonshotFieldEnabled(raw json.RawMessage) bool {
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

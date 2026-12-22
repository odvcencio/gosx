package island

import (
	"bytes"
	"encoding/json"
	"html"
	"slices"
	"strings"

	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/internal/scenechunks"
	"m31labs.dev/gosx/internal/sceneprobe"
)

// Content-gated Scene3D feature keys from the shared registry.
// Package island does not depend on package scene.
const (
	LazyChunkVisBuffer        = scenechunks.VisBuffer
	LazyChunkVSM              = scenechunks.VSM
	LazyChunkTAAU             = scenechunks.TAAU
	LazyChunkHairSSS          = scenechunks.HairSSS
	LazyChunkGPUBVH           = scenechunks.GPUBVH
	LazyChunkGI               = scenechunks.GI
	LazyChunkPathTracer       = scenechunks.PathTracer
	LazyChunkNeuralML         = scenechunks.NeuralML
	LazyChunkElioVFX          = scenechunks.ElioVFX
	LazyChunkElioSynth        = scenechunks.ElioSynth
	LazyChunkWorldStream      = scenechunks.WorldStream
	LazyChunkPipelineIDBCache = scenechunks.PipelineIDBCache
	LazyChunkSWRaster         = scenechunks.SWRaster
	LazyChunkVisBufferTile    = scenechunks.VisBufferTile
	LazyChunkRadianceCascades = scenechunks.RadianceCascades
	LazyChunkOptics           = scenechunks.Optics
	LazyChunkStudioIBL        = scenechunks.StudioIBL
	LazyChunkPlanarReflector  = scenechunks.PlanarReflector
	LazyChunkSelenaEffect     = scenechunks.SelenaEffect
	LazyChunkGPUDriven        = scenechunks.GPUDriven
	LazyChunkFoliage          = scenechunks.Foliage
	LazyChunkWaterWakes       = scenechunks.WaterWakes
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

// LazyChunkSpecs returns the canonical ordered content-gated chunk metadata.
// New features follow the original eleven keys to preserve their order.
func LazyChunkSpecs() []LazyChunkSpec {
	var out []LazyChunkSpec
	for _, spec := range scenechunks.Legacy() {
		out = append(out, LazyChunkSpec{spec.Key, spec.FeatureName, spec.ChunkFile, spec.DefaultPath, spec.DataAttr, spec.IntegrityAttr})
	}
	return out
}

// LookupLazyChunkSpec accepts a feature key or manifest feature name.
func LookupLazyChunkSpec(key string) (LazyChunkSpec, bool) {
	spec, ok := scenechunks.Lookup(key)
	if !ok || spec.LegacyOrder == 0 {
		return LazyChunkSpec{}, false
	}
	return LazyChunkSpec{spec.Key, spec.FeatureName, spec.ChunkFile, spec.DefaultPath, spec.DataAttr, spec.IntegrityAttr}, true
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
	for _, spec := range LazyChunkSpecs() {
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
	for _, spec := range LazyChunkSpecs() {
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
	for _, spec := range LazyChunkSpecs() {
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
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") || len(entry.Props) == 0 {
			continue
		}
		detected := sceneProbe(entry).LazyChunkFlags()
		if len(detected) == 0 {
			continue
		}
		if merged == nil {
			merged = map[string]bool{}
		}
		for _, spec := range LazyChunkSpecs() {
			if detected[spec.Key] {
				merged[spec.Key] = true
			}
		}
	}
	// A Go program, an island or a hub can switch a setting on after the page
	// is served, and the browser can only load a chunk whose address the page
	// lists. Listing an address downloads nothing.
	if r.sceneCanChangeAfterLoad() {
		if merged == nil {
			merged = map[string]bool{}
		}
		for _, spec := range LazyChunkSpecs() {
			merged[spec.Key] = true
		}
	}
	return merged
}

func (r *Renderer) sceneCanChangeAfterLoad() bool {
	if r.scene3DNeedsHydrateChunk() {
		return true
	}
	if len(r.manifest.Islands) == 0 && len(r.manifest.Hubs) == 0 {
		return false
	}
	return slices.ContainsFunc(r.manifest.Engines, func(entry hydrate.EngineEntry) bool {
		return strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D")
	})
}

// DetectLazyChunkFlags inspects a serialized Scene3D props payload without
// importing package scene and returns the enabled Lazy feature keys, or nil
// when no Lazy features are opted in.
func DetectLazyChunkFlags(propsJSON []byte) map[string]bool {
	trimmed := bytes.TrimSpace(propsJSON)
	if len(trimmed) == 0 || trimmed[0] != '{' || !json.Valid(trimmed) {
		return nil
	}
	detected := sceneprobe.Decode(trimmed).LazyChunkFlags()
	if len(detected) == 0 {
		return nil
	}
	flags := make(map[string]bool, len(detected))
	for k, v := range detected {
		if v {
			flags[k] = true
		}
	}
	return flags
}

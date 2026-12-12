package assetpipe

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// ShaderManifestSchemaVersion versions the build-time shader manifest contract.
const ShaderManifestSchemaVersion = 2

// ShaderManifest records deterministic hashes, variant keys, and pre-warm
// metadata for compiled Selena and Elio shader artifacts in a build.
type ShaderManifest struct {
	SchemaVersion int                   `json:"schemaVersion"`
	Generator     string                `json:"generator"`
	ManifestHash  string                `json:"manifestHash"`
	Entries       []ShaderManifestEntry `json:"entries,omitempty"`
	Prewarm       []ShaderPrewarmEntry  `json:"prewarm,omitempty"`
}

// ShaderManifestEntry describes one compiled shader or compute variant.
type ShaderManifestEntry struct {
	Source                string                        `json:"source"`
	Artifact              string                        `json:"artifact,omitempty"`
	Backend               string                        `json:"backend"`
	Material              string                        `json:"material,omitempty"`
	Kind                  string                        `json:"kind,omitempty"`
	ABI                   string                        `json:"abi,omitempty"`
	VariantKey            string                        `json:"variantKey"`
	Hash                  string                        `json:"hash"`
	Targets               []string                      `json:"targets,omitempty"`
	Modules               []string                      `json:"modules,omitempty"`
	TargetHashes          map[string]string             `json:"targetHashes,omitempty"`
	Overrides             map[string]float64            `json:"overrides,omitempty"`
	StageConstants        map[string]map[string]float64 `json:"stageConstants,omitempty"`
	FirstInstanceLocation int                           `json:"firstInstanceLocation,omitempty"`
	SpecularMRT           bool                          `json:"specularMRT,omitempty"`
	Prewarm               *ShaderPrewarmSpec            `json:"prewarm,omitempty"`
}

// ShaderPrewarmSpec captures pipeline pre-warming hints for one entry.
type ShaderPrewarmSpec struct {
	Priority    int                `json:"priority,omitempty"`
	Skinned     bool               `json:"skinned,omitempty"`
	Instanced   bool               `json:"instanced,omitempty"`
	DoubleSided bool               `json:"doubleSided,omitempty"`
	CastShadow  bool               `json:"castShadow,omitempty"`
	SpecularMRT bool               `json:"specularMRT,omitempty"`
	Overrides   map[string]float64 `json:"overrides,omitempty"`
}

// ShaderPrewarmEntry is the flattened, priority-sorted pre-warm record emitted
// in ShaderManifest.Prewarm so runtime loaders can warm critical pipelines first.
type ShaderPrewarmEntry struct {
	VariantKey  string             `json:"variantKey"`
	EntryHash   string             `json:"entryHash"`
	Backend     string             `json:"backend"`
	Kind        string             `json:"kind,omitempty"`
	Material    string             `json:"material,omitempty"`
	Targets     []string           `json:"targets,omitempty"`
	Priority    int                `json:"priority,omitempty"`
	Skinned     bool               `json:"skinned,omitempty"`
	Instanced   bool               `json:"instanced,omitempty"`
	DoubleSided bool               `json:"doubleSided,omitempty"`
	CastShadow  bool               `json:"castShadow,omitempty"`
	SpecularMRT bool               `json:"specularMRT,omitempty"`
	Overrides   map[string]float64 `json:"overrides,omitempty"`
}

// ShaderVariantSpec defines the canonical axes that distinguish two shader
// pipeline variants in a build.
type ShaderVariantSpec struct {
	Source                string
	Backend               string
	Material              string
	Kind                  string
	ABI                   string
	Targets               []string
	Modules               []string
	Outputs               []string
	Overrides             map[string]float64
	FirstInstanceLocation int
	SpecularMRT           bool
	Displace              bool
	Skinned               bool
	Instanced             bool
	DoubleSided           bool
	CastShadow            bool
}

// ShaderManifestInput describes one compiled shader artifact fed into
// BuildShaderManifest.
type ShaderManifestInput struct {
	Source                string
	Artifact              string
	Backend               string
	Material              string
	Kind                  string
	ABI                   string
	SourceSHA256          string
	Targets               []string
	Modules               []string
	Outputs               []string
	TargetPayloads        map[string]string
	Overrides             map[string]float64
	StageConstants        map[string]map[string]float64
	FirstInstanceLocation int
	SpecularMRT           bool
	Displace              bool
	Prewarm               *ShaderPrewarmSpec
}

// ShaderVariantKey returns a deterministic canonical variant key for spec.
func ShaderVariantKey(spec ShaderVariantSpec) string {
	targets := sortedUniqueStrings(spec.Targets)
	modules := sortedUniqueStrings(spec.Modules)
	outputs := sortedUniqueStrings(spec.Outputs)

	var parts []string
	parts = append(parts, "src="+normalizeSlashPath(spec.Source))
	if b := strings.ToLower(strings.TrimSpace(spec.Backend)); b != "" {
		parts = append(parts, "backend="+b)
	}
	if m := strings.TrimSpace(spec.Material); m != "" {
		parts = append(parts, "mat="+m)
	}
	if k := strings.ToLower(strings.TrimSpace(spec.Kind)); k != "" {
		parts = append(parts, "kind="+k)
	}
	if abi := strings.TrimSpace(spec.ABI); abi != "" {
		parts = append(parts, "abi="+abi)
	}
	if len(targets) > 0 {
		parts = append(parts, "targets="+strings.Join(targets, ","))
	}
	if len(modules) > 0 {
		parts = append(parts, "modules="+strings.Join(modules, ","))
	}
	if len(outputs) > 0 {
		parts = append(parts, "outputs="+strings.Join(outputs, ","))
	}
	if spec.FirstInstanceLocation != 0 {
		parts = append(parts, "firstInst="+strconv.Itoa(spec.FirstInstanceLocation))
	}
	if spec.SpecularMRT {
		parts = append(parts, "specularMRT=1")
	}
	if spec.Displace {
		parts = append(parts, "displace=1")
	}
	if spec.Skinned {
		parts = append(parts, "skinned=1")
	}
	if spec.Instanced {
		parts = append(parts, "instanced=1")
	}
	if spec.DoubleSided {
		parts = append(parts, "doubleSided=1")
	}
	if spec.CastShadow {
		parts = append(parts, "castShadow=1")
	}
	if len(spec.Overrides) > 0 {
		ovKeys := make([]string, 0, len(spec.Overrides))
		for k := range spec.Overrides {
			ovKeys = append(ovKeys, k)
		}
		sort.Strings(ovKeys)
		ovParts := make([]string, 0, len(ovKeys))
		for _, k := range ovKeys {
			ovParts = append(ovParts, k+"="+strconv.FormatFloat(spec.Overrides[k], 'g', -1, 64))
		}
		parts = append(parts, "overrides="+strings.Join(ovParts, ","))
	}
	return strings.Join(parts, "|")
}

// BuildShaderManifest builds a deterministic ShaderManifest from inputs.
// Input slice ordering and map iteration order never affect the output bytes
// or ManifestHash.
func BuildShaderManifest(inputs []ShaderManifestInput) (ShaderManifest, error) {
	manifest := ShaderManifest{
		SchemaVersion: ShaderManifestSchemaVersion,
		Generator:     "gosx assetpipe",
	}
	seenKeys := make(map[string]struct{}, len(inputs))
	for _, in := range inputs {
		source := normalizeSlashPath(in.Source)
		if source == "" {
			return ShaderManifest{}, fmt.Errorf("shader manifest: entry missing source path")
		}
		backend := strings.ToLower(strings.TrimSpace(in.Backend))
		if backend == "" {
			backend = "selena"
		}
		targets := sortedUniqueStrings(in.Targets)
		if len(targets) == 0 && len(in.TargetPayloads) > 0 {
			for t := range in.TargetPayloads {
				targets = append(targets, strings.ToLower(strings.TrimSpace(t)))
			}
			targets = sortedUniqueStrings(targets)
		}
		modules := sortedUniqueStrings(in.Modules)
		outputs := sortedUniqueStrings(in.Outputs)

		var mergedOverrides map[string]float64
		if len(in.Overrides) > 0 {
			mergedOverrides = cloneFloatMap(in.Overrides)
		}
		var prewarmSpec *ShaderPrewarmSpec
		if in.Prewarm != nil {
			cp := *in.Prewarm
			if len(in.Prewarm.Overrides) > 0 {
				cp.Overrides = cloneFloatMap(in.Prewarm.Overrides)
				if mergedOverrides == nil {
					mergedOverrides = cloneFloatMap(in.Prewarm.Overrides)
				}
			}
			cp.SpecularMRT = cp.SpecularMRT || in.SpecularMRT
			prewarmSpec = &cp
		}

		variantSpec := ShaderVariantSpec{
			Source:                source,
			Backend:               backend,
			Material:              strings.TrimSpace(in.Material),
			Kind:                  strings.ToLower(strings.TrimSpace(in.Kind)),
			ABI:                   strings.TrimSpace(in.ABI),
			Targets:               targets,
			Modules:               modules,
			Outputs:               outputs,
			Overrides:             mergedOverrides,
			FirstInstanceLocation: in.FirstInstanceLocation,
			SpecularMRT:           in.SpecularMRT,
			Displace:              in.Displace,
		}
		if prewarmSpec != nil {
			variantSpec.Skinned = prewarmSpec.Skinned
			variantSpec.Instanced = prewarmSpec.Instanced
			variantSpec.DoubleSided = prewarmSpec.DoubleSided
			variantSpec.CastShadow = prewarmSpec.CastShadow
		}
		variantKey := ShaderVariantKey(variantSpec)
		if _, dup := seenKeys[variantKey]; dup {
			return ShaderManifest{}, fmt.Errorf("shader manifest: duplicate variant key %q", variantKey)
		}
		seenKeys[variantKey] = struct{}{}

		targetHashes := computeTargetHashes(in.TargetPayloads)
		entryHash := hashManifestEntry(variantKey, in.SourceSHA256, targetHashes, in.StageConstants)

		entry := ShaderManifestEntry{
			Source:                source,
			Artifact:              normalizeSlashPath(in.Artifact),
			Backend:               backend,
			Material:              variantSpec.Material,
			Kind:                  variantSpec.Kind,
			ABI:                   variantSpec.ABI,
			VariantKey:            variantKey,
			Hash:                  entryHash,
			Targets:               targets,
			Modules:               modules,
			TargetHashes:          targetHashes,
			Overrides:             mergedOverrides,
			StageConstants:        cloneStageConstantsMap(in.StageConstants),
			FirstInstanceLocation: in.FirstInstanceLocation,
			SpecularMRT:           in.SpecularMRT,
			Prewarm:               prewarmSpec,
		}
		manifest.Entries = append(manifest.Entries, entry)
		if prewarmSpec != nil {
			manifest.Prewarm = append(manifest.Prewarm, ShaderPrewarmEntry{
				VariantKey:  variantKey,
				EntryHash:   entryHash,
				Backend:     backend,
				Kind:        variantSpec.Kind,
				Material:    variantSpec.Material,
				Targets:     slices.Clone(targets),
				Priority:    prewarmSpec.Priority,
				Skinned:     prewarmSpec.Skinned,
				Instanced:   prewarmSpec.Instanced,
				DoubleSided: prewarmSpec.DoubleSided,
				CastShadow:  prewarmSpec.CastShadow,
				SpecularMRT: prewarmSpec.SpecularMRT,
				Overrides:   cloneFloatMap(mergedOverrides),
			})
		}
	}

	sort.Slice(manifest.Entries, func(i, j int) bool {
		if manifest.Entries[i].Source != manifest.Entries[j].Source {
			return manifest.Entries[i].Source < manifest.Entries[j].Source
		}
		if manifest.Entries[i].Material != manifest.Entries[j].Material {
			return manifest.Entries[i].Material < manifest.Entries[j].Material
		}
		return manifest.Entries[i].VariantKey < manifest.Entries[j].VariantKey
	})
	sort.Slice(manifest.Prewarm, func(i, j int) bool {
		if manifest.Prewarm[i].Priority != manifest.Prewarm[j].Priority {
			return manifest.Prewarm[i].Priority > manifest.Prewarm[j].Priority
		}
		return manifest.Prewarm[i].VariantKey < manifest.Prewarm[j].VariantKey
	})

	hash, err := computeManifestHash(manifest)
	if err != nil {
		return ShaderManifest{}, err
	}
	manifest.ManifestHash = hash
	return manifest, nil
}

// BuildShaderManifestFromDir walks root for compiled `.sel.json` and
// `.elio.json` artifact files and returns a deterministic ShaderManifest.
func BuildShaderManifestFromDir(root string) (ShaderManifest, error) {
	var artifactFiles []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if path == root {
				return nil
			}
			name := d.Name()
			if strings.HasPrefix(name, ".") || name == "testdata" || name == "vendor" || name == "node_modules" || name == "dist" {
				return filepath.SkipDir
			}
			return nil
		}
		name := strings.ToLower(d.Name())
		if strings.HasSuffix(name, ".sel.json") || strings.HasSuffix(name, ".elio.json") {
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			artifactFiles = append(artifactFiles, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		return ShaderManifest{}, err
	}
	sort.Strings(artifactFiles)

	var inputs []ShaderManifestInput
	for _, rel := range artifactFiles {
		data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			return ShaderManifest{}, err
		}
		if strings.HasSuffix(strings.ToLower(rel), ".sel.json") {
			parsed, err := decodeSelenaArtifactInputs(rel, data)
			if err != nil {
				return ShaderManifest{}, err
			}
			inputs = append(inputs, parsed...)
		} else {
			parsed, err := decodeElioArtifactInput(rel, data)
			if err != nil {
				return ShaderManifest{}, err
			}
			inputs = append(inputs, parsed)
		}
	}
	return BuildShaderManifest(inputs)
}

type rawSelenaArtifact struct {
	Schema string `json:"schema"`
	Source struct {
		Path   string `json:"path"`
		SHA256 string `json:"sha256"`
	} `json:"source"`
	Options struct {
		Targets               []string `json:"targets"`
		Modules               []string `json:"modules"`
		SpecularMRT           bool     `json:"specularMRT"`
		FirstInstanceLocation int      `json:"firstInstanceLocation"`
	} `json:"options"`
	Materials []struct {
		Name   string `json:"name"`
		Layout struct {
			Kind    string `json:"kind"`
			Surface *struct {
				ABI            string                        `json:"abi"`
				Version        int                           `json:"version"`
				Outputs        []string                      `json:"outputs"`
				Displace       bool                          `json:"displace"`
				StageConstants map[string]map[string]float64 `json:"stageConstants"`
				Overrides      []struct {
					Name    string   `json:"name"`
					Default float64  `json:"default"`
					Value   *float64 `json:"value"`
					ID      *uint32  `json:"id"`
				} `json:"overrides"`
			} `json:"surface"`
		} `json:"layout"`
		Shaders []struct {
			Target      string `json:"target"`
			Source      string `json:"source"`
			Vertex      string `json:"vertex"`
			Fragment    string `json:"fragment"`
			SpecularMRT *struct {
				Source   string `json:"source"`
				Fragment string `json:"fragment"`
			} `json:"specularMRT"`
		} `json:"shaders"`
	} `json:"materials"`
}

func decodeSelenaArtifactInputs(rel string, data []byte) ([]ShaderManifestInput, error) {
	var art rawSelenaArtifact
	if err := json.Unmarshal(data, &art); err != nil {
		return nil, fmt.Errorf("shader manifest: decode %s: %w", rel, err)
	}
	if len(art.Materials) == 0 {
		return nil, fmt.Errorf("shader manifest: %s contains no materials", rel)
	}
	srcPath := art.Source.Path
	if strings.TrimSpace(srcPath) == "" {
		srcPath = strings.TrimSuffix(rel, ".json")
	}
	out := make([]ShaderManifestInput, 0, len(art.Materials))
	for _, mat := range art.Materials {
		payloads := make(map[string]string, len(mat.Shaders))
		for _, sh := range mat.Shaders {
			var b strings.Builder
			b.WriteString(sh.Source)
			b.WriteByte(0)
			b.WriteString(sh.Vertex)
			b.WriteByte(0)
			b.WriteString(sh.Fragment)
			if sh.SpecularMRT != nil {
				b.WriteByte(0)
				b.WriteString(sh.SpecularMRT.Source)
				b.WriteByte(0)
				b.WriteString(sh.SpecularMRT.Fragment)
			}
			payloads[sh.Target] = b.String()
		}
		var abi string
		var outputs []string
		var displace bool
		var overrides map[string]float64
		var stageConsts map[string]map[string]float64
		if mat.Layout.Surface != nil {
			abi = mat.Layout.Surface.ABI
			outputs = mat.Layout.Surface.Outputs
			displace = mat.Layout.Surface.Displace
			stageConsts = mat.Layout.Surface.StageConstants
			if len(mat.Layout.Surface.Overrides) > 0 {
				overrides = make(map[string]float64, len(mat.Layout.Surface.Overrides))
				for _, ov := range mat.Layout.Surface.Overrides {
					val := ov.Default
					if ov.Value != nil {
						val = *ov.Value
					}
					key := ov.Name
					if ov.ID != nil {
						key = strconv.FormatUint(uint64(*ov.ID), 10)
					}
					overrides[key] = val
				}
			}
		}
		out = append(out, ShaderManifestInput{
			Source:                srcPath,
			Artifact:              rel,
			Backend:               "selena",
			Material:              mat.Name,
			Kind:                  mat.Layout.Kind,
			ABI:                   abi,
			SourceSHA256:          art.Source.SHA256,
			Targets:               art.Options.Targets,
			Modules:               art.Options.Modules,
			Outputs:               outputs,
			TargetPayloads:        payloads,
			Overrides:             overrides,
			StageConstants:        stageConsts,
			FirstInstanceLocation: art.Options.FirstInstanceLocation,
			SpecularMRT:           art.Options.SpecularMRT,
			Displace:              displace,
			Prewarm: &ShaderPrewarmSpec{
				Priority:    100,
				SpecularMRT: art.Options.SpecularMRT,
				Overrides:   overrides,
			},
		})
	}
	return out, nil
}

type rawElioArtifact struct {
	Version int            `json:"version"`
	Name    string         `json:"name"`
	SHA256  string         `json:"sha256"`
	Kernels map[string]any `json:"kernels"`
	Graphs  map[string]any `json:"graphs"`
}

func decodeElioArtifactInput(rel string, data []byte) (ShaderManifestInput, error) {
	var art rawElioArtifact
	if err := json.Unmarshal(data, &art); err != nil {
		return ShaderManifestInput{}, fmt.Errorf("shader manifest: decode %s: %w", rel, err)
	}
	canonicalKernels, _ := json.Marshal(art.Kernels)
	canonicalGraphs, _ := json.Marshal(art.Graphs)
	targets := []string{"wgsl"}
	if len(art.Graphs) > 0 {
		hasGL := false
		for k := range art.Graphs {
			if strings.HasPrefix(strings.ToLower(k), "webgl2/") {
				hasGL = true
				break
			}
		}
		if hasGL {
			targets = append(targets, "gles")
		}
	}
	name := strings.TrimSpace(art.Name)
	if name == "" {
		name = strings.TrimSuffix(filepath.Base(rel), ".elio.json")
	}
	return ShaderManifestInput{
		Source:       strings.TrimSuffix(rel, ".json"),
		Artifact:     rel,
		Backend:      "elio",
		Material:     name,
		Kind:         "compute",
		SourceSHA256: art.SHA256,
		Targets:      targets,
		TargetPayloads: map[string]string{
			"kernels": string(canonicalKernels),
			"graphs":  string(canonicalGraphs),
		},
		Prewarm: &ShaderPrewarmSpec{
			Priority: 200,
		},
	}, nil
}

// MarshalShaderManifest renders m as indented JSON with a trailing newline.
func MarshalShaderManifest(m ShaderManifest) ([]byte, error) {
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}

// ParseShaderManifest decodes data and verifies its schema version and
// deterministic ManifestHash integrity.
func ParseShaderManifest(data []byte) (ShaderManifest, error) {
	var m ShaderManifest
	if err := json.Unmarshal(data, &m); err != nil {
		return ShaderManifest{}, fmt.Errorf("shader manifest: %w", err)
	}
	if err := m.Verify(); err != nil {
		return ShaderManifest{}, err
	}
	return m, nil
}

// Verify checks schema version and recomputes ManifestHash to verify integrity.
func (m ShaderManifest) Verify() error {
	if m.SchemaVersion != ShaderManifestSchemaVersion {
		return fmt.Errorf("shader manifest: schema version %d, want %d", m.SchemaVersion, ShaderManifestSchemaVersion)
	}
	want, err := computeManifestHash(m)
	if err != nil {
		return err
	}
	if m.ManifestHash != want {
		return fmt.Errorf("shader manifest: hash mismatch %q, want %q", m.ManifestHash, want)
	}
	return nil
}

// Lookup returns the entry with exact variantKey.
func (m ShaderManifest) Lookup(variantKey string) (ShaderManifestEntry, bool) {
	for _, e := range m.Entries {
		if e.VariantKey == variantKey {
			return e, true
		}
	}
	return ShaderManifestEntry{}, false
}

// LookupByMaterial returns every entry matching material name.
func (m ShaderManifest) LookupByMaterial(material string) []ShaderManifestEntry {
	var out []ShaderManifestEntry
	for _, e := range m.Entries {
		if e.Material == material {
			out = append(out, e)
		}
	}
	return out
}

func computeTargetHashes(payloads map[string]string) map[string]string {
	if len(payloads) == 0 {
		return nil
	}
	keys := make([]string, 0, len(payloads))
	for k := range payloads {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make(map[string]string, len(keys))
	for _, k := range keys {
		sum := sha256.Sum256([]byte(payloads[k]))
		out[strings.ToLower(strings.TrimSpace(k))] = hex.EncodeToString(sum[:])
	}
	return out
}

func hashManifestEntry(variantKey, sourceSHA string, targetHashes map[string]string, stageConsts map[string]map[string]float64) string {
	h := sha256.New()
	h.Write([]byte("variantKey:" + variantKey + "\n"))
	h.Write([]byte("sourceSHA:" + strings.TrimSpace(sourceSHA) + "\n"))
	if len(targetHashes) > 0 {
		tKeys := make([]string, 0, len(targetHashes))
		for k := range targetHashes {
			tKeys = append(tKeys, k)
		}
		sort.Strings(tKeys)
		for _, k := range tKeys {
			h.Write([]byte("target:" + k + "=" + targetHashes[k] + "\n"))
		}
	}
	if len(stageConsts) > 0 {
		stages := make([]string, 0, len(stageConsts))
		for s := range stageConsts {
			stages = append(stages, s)
		}
		sort.Strings(stages)
		for _, s := range stages {
			consts := stageConsts[s]
			cKeys := make([]string, 0, len(consts))
			for ck := range consts {
				cKeys = append(cKeys, ck)
			}
			sort.Strings(cKeys)
			for _, ck := range cKeys {
				h.Write([]byte("const:" + s + "." + ck + "=" + strconv.FormatFloat(consts[ck], 'g', -1, 64) + "\n"))
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

// computeManifestHash hashes a canonical JSON serialization of the whole
// manifest (encoding/json sorts map keys) with ManifestHash cleared, so
// every serialized entry and prewarm field is covered by the digest.
func computeManifestHash(m ShaderManifest) (string, error) {
	canonical := m
	canonical.ManifestHash = ""
	data, err := json.Marshal(canonical)
	if err != nil {
		return "", fmt.Errorf("shader manifest: canonicalize for hash: %w", err)
	}
	h := sha256.New()
	h.Write([]byte("gosx shader manifest v2\n"))
	h.Write(data)
	return hex.EncodeToString(h.Sum(nil)), nil
}

func sortedUniqueStrings(items []string) []string {
	if len(items) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" {
			continue
		}
		if _, ok := seen[trimmed]; ok {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	sort.Strings(out)
	return out
}

func normalizeSlashPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	return filepath.ToSlash(filepath.Clean(p))
}

func cloneFloatMap(m map[string]float64) map[string]float64 {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string]float64, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func cloneStageConstantsMap(m map[string]map[string]float64) map[string]map[string]float64 {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string]map[string]float64, len(m))
	for k, v := range m {
		out[k] = cloneFloatMap(v)
	}
	return out
}

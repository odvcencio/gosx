package island

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/scenechunks"
	"m31labs.dev/gosx/internal/sceneprobe"
)

// A page lists the addresses of the Scene3D chunks its scene uses when it is
// served. A command, island, Go program or hub can switch another setting on
// later; the browser then finds that chunk in one index file, whose address
// the scene script carries.
const (
	sceneChunkIndexAttr          = "data-gosx-scene3d-chunks-url"
	sceneChunkIndexIntegrityAttr = "data-gosx-scene3d-chunks-integrity"
	sceneChunkIndexPrefix        = "scene3d-chunks."
)

var sceneChunkIndexes sync.Map // file name -> []byte

// SceneChunkIndexFile returns the index with this file name, when this process
// has put its address on a page.
func SceneChunkIndexFile(name string) ([]byte, bool) {
	data, ok := sceneChunkIndexes.Load(name)
	if !ok {
		return nil, false
	}
	return data.([]byte), true
}

// BuildSceneChunkIndex returns the index of a build. Its entries are relative
// to the index, so every base path gives the same name and bytes: any server
// instance and the static export can produce the file a page names.
func BuildSceneChunkIndex(manifest *buildmanifest.Manifest) (name string, data []byte, files []string, err error) {
	r := NewRenderer("chunk-index")
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		return "", nil, nil, err
	}
	url, _ := r.sceneChunkIndex()
	data, _ = SceneChunkIndexFile(path.Base(url))
	var entries map[string][2]string
	if err := json.Unmarshal(data, &entries); err != nil {
		return "", nil, nil, err
	}
	for _, entry := range entries {
		file := entry[0]
		if !strings.HasPrefix(file, "/") {
			file = path.Join(path.Dir(url), file)
		}
		files = append(files, file)
	}
	slices.Sort(files)
	return path.Base(url), data, files, nil
}

// sceneChunkNames lists every Scene3D chunk of the registry. The index names
// all of them, so there is no second list to keep in step.
var sceneChunkNames = sync.OnceValue(func() (names []scenechunks.Spec) {
	for _, spec := range scenechunks.All() {
		if strings.HasPrefix(spec.FeatureName, "scene3d-") {
			names = append(names, spec)
		}
	}
	return names
})

type sceneChunkIndexEntry struct{ url, integrity string }

// The index changes only with the build, so it is made once for each set of
// chunk addresses and then reused.
var (
	sceneChunkIndexMu     sync.RWMutex
	sceneChunkIndexCache  = map[string]sceneChunkIndexEntry{}
	sceneChunkIndexBuilds atomic.Int64
)

func (r *Renderer) sceneChunkPath(spec *scenechunks.Spec) string {
	if spec.Key == "hierarchy" {
		return r.bootstrapFeatureScene3dHierarchyPath
	}
	if file := r.featureChunkPaths[spec.FeatureName]; file != "" {
		return file
	}
	return spec.DefaultPath
}

func (r *Renderer) sceneChunkIndex() (url, integrity string) {
	scene := r.bootstrapFeatureScene3dPath
	if scene == "" {
		scene = "/gosx/bootstrap-feature-scene3d.js"
	}
	specs := sceneChunkNames()
	var stack [16 << 10]byte
	key := append(stack[:0], scene...)
	for i := range specs {
		key = append(append(key, 0), r.sceneChunkPath(&specs[i])...)
	}
	sceneChunkIndexMu.RLock()
	entry, ok := sceneChunkIndexCache[string(key)]
	sceneChunkIndexMu.RUnlock()
	if ok {
		return entry.url, entry.integrity
	}
	sceneChunkIndexBuilds.Add(1)
	dir := scene[:strings.LastIndexByte(scene, '/')+1]
	entries := map[string][2]string{}
	for i := range specs {
		file := r.sceneChunkPath(&specs[i])
		if file == "" {
			continue
		}
		sri := r.compatRuntimeIntegrity(file)
		if sri == "" {
			sri = sriIntegrity(r.compatRuntimeHash(file))
		}
		if rest, ok := strings.CutPrefix(file, dir); ok && !strings.HasPrefix(rest, "/") {
			file = rest
		}
		entries[specs[i].Key] = [2]string{file, sri}
	}
	data, _ := json.Marshal(entries)
	name := sceneChunkIndexPrefix + Checksum(data) + ".json"
	sceneChunkIndexes.Store(name, data)
	entry = sceneChunkIndexEntry{dir + name, sriFor(data)}
	sceneChunkIndexMu.Lock()
	sceneChunkIndexCache[string(key)] = entry
	sceneChunkIndexMu.Unlock()
	return entry.url, entry.integrity
}

// scene3DMentions reports whether any scene's props hold what a chunk draws,
// empty or not. It decides only what a page lists up front: a chunk it leaves
// out is still found through the index.
func (r *Renderer) scene3DMentions(mentions func(*sceneprobe.Probe) bool) bool {
	return r.scene3DNeedsChunk(func(p *sceneprobe.Probe) bool {
		return mentions(p) || p.Scene != nil && mentions(p.Scene)
	})
}

// sceneMentions reports whether a scene's serialized props hold the key. It
// serves the one setting a scene lists even when off, which the probe cannot
// tell from a scene that never names it.
func (r *Renderer) sceneMentions(key string) bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") && bytes.Contains(entry.Props, []byte(key)) {
			return true
		}
	}
	return false
}

func (r *Renderer) scene3DNeedsWebGPUPostChunk() bool {
	return r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWebGPUPost) || r.scene3DNeedsWBOITChunk()
}

func sriFor(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
}

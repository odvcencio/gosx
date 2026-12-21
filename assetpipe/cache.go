package assetpipe

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"m31labs.dev/gosx/assetpipe/manifest"
)

const buildCacheVersion = 1

// BlobStore reads and writes content-addressed build artifact blobs.
type BlobStore interface {
	Get(key string) ([]byte, bool, error)
	Put(key string, data []byte) error
}

type buildCache struct {
	dir    string
	blobs  BlobStore
	shared bool
}

var activeCacheFiles = struct {
	sync.Mutex
	paths map[string]int
}{paths: make(map[string]int)}

func markCacheFileActive(name string) func() {
	name = filepath.Clean(name)
	activeCacheFiles.Lock()
	activeCacheFiles.paths[name]++
	activeCacheFiles.Unlock()
	return func() {
		activeCacheFiles.Lock()
		if activeCacheFiles.paths[name] <= 1 {
			delete(activeCacheFiles.paths, name)
		} else {
			activeCacheFiles.paths[name]--
		}
		activeCacheFiles.Unlock()
	}
}

func cacheFileIsActive(name string) bool {
	activeCacheFiles.Lock()
	defer activeCacheFiles.Unlock()
	return activeCacheFiles.paths[filepath.Clean(name)] > 0
}

func removeCacheFileIfInactive(name string) (bool, error) {
	name = filepath.Clean(name)
	activeCacheFiles.Lock()
	defer activeCacheFiles.Unlock()
	if activeCacheFiles.paths[name] > 0 {
		return false, nil
	}
	err := os.Remove(name)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

type cachedBlobRef struct {
	URI    string `json:"uri"`
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
}

type cachedActionEntry struct {
	Version    int               `json:"version"`
	Key        string            `json:"key"`
	Action     string            `json:"action"`
	Outputs    []Variant         `json:"outputs,omitempty"`
	Metrics    map[string]string `json:"metrics,omitempty"`
	Warnings   []string          `json:"warnings,omitempty"`
	Blobs      []cachedBlobRef   `json:"blobs,omitempty"`
	SkipReason string            `json:"skipReason,omitempty"`
}

type cachedModelEntry struct {
	Version  int             `json:"version"`
	Key      string          `json:"key"`
	Model    manifest.Model  `json:"model"`
	Warnings []string        `json:"warnings,omitempty"`
	Blobs    []cachedBlobRef `json:"blobs,omitempty"`
}

func openBuildCache(cacheDir string, disabled bool) *buildCache {
	return openBuildCacheWithBlobStore(cacheDir, disabled, nil)
}

func openBuildCacheWithBlobStore(cacheDir string, disabled bool, blobs BlobStore) *buildCache {
	if disabled {
		return nil
	}
	dir := strings.TrimSpace(cacheDir)
	if dir == "" {
		dir = defaultBuildCacheDir()
	}
	if dir == "" {
		return nil
	}
	shared := blobs != nil
	if blobs == nil {
		blobs = filesystemBlobStore{dir: dir}
	}
	return &buildCache{dir: dir, blobs: blobs, shared: shared}
}

func defaultBuildCacheDir() string {
	if base, err := os.UserCacheDir(); err == nil && strings.TrimSpace(base) != "" {
		return filepath.Join(base, "gosx", "assetpipe-cache")
	}
	return filepath.Join(os.TempDir(), "gosx-assetpipe-cache")
}

func sha256Hex(parts ...[]byte) string {
	h := sha256.New()
	var lenBuf [8]byte
	for _, p := range parts {
		for i := range lenBuf {
			lenBuf[i] = byte(uint64(len(p)) >> (8 * i))
		}
		h.Write(lenBuf[:])
		h.Write(p)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func hashJSONKey(tag string, payload any, extra ...[]byte) (string, error) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	parts := make([][]byte, 0, 2+len(extra))
	parts = append(parts, []byte(fmt.Sprintf("v%d:%s", buildCacheVersion, tag)), encoded)
	parts = append(parts, extra...)
	return sha256Hex(parts...), nil
}

func (c *buildCache) entryPath(kind, key string) string {
	return filepath.Join(c.dir, kind, key+".json")
}

func (c *buildCache) sharedEntryKey(kind, key string) string {
	return "entry:" + kind + ":" + key
}

func (c *buildCache) loadEntry(kind, key string) ([]byte, bool) {
	raw, err := os.ReadFile(c.entryPath(kind, key))
	if err == nil {
		touchCacheFile(c.entryPath(kind, key))
		return raw, true
	}
	if !c.shared {
		return nil, false
	}
	raw, ok, err := c.blobs.Get(c.sharedEntryKey(kind, key))
	if err != nil || !ok {
		return nil, false
	}
	_ = writeFileAtomic(c.entryPath(kind, key), raw)
	touchCacheFile(c.entryPath(kind, key))
	return raw, true
}

func touchCacheFile(name string) {
	now := time.Now()
	_ = os.Chtimes(name, now, now)
}

func (c *buildCache) storeEntry(kind, key string, data []byte) error {
	if err := writeFileAtomic(c.entryPath(kind, key), data); err != nil {
		return err
	}
	if c.shared {
		return c.blobs.Put(c.sharedEntryKey(kind, key), data)
	}
	return nil
}

type filesystemBlobStore struct {
	dir string
}

func (s filesystemBlobStore) blobPath(hash string) string {
	if len(hash) < 4 {
		return filepath.Join(s.dir, "blobs", hash)
	}
	return filepath.Join(s.dir, "blobs", hash[:2], hash)
}

func (s filesystemBlobStore) Get(key string) ([]byte, bool, error) {
	data, err := os.ReadFile(s.blobPath(key))
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return data, true, nil
}

func (s filesystemBlobStore) Put(key string, data []byte) error {
	dst := s.blobPath(key)
	if info, err := os.Stat(dst); err == nil && info.Size() == int64(len(data)) {
		expected := sha256.Sum256(data)
		if existing, err := os.ReadFile(dst); err == nil && expected == sha256.Sum256(existing) && hex.EncodeToString(expected[:]) == key {
			return nil
		}
	}
	return writeFileAtomic(dst, data)
}

func (c *buildCache) storeBlob(data []byte) (string, error) {
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	if err := c.blobs.Put(hash, data); err != nil {
		return "", err
	}
	return hash, nil
}

func (c *buildCache) materializeBlobs(outDir string, blobs []cachedBlobRef) error {
	for _, b := range blobs {
		clean := path.Clean(filepath.ToSlash(b.URI))
		if strings.HasPrefix(clean, "../") || clean == ".." || path.IsAbs(clean) {
			return fmt.Errorf("cached URI %q leaves output directory", b.URI)
		}
		target, err := rootedOutputPath(outDir, clean)
		if err != nil {
			return err
		}
		if info, err := os.Stat(target); err == nil && info.Size() == b.Bytes {
			if existing, err := os.ReadFile(target); err == nil {
				sum := sha256.Sum256(existing)
				if hex.EncodeToString(sum[:]) == b.SHA256 {
					continue
				}
			}
		}
		data, ok, err := c.blobs.Get(b.SHA256)
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("assetpipe cache: blob %s not found", b.SHA256)
		}
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != b.SHA256 {
			return errors.New("assetpipe cache: blob checksum mismatch")
		}
		if err := writeFileAtomic(target, data); err != nil {
			return err
		}
	}
	return nil
}

func (c *buildCache) loadAction(key, outDir string) (actionOutcome, []string, bool) {
	if c == nil || key == "" {
		return actionOutcome{}, nil, false
	}
	raw, ok := c.loadEntry("actions", key)
	if !ok {
		return actionOutcome{}, nil, false
	}
	var entry cachedActionEntry
	if err := json.Unmarshal(raw, &entry); err != nil || entry.Version != buildCacheVersion || entry.Key != key {
		return actionOutcome{}, nil, false
	}
	if err := c.materializeBlobs(outDir, entry.Blobs); err != nil {
		return actionOutcome{}, nil, false
	}
	metrics := make(map[string]string, len(entry.Metrics)+1)
	for k, v := range entry.Metrics {
		metrics[k] = v
	}
	metrics["cache"] = "hit"
	outputs := append([]Variant(nil), entry.Outputs...)
	return actionOutcome{outputs: outputs, metrics: metrics, skipReason: entry.SkipReason}, entry.Warnings, true
}

func (c *buildCache) storeAction(key, action string, outcome actionOutcome, files map[string][]byte, warnings []string) error {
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
	metricsCopy := make(map[string]string, len(outcome.metrics))
	for k, v := range outcome.metrics {
		if k == "cache" {
			continue
		}
		metricsCopy[k] = v
	}
	entry := cachedActionEntry{
		Version:    buildCacheVersion,
		Key:        key,
		Action:     action,
		Outputs:    outcome.outputs,
		Metrics:    metricsCopy,
		Warnings:   warnings,
		Blobs:      blobs,
		SkipReason: outcome.skipReason,
	}
	raw, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	return c.storeEntry("actions", key, raw)
}

func (c *buildCache) loadModel(key, outDir string) (manifest.Model, []string, bool) {
	if c == nil || key == "" {
		return manifest.Model{}, nil, false
	}
	raw, ok := c.loadEntry("models", key)
	if !ok {
		return manifest.Model{}, nil, false
	}
	var entry cachedModelEntry
	if err := json.Unmarshal(raw, &entry); err != nil || entry.Version != buildCacheVersion || entry.Key != key {
		return manifest.Model{}, nil, false
	}
	if err := c.materializeBlobs(outDir, entry.Blobs); err != nil {
		return manifest.Model{}, nil, false
	}
	return entry.Model, append([]string(nil), entry.Warnings...), true
}

func (c *buildCache) storeModel(key string, model manifest.Model, warnings []string, files map[string][]byte) error {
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
	entry := cachedModelEntry{
		Version:  buildCacheVersion,
		Key:      key,
		Model:    model,
		Warnings: warnings,
		Blobs:    blobs,
	}
	raw, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	return c.storeEntry("models", key, raw)
}

// Prune removes least-recently-used cache files until the local cache is at or
// below maxBytes. Entry and blob modification times determine eviction order;
// blobs still referenced by retained entries are never removed. Temporary and
// active files are left alone. The returned size is the number of bytes freed.
func (c *buildCache) Prune(maxBytes int64) (int64, error) {
	if c == nil {
		return 0, nil
	}
	if maxBytes < 0 {
		return 0, fmt.Errorf("assetpipe cache: negative prune limit %d", maxBytes)
	}
	type pruneFile struct {
		name   string
		size   int64
		mtime  time.Time
		kind   string
		key    string
		refs   []string
		active bool
	}
	var files []pruneFile
	refsByBlob := make(map[string]int)
	var total int64
	err := filepath.WalkDir(c.dir, func(name string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			if name != c.dir && strings.HasPrefix(entry.Name(), ".tmp-") {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(entry.Name(), ".tmp-") {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		item := pruneFile{name: name, size: info.Size(), mtime: info.ModTime(), active: cacheFileIsActive(name)}
		rel, err := filepath.Rel(c.dir, name)
		if err != nil {
			return err
		}
		parts := strings.Split(filepath.ToSlash(rel), "/")
		if len(parts) == 2 && (parts[0] == "actions" || parts[0] == "models") && strings.HasSuffix(parts[1], ".json") {
			item.kind = "entry"
			if data, readErr := os.ReadFile(name); readErr == nil {
				var cached struct {
					Blobs []cachedBlobRef `json:"blobs"`
				}
				if json.Unmarshal(data, &cached) == nil {
					seen := make(map[string]struct{}, len(cached.Blobs))
					for _, blob := range cached.Blobs {
						if blob.SHA256 == "" {
							continue
						}
						if _, ok := seen[blob.SHA256]; ok {
							continue
						}
						seen[blob.SHA256] = struct{}{}
						item.refs = append(item.refs, blob.SHA256)
						refsByBlob[blob.SHA256]++
					}
				}
			}
		} else if len(parts) >= 2 && parts[0] == "blobs" {
			item.kind = "blob"
			item.key = filepath.Base(name)
		}
		files = append(files, item)
		total += item.size
		return nil
	})
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	sort.Slice(files, func(i, j int) bool {
		if files[i].mtime.Equal(files[j].mtime) {
			return files[i].name < files[j].name
		}
		return files[i].mtime.Before(files[j].mtime)
	})
	var freed int64
	for total > maxBytes {
		progress := false
		for _, item := range files {
			if total <= maxBytes {
				break
			}
			if item.active || item.kind == "blob" && refsByBlob[item.key] > 0 {
				continue
			}
			removed, err := removeCacheFileIfInactive(item.name)
			if err != nil {
				return freed, err
			}
			if !removed {
				continue
			}
			freed += item.size
			total -= item.size
			progress = true
			if item.kind == "entry" {
				for _, hash := range item.refs {
					if refsByBlob[hash] > 0 {
						refsByBlob[hash]--
					}
				}
			}
		}
		if !progress {
			break
		}
	}
	return freed, nil
}

func writeFileAtomic(target string, data []byte) error {
	deactivate := markCacheFileActive(target)
	defer deactivate()
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}

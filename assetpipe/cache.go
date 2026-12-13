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

	"m31labs.dev/gosx/assetpipe/manifest"
)

const buildCacheVersion = 1

type buildCache struct {
	dir string
}

type cachedBlobRef struct {
	URI    string `json:"uri"`
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
}

type cachedActionEntry struct {
	Version  int               `json:"version"`
	Key      string            `json:"key"`
	Action   string            `json:"action"`
	Outputs  []Variant         `json:"outputs,omitempty"`
	Metrics  map[string]string `json:"metrics,omitempty"`
	Warnings []string          `json:"warnings,omitempty"`
	Blobs    []cachedBlobRef   `json:"blobs,omitempty"`
}

type cachedModelEntry struct {
	Version  int             `json:"version"`
	Key      string          `json:"key"`
	Model    manifest.Model  `json:"model"`
	Warnings []string        `json:"warnings,omitempty"`
	Blobs    []cachedBlobRef `json:"blobs,omitempty"`
}

func openBuildCache(cacheDir string, disabled bool) *buildCache {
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
	return &buildCache{dir: dir}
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

func (c *buildCache) blobPath(hash string) string {
	if len(hash) < 4 {
		return filepath.Join(c.dir, "blobs", hash)
	}
	return filepath.Join(c.dir, "blobs", hash[:2], hash)
}

func (c *buildCache) storeBlob(data []byte) (string, error) {
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	dst := c.blobPath(hash)
	if info, err := os.Stat(dst); err == nil && info.Size() == int64(len(data)) {
		return hash, nil
	}
	if err := writeFileAtomic(dst, data); err != nil {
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
		data, err := os.ReadFile(c.blobPath(b.SHA256))
		if err != nil {
			return err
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
	raw, err := os.ReadFile(c.entryPath("actions", key))
	if err != nil {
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
	return actionOutcome{outputs: outputs, metrics: metrics}, entry.Warnings, true
}

func (c *buildCache) storeAction(key, action string, outcome actionOutcome, files map[string][]byte, warnings []string) error {
	if c == nil || key == "" || outcome.skipReason != "" {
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
		Version:  buildCacheVersion,
		Key:      key,
		Action:   action,
		Outputs:  outcome.outputs,
		Metrics:  metricsCopy,
		Warnings: warnings,
		Blobs:    blobs,
	}
	raw, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	return writeFileAtomic(c.entryPath("actions", key), raw)
}

func (c *buildCache) loadModel(key, outDir string) (manifest.Model, []string, bool) {
	if c == nil || key == "" {
		return manifest.Model{}, nil, false
	}
	raw, err := os.ReadFile(c.entryPath("models", key))
	if err != nil {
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
	return writeFileAtomic(c.entryPath("models", key), raw)
}

func writeFileAtomic(target string, data []byte) error {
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

package runtimebundle

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

// Only the last published build is indexed. Its files already live in an
// immutable runtime tree. Missing files or a torn pointer cost a rebuild.
type previousBuild struct {
	root   string
	inputs map[string]string
	files  map[string]string
}

type builtCacheItem struct {
	code     []byte
	m        string
	sidecars []sidecar
}

func entryInputDigest(version string, entry output, group int, maps bool, sources map[string]string) string {
	h := sha256.New()
	fmt.Fprintf(h, "entry-v1\x00%s\x00%s/%s/%s\x00%s\x00%d\x00%t\x00%t\x00",
		version, runtime.Version(), runtime.GOOS, runtime.GOARCH, entry.name, group, maps, entry.standalone)
	for _, name := range entry.requires {
		fmt.Fprintf(h, "requires:%q\x00", name)
	}
	for _, source := range entry.sources {
		path := filepath.ToSlash(filepath.Clean(filepath.Join("client/js", source.rel)))
		fmt.Fprintf(h, "source:%q\x00%s\x00", source.rel, sources[path])
	}
	return hex.EncodeToString(h.Sum(nil))
}

func previousRuntimeBuild(parent string) previousBuild {
	pointer, err := os.ReadFile(filepath.Join(parent, "latest"))
	if err != nil || len(pointer) != 128 {
		return previousBuild{}
	}
	key := string(pointer[:64])
	if _, err := hex.DecodeString(key); err != nil {
		return previousBuild{}
	}
	root := filepath.Join(parent, key)
	data, err := os.ReadFile(filepath.Join(root, "complete.json"))
	if err != nil || digest(data) != string(pointer[64:]) {
		return previousBuild{}
	}
	var receipt cacheReceipt
	if json.Unmarshal(data, &receipt) != nil || receipt.Key != key {
		return previousBuild{}
	}
	prev := previousBuild{root: root, inputs: receipt.Inputs, files: make(map[string]string, len(receipt.Files))}
	for _, f := range receipt.Files {
		prev.files[f.Path] = f.SHA256
	}
	return prev
}

// Entries are independent. Corruption in one never causes any of its
// representations to be reused or prevents reuse of unrelated entries.
func (p previousBuild) lookup(name, input, dst string) (builtCacheItem, bool) {
	if input == "" || p.inputs[name] != input {
		return builtCacheItem{}, false
	}
	var item builtCacheItem
	for _, suffix := range []string{"", ".map", ".gz", ".br"} {
		rel := filepath.ToSlash(filepath.Join("client/js", name+suffix))
		want, ok := p.files[rel]
		if !ok && suffix != "" {
			continue
		}
		if !ok || !filepath.IsLocal(rel) {
			return builtCacheItem{}, false
		}
		b, err := os.ReadFile(filepath.Join(p.root, rel))
		if err != nil || digest(b) != want {
			return builtCacheItem{}, false
		}
		switch suffix {
		case "":
			item.code = b
		case ".map":
			item.m = string(b)
		default:
			item.sidecars = append(item.sidecars, sidecar{path: dst + suffix, bytes: b})
		}
	}
	return item, true
}

// The pointer is an optimization. A cache that cannot publish it still
// has a complete runtime, and concurrent publishers can win in any order.
func rememberRuntimeBuild(parent, key string, receipt []byte) {
	f, err := os.CreateTemp(parent, ".latest-*")
	if err != nil {
		return
	}
	defer os.Remove(f.Name())
	_, err = f.WriteString(key + digest(receipt))
	if closeErr := f.Close(); err == nil && closeErr == nil {
		_ = os.Rename(f.Name(), filepath.Join(parent, "latest"))
	}
}

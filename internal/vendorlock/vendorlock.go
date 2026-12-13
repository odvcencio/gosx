// Package vendorlock pins third-party browser files that GoSX ships but does
// not keep in git. vendor.lock.json names each npm tarball by URL and SHA-256
// and each shipped file by its path in the tarball and SHA-256. Resolve
// downloads a tarball once into a cache directory, checks every digest, and
// returns the verified files. A later run reads the cache and downloads
// nothing. Offline mode never touches the network.
package vendorlock

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

//go:embed vendor.lock.json
var embeddedLock []byte

// MaxArchiveBytes bounds one downloaded tarball and one extracted file.
const MaxArchiveBytes = 64 << 20

// Lock is the parsed vendor.lock.json.
type Lock struct {
	Schema   int       `json:"schema"`
	Packages []Package `json:"packages"`
}

// Package is one pinned npm tarball and the files taken from it.
type Package struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	License string `json:"license"`
	Source  string `json:"source"`
	// URL is the tarball URL; SHA256 is the digest of the tarball bytes.
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	// Role names the build.runtime.exclude role that drops the package.
	Role string `json:"role,omitempty"`
	// Import is the Go import path whose presence in a project selects the package.
	Import string `json:"import,omitempty"`
	Files  []File `json:"files"`
}

// File is one shipped file: its path inside the tarball, the name it is
// staged under, its SHA-256 and its size.
type File struct {
	From   string `json:"from"`
	Name   string `json:"name"`
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
}

// Dir is the directory name a package is staged and cached under.
func (p Package) Dir() string { return p.Name + "-" + p.Version }

// Embedded returns the lock committed with this GoSX release.
func Embedded() (Lock, error) { return Parse(embeddedLock) }

// Parse decodes and validates a lock.
func Parse(data []byte) (Lock, error) {
	var lock Lock
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&lock); err != nil {
		return Lock{}, fmt.Errorf("decode vendor.lock.json: %w", err)
	}
	if lock.Schema != 1 {
		return Lock{}, fmt.Errorf("vendor.lock.json schema %d is not supported", lock.Schema)
	}
	for _, p := range lock.Packages {
		if err := p.validate(); err != nil {
			return Lock{}, err
		}
	}
	return lock, nil
}

func (p Package) validate() error {
	if !safeName(p.Name) || !safeName(p.Version) || p.URL == "" || !isDigest(p.SHA256) || len(p.Files) == 0 {
		return fmt.Errorf("vendor.lock.json: package %q is incomplete", p.Name)
	}
	for _, f := range p.Files {
		if !safeName(f.Name) || f.From == "" || !isDigest(f.SHA256) || f.Bytes <= 0 {
			return fmt.Errorf("vendor.lock.json: package %s: file %q is incomplete", p.Name, f.Name)
		}
	}
	return nil
}

func safeName(s string) bool {
	return s != "" && s != "." && s != ".." && !strings.ContainsAny(s, `/\`) && !strings.Contains(s, "..")
}

func isDigest(s string) bool {
	b, err := hex.DecodeString(s)
	return err == nil && len(b) == sha256.Size
}

// Package returns the named package.
func (l Lock) Package(name string) (Package, bool) {
	for _, p := range l.Packages {
		if p.Name == name {
			return p, true
		}
	}
	return Package{}, false
}

// ByImport returns the package that a project selects by importing importPath.
func (l Lock) ByImport(importPath string) (Package, bool) {
	for _, p := range l.Packages {
		if p.Import != "" && p.Import == importPath {
			return p, true
		}
	}
	return Package{}, false
}

// Fetcher downloads one URL.
type Fetcher interface {
	Fetch(ctx context.Context, url string) ([]byte, error)
}

// HTTPFetcher downloads over HTTP(S) with a size limit.
type HTTPFetcher struct{ Client *http.Client }

// NewHTTPFetcher returns a fetcher with a 2 minute request timeout.
func NewHTTPFetcher() HTTPFetcher {
	return HTTPFetcher{Client: &http.Client{Timeout: 2 * time.Minute}}
}

// Fetch implements Fetcher.
func (f HTTPFetcher) Fetch(ctx context.Context, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("build request for %s: %w", url, err)
	}
	client := f.Client
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch %s: %w", url, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("fetch %s: unexpected status %s", url, resp.Status)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, MaxArchiveBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", url, err)
	}
	if len(data) > MaxArchiveBytes {
		return nil, fmt.Errorf("fetch %s: exceeds %d byte limit", url, MaxArchiveBytes)
	}
	return data, nil
}

// ErrOffline is wrapped by the error an offline fetcher returns.
var ErrOffline = errors.New("network access is disabled by --offline")

// OfflineFetcher refuses every download.
type OfflineFetcher struct{}

// Fetch implements Fetcher.
func (OfflineFetcher) Fetch(_ context.Context, url string) ([]byte, error) {
	return nil, fmt.Errorf("%w; %s is not in the cache", ErrOffline, url)
}

// Resolved is a verified, cached package.
type Resolved struct {
	Package Package
	// Dir holds each file under its staged name.
	Dir string
}

// Path returns the cached path of a staged file name.
func (r Resolved) Path(name string) string { return filepath.Join(r.Dir, name) }

// CacheDir is where Resolve keeps a package under cacheRoot.
func CacheDir(cacheRoot string, p Package) string {
	return filepath.Join(cacheRoot, "vendor", p.Dir())
}

// Resolve returns the verified files of p. A cache hit re-checks every file
// against the lock and never touches the network. A miss, or a file that no
// longer matches, downloads the tarball through fetcher, checks the tarball
// digest and every file digest, and replaces the cache entry. With
// OfflineFetcher a miss is an error.
func Resolve(ctx context.Context, cacheRoot string, p Package, fetcher Fetcher) (Resolved, error) {
	if err := p.validate(); err != nil {
		return Resolved{}, err
	}
	dir := CacheDir(cacheRoot, p)
	if cacheValid(dir, p) {
		return Resolved{Package: p, Dir: dir}, nil
	}
	archive, err := fetcher.Fetch(ctx, p.URL)
	if err != nil {
		return Resolved{}, fmt.Errorf("vendored %s %s: %w", p.Name, p.Version, err)
	}
	if got := sum(archive); got != p.SHA256 {
		return Resolved{}, fmt.Errorf("vendored %s %s: archive %s failed integrity verification: sha256 %s does not match vendor.lock.json %s", p.Name, p.Version, p.URL, got, p.SHA256)
	}
	files, err := extract(archive, p)
	if err != nil {
		return Resolved{}, fmt.Errorf("vendored %s %s: %w", p.Name, p.Version, err)
	}
	// Serialize publication per cache entry: a concurrent Resolve may
	// have published the same winner while this one was fetching. The
	// fetch stays outside the lock so downloads still overlap.
	parent := filepath.Dir(dir)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return Resolved{}, fmt.Errorf("vendored %s %s: cache: %w", p.Name, p.Version, err)
	}
	unlock, err := acquirePublishLock(ctx, filepath.Join(parent, p.Dir()+".publish-lock"))
	if err != nil {
		return Resolved{}, fmt.Errorf("vendored %s %s: cache: %w", p.Name, p.Version, err)
	}
	defer unlock()
	if cacheValid(dir, p) {
		return Resolved{Package: p, Dir: dir}, nil
	}
	if err := writeDir(dir, files); err != nil {
		return Resolved{}, fmt.Errorf("vendored %s %s: cache: %w", p.Name, p.Version, err)
	}
	return Resolved{Package: p, Dir: dir}, nil
}

// acquirePublishLock takes an exclusive mkdir lock at lockDir, waiting
// until ctx is done. Publication under the lock is short (writing the
// already-fetched files), so a lock left by an interrupted process is
// stolen once it is clearly stale.
func acquirePublishLock(ctx context.Context, lockDir string) (func(), error) {
	for {
		err := os.Mkdir(lockDir, 0o755)
		if err == nil {
			return func() { _ = os.RemoveAll(lockDir) }, nil
		}
		if !os.IsExist(err) {
			return nil, err
		}
		if info, statErr := os.Stat(lockDir); statErr == nil && time.Since(info.ModTime()) > time.Minute {
			_ = os.RemoveAll(lockDir)
			continue
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(2 * time.Millisecond):
		}
	}
}

func cacheValid(dir string, p Package) bool {
	for _, f := range p.Files {
		// Check type and size before reading anything, then hash through
		// a reader bounded to the locked size plus one byte. A corrupted
		// oversized cache file must be a cheap miss, never a huge read.
		path := filepath.Join(dir, f.Name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() != f.Bytes {
			return false
		}
		fh, err := os.Open(path)
		if err != nil {
			return false
		}
		h := sha256.New()
		n, err := io.Copy(h, io.LimitReader(fh, f.Bytes+1))
		_ = fh.Close()
		if err != nil || n != f.Bytes || hex.EncodeToString(h.Sum(nil)) != f.SHA256 {
			return false
		}
	}
	return true
}

func sum(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

func extract(archive []byte, p Package) (map[string][]byte, error) {
	zr, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return nil, fmt.Errorf("open archive: %w", err)
	}
	defer zr.Close()
	want := make(map[string]File, len(p.Files))
	for _, f := range p.Files {
		want[path.Clean(f.From)] = f
	}
	out := make(map[string][]byte, len(p.Files))
	tr := tar.NewReader(zr)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read archive: %w", err)
		}
		f, ok := want[path.Clean(hdr.Name)]
		if !ok || hdr.Typeflag != tar.TypeReg {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(tr, MaxArchiveBytes+1))
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", f.From, err)
		}
		if int64(len(data)) != f.Bytes {
			return nil, fmt.Errorf("%s size mismatch: got %d bytes, vendor.lock.json records %d", f.From, len(data), f.Bytes)
		}
		if got := sum(data); got != f.SHA256 {
			return nil, fmt.Errorf("%s failed integrity verification: sha256 %s does not match vendor.lock.json %s", f.From, got, f.SHA256)
		}
		out[f.Name] = data
	}
	for _, f := range p.Files {
		if _, ok := out[f.Name]; !ok {
			return nil, fmt.Errorf("archive has no %s", f.From)
		}
	}
	return out, nil
}

// writeDir replaces dir with files. The new tree is built beside dir and
// renamed into place, so an interrupted run never leaves a partial entry
// that looks complete (cacheValid also rechecks every digest).
func writeDir(dir string, files map[string][]byte) error {
	parent := filepath.Dir(dir)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(parent, ".fetch-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(tmp, name), data, 0o644); err != nil {
			return err
		}
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	return os.Rename(tmp, dir)
}

// Stage copies the verified files, with their LICENSE, into
// outDir/vendor/<name>-<version>/ and returns that directory.
func (r Resolved) Stage(outDir string) (string, error) {
	dest := filepath.Join(outDir, "vendor", r.Package.Dir())
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return "", err
	}
	for _, f := range r.Package.Files {
		data, err := os.ReadFile(r.Path(f.Name))
		if err != nil {
			return "", err
		}
		if err := os.WriteFile(filepath.Join(dest, f.Name), data, 0o644); err != nil {
			return "", err
		}
	}
	return dest, nil
}

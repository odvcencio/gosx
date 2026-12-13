package vendorlock

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// fixture serves one tarball from an httptest server and returns a lock
// package that pins it. No test here touches the network.
type fixture struct {
	pkg   Package
	hits  *atomic.Int32
	url   string
	files map[string]string
}

func newFixture(t *testing.T, body map[string]string) fixture {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(zw)
	for name, data := range body {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	tw.Close()
	zw.Close()
	archive := buf.Bytes()
	hits := new(atomic.Int32)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Write(archive)
	}))
	t.Cleanup(srv.Close)
	pkg := Package{Name: "demo", Version: "1.0.0", URL: srv.URL + "/demo-1.0.0.tgz", SHA256: sum(archive)}
	for _, name := range []string{"package/a.js", "package/LICENSE"} {
		pkg.Files = append(pkg.Files, File{From: name, Name: filepath.Base(name), SHA256: sum([]byte(body[name])), Bytes: int64(len(body[name]))})
	}
	return fixture{pkg: pkg, hits: hits, url: srv.URL, files: body}
}

var demoBody = map[string]string{"package/a.js": "console.log(1)\n", "package/LICENSE": "Apache\n", "package/extra.txt": "ignored"}

func httpFetcher() Fetcher { return NewHTTPFetcher() }

func TestVendorColdCacheDownloadsOnceAndVerifies(t *testing.T) {
	fx := newFixture(t, demoBody)
	cache := t.TempDir()
	got, err := Resolve(context.Background(), cache, fx.pkg, httpFetcher())
	if err != nil {
		t.Fatal(err)
	}
	if fx.hits.Load() != 1 {
		t.Fatalf("cold cache made %d requests, want 1", fx.hits.Load())
	}
	if want := filepath.Join(cache, "vendor", "demo-1.0.0"); got.Dir != want {
		t.Fatalf("dir %s, want %s", got.Dir, want)
	}
	if data, _ := os.ReadFile(got.Path("a.js")); string(data) != demoBody["package/a.js"] {
		t.Fatalf("a.js = %q", data)
	}
	if _, err := os.Stat(got.Path("extra.txt")); err == nil {
		t.Fatal("a file the lock does not name was cached")
	}
}

func TestVendorWarmCacheDownloadsNothing(t *testing.T) {
	fx := newFixture(t, demoBody)
	cache := t.TempDir()
	if _, err := Resolve(context.Background(), cache, fx.pkg, httpFetcher()); err != nil {
		t.Fatal(err)
	}
	if _, err := Resolve(context.Background(), cache, fx.pkg, httpFetcher()); err != nil {
		t.Fatal(err)
	}
	if fx.hits.Load() != 1 {
		t.Fatalf("warm cache made %d total requests, want 1", fx.hits.Load())
	}
}

func TestVendorDigestMismatchFailsAndCachesNothing(t *testing.T) {
	cases := map[string]func(*Package){
		"archive": func(p *Package) { p.SHA256 = strings.Repeat("0", 64) },
		"file":    func(p *Package) { p.Files[0].SHA256 = strings.Repeat("1", 64) },
		"size":    func(p *Package) { p.Files[0].Bytes++ },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			fx := newFixture(t, demoBody)
			mutate(&fx.pkg)
			cache := t.TempDir()
			_, err := Resolve(context.Background(), cache, fx.pkg, httpFetcher())
			if err == nil || !strings.Contains(err.Error(), "demo 1.0.0") {
				t.Fatalf("want a digest error naming the package, got %v", err)
			}
			if _, statErr := os.Stat(CacheDir(cache, fx.pkg)); statErr == nil {
				t.Fatal("a failed download left a cache entry")
			}
		})
	}
}

func TestVendorCorruptCacheIsRefetched(t *testing.T) {
	fx := newFixture(t, demoBody)
	cache := t.TempDir()
	got, err := Resolve(context.Background(), cache, fx.pkg, httpFetcher())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(got.Path("a.js"), []byte("tampered"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Resolve(context.Background(), cache, fx.pkg, httpFetcher()); err != nil {
		t.Fatal(err)
	}
	if fx.hits.Load() != 2 {
		t.Fatalf("requests = %d, want 2 (one re-fetch)", fx.hits.Load())
	}
	if data, _ := os.ReadFile(got.Path("a.js")); string(data) != demoBody["package/a.js"] {
		t.Fatalf("tampered file was not replaced: %q", data)
	}
}

func TestOfflineHitUsesCacheOnly(t *testing.T) {
	fx := newFixture(t, demoBody)
	cache := t.TempDir()
	if _, err := Resolve(context.Background(), cache, fx.pkg, httpFetcher()); err != nil {
		t.Fatal(err)
	}
	got, err := Resolve(context.Background(), cache, fx.pkg, OfflineFetcher{})
	if err != nil {
		t.Fatalf("offline with a warm cache: %v", err)
	}
	if fx.hits.Load() != 1 {
		t.Fatalf("offline hit made a request: %d", fx.hits.Load())
	}
	if _, err := got.Stage(t.TempDir()); err != nil {
		t.Fatal(err)
	}
}

func TestOfflineMissFailsClearly(t *testing.T) {
	fx := newFixture(t, demoBody)
	_, err := Resolve(context.Background(), t.TempDir(), fx.pkg, OfflineFetcher{})
	if !errors.Is(err, ErrOffline) || !strings.Contains(err.Error(), "demo 1.0.0") || !strings.Contains(err.Error(), fx.pkg.URL) {
		t.Fatalf("want an offline error naming package and URL, got %v", err)
	}
	if fx.hits.Load() != 0 {
		t.Fatal("offline miss reached the server")
	}
}

func TestVendorStageWritesFilesWithLicense(t *testing.T) {
	fx := newFixture(t, demoBody)
	got, err := Resolve(context.Background(), t.TempDir(), fx.pkg, httpFetcher())
	if err != nil {
		t.Fatal(err)
	}
	out := t.TempDir()
	dir, err := got.Stage(out)
	if err != nil {
		t.Fatal(err)
	}
	if dir != filepath.Join(out, "vendor", "demo-1.0.0") {
		t.Fatalf("stage dir %s", dir)
	}
	for _, name := range []string{"a.js", "LICENSE"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestEmbeddedLockIsValid(t *testing.T) {
	lock, err := Embedded()
	if err != nil {
		t.Fatal(err)
	}
	hls, ok := lock.Package("hls.js")
	if !ok || hls.Role != "video" || hls.License != "Apache-2.0" {
		t.Fatalf("hls.js entry: %+v", hls)
	}
	boy, ok := lock.ByImport("m31labs.dev/gosx/gameboy")
	if !ok || boy.Name != "boytacean" {
		t.Fatalf("boytacean entry: %+v", boy)
	}
	for _, p := range lock.Packages {
		if !strings.HasPrefix(p.URL, "https://") {
			t.Fatalf("%s URL is not https: %s", p.Name, p.URL)
		}
		hasLicense := false
		for _, f := range p.Files {
			hasLicense = hasLicense || f.Name == "LICENSE"
		}
		if !hasLicense {
			t.Fatalf("%s does not ship its LICENSE", p.Name)
		}
	}
}

// barrierFetcher blocks both concurrent fetches until both have entered,
// so the two Resolve calls race publication from the same cold miss.
type barrierFetcher struct {
	url     string
	entered atomic.Int32
	both    chan struct{}
}

func (b *barrierFetcher) Fetch(ctx context.Context, url string) ([]byte, error) {
	if b.entered.Add(1) == 2 {
		close(b.both)
	}
	select {
	case <-b.both:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	resp, err := http.Get(b.url)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return io.ReadAll(resp.Body)
}

func TestVendorConcurrentColdResolveBothStage(t *testing.T) {
	fx := newFixture(t, demoBody)
	cache := t.TempDir()
	bf := &barrierFetcher{url: fx.url + "/demo-1.0.0.tgz", both: make(chan struct{})}
	var wg sync.WaitGroup
	results := make([]Resolved, 2)
	errs := make([]error, 2)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = Resolve(context.Background(), cache, fx.pkg, bf)
		}(i)
	}
	wg.Wait()
	for i := range errs {
		if errs[i] != nil {
			t.Fatalf("concurrent resolve %d: %v", i, errs[i])
		}
		dest, err := results[i].Stage(t.TempDir())
		if err != nil {
			t.Fatalf("stage %d: %v", i, err)
		}
		data, err := os.ReadFile(filepath.Join(dest, "a.js"))
		if err != nil || string(data) != demoBody["package/a.js"] {
			t.Fatalf("stage %d a.js = %q, err %v", i, data, err)
		}
	}
}

// An oversized (sparse) cache file is a miss decided by size alone; the
// resolver must not read the whole file before refetching it.
func TestVendorOversizedCacheEntryIsMiss(t *testing.T) {
	fx := newFixture(t, demoBody)
	cache := t.TempDir()
	got, err := Resolve(context.Background(), cache, fx.pkg, httpFetcher())
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(got.Path("a.js"), os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(2 << 30); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	got2, err := Resolve(context.Background(), cache, fx.pkg, httpFetcher())
	if err != nil {
		t.Fatal(err)
	}
	if fx.hits.Load() != 2 {
		t.Fatalf("oversized entry was not refetched: %d hits, want 2", fx.hits.Load())
	}
	data, err := os.ReadFile(got2.Path("a.js"))
	if err != nil || string(data) != demoBody["package/a.js"] {
		t.Fatalf("refetched a.js = %q, err %v", data, err)
	}
}

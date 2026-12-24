package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"sync/atomic"
	"testing"

	"m31labs.dev/gosx/internal/vendorlock"
)

// Tests in this package never reach the network. TestMain points the vendor
// lock at an httptest server that serves small stand-in tarballs under a test
// version, so the cache entries they create never collide with the real
// hls.js and boytacean entries in a developer's runtime cache.
const testVendorVersion = "0.0.0-test"

var (
	testVendorHits   atomic.Int32
	testVendorServer *httptest.Server
)

type testVendorPackage struct {
	pkg      vendorlock.Package
	archive  []byte
	contents map[string]string // staged name -> body
}

func makeTestVendorPackage(base, name, role, importPath string, files map[string]string) testVendorPackage {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(zw)
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	pkg := vendorlock.Package{Name: name, Version: testVendorVersion, License: "Apache-2.0", Role: role, Import: importPath}
	for _, n := range names {
		body := files[n]
		_ = tw.WriteHeader(&tar.Header{Name: "package/" + n, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write([]byte(body))
		sum := sha256.Sum256([]byte(body))
		pkg.Files = append(pkg.Files, vendorlock.File{From: "package/" + n, Name: n, SHA256: hex.EncodeToString(sum[:]), Bytes: int64(len(body))})
	}
	tw.Close()
	zw.Close()
	sum := sha256.Sum256(buf.Bytes())
	pkg.SHA256 = hex.EncodeToString(sum[:])
	pkg.URL = base + "/" + name + ".tgz"
	return testVendorPackage{pkg: pkg, archive: buf.Bytes(), contents: files}
}

func testVendorPackages(base string) []testVendorPackage {
	return []testVendorPackage{
		makeTestVendorPackage(base, "hls.js", "video", "", map[string]string{
			"hls.min.js": "window.Hls=function(){};\n//# sourceMappingURL=hls.min.js.map\n",
			"LICENSE":    "Apache License (test)\n",
		}),
		makeTestVendorPackage(base, "boytacean", "", "m31labs.dev/gosx/gameboy", map[string]string{
			"boytacean.js":      "export default function(){}\n",
			"boytacean_bg.wasm": "\x00asm\x01\x00\x00\x00",
			"LICENSE":           "Apache License (test)\n",
		}),
	}
}

func TestMain(m *testing.M) {
	mux := http.NewServeMux()
	testVendorServer = httptest.NewServer(mux)
	pkgs := testVendorPackages(testVendorServer.URL)
	lock := vendorlock.Lock{Schema: 1}
	for _, p := range pkgs {
		p := p
		lock.Packages = append(lock.Packages, p.pkg)
		mux.HandleFunc("/"+p.pkg.Name+".tgz", func(w http.ResponseWriter, r *http.Request) {
			testVendorHits.Add(1)
			w.Write(p.archive)
		})
	}
	vendorLockSource = func() (vendorlock.Lock, error) { return lock, nil }
	code := m.Run()
	testVendorServer.Close()
	_ = os.RemoveAll(toolCacheDir)
	os.Exit(code)
}

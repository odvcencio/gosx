package server

import (
	"bytes"
	"compress/gzip"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/andybalholm/brotli"
)

func writeSidecar(t *testing.T, path string, data []byte, brotliSide bool) {
	t.Helper()
	var buf bytes.Buffer
	if brotliSide {
		w := brotli.NewWriter(&buf)
		if _, err := w.Write(data); err != nil {
			t.Fatal(err)
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
	} else {
		w := gzip.NewWriter(&buf)
		if _, err := w.Write(data); err != nil {
			t.Fatal(err)
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestSidecarMatchesSource(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "a.txt")
	content := []byte("hello sidecar freshness world")
	if err := os.WriteFile(src, content, 0o644); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name       string
		sideData   []byte
		brotliSide bool
		want       bool
		corruptCRC bool
	}{
		{"matching gzip", content, false, true, false},
		{"matching br", content, true, true, false},
		{"mismatch gzip", []byte("different"), false, false, false},
		{"mismatch br", []byte("different"), true, false, false},
		{"truncated gzip", content[:5], false, false, false},
		{"truncated br", content[:5], true, false, false},
		{"extra tail gzip", append(append([]byte{}, content...), 'X'), false, false, false},
		{"extra tail br", append(append([]byte{}, content...), 'X'), true, false, false},
		{"bad checksum gzip", content, false, false, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ext := ".gz"
			if tc.brotliSide {
				ext = ".br"
			}
			side := src + ext
			writeSidecar(t, side, tc.sideData, tc.brotliSide)
			if tc.corruptCRC {
				b, err := os.ReadFile(side)
				if err != nil {
					t.Fatal(err)
				}
				b[len(b)-8] ^= 0xff // CRC32 in gzip trailer
				if err := os.WriteFile(side, b, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			if got := sidecarMatchesSource(src, side); got != tc.want {
				t.Errorf("sidecarMatchesSource = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestFreshSidecarEqualTimeStale(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(src, []byte("new content"), 0o644); err != nil {
		t.Fatal(err)
	}
	side := src + ".gz"
	writeSidecar(t, side, []byte("old content"), false)
	ts := time.Unix(1700000000, 0)
	if err := os.Chtimes(src, ts, ts); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(side, ts, ts); err != nil {
		t.Fatal(err)
	}
	if freshSidecar(src, side, ts) {
		t.Error("equal-time stale sidecar reported fresh")
	}
	writeSidecar(t, side, []byte("new content"), false)
	if err := os.Chtimes(side, ts, ts); err != nil {
		t.Fatal(err)
	}
	if !freshSidecar(src, side, ts) {
		t.Error("equal-time matching sidecar reported stale")
	}
}

func BenchmarkSidecarMatchesSourceLarge(b *testing.B) {
	dir := b.TempDir()
	src := filepath.Join(dir, "large.bin")
	content := bytes.Repeat([]byte("0123456789abcdef"), 1<<18) // 4 MiB
	if err := os.WriteFile(src, content, 0o644); err != nil {
		b.Fatal(err)
	}
	side := src + ".gz"
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	if _, err := w.Write(content); err != nil {
		b.Fatal(err)
	}
	if err := w.Close(); err != nil {
		b.Fatal(err)
	}
	if err := os.WriteFile(side, buf.Bytes(), 0o644); err != nil {
		b.Fatal(err)
	}
	b.SetBytes(int64(len(content)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if !sidecarMatchesSource(src, side) {
			b.Fatal("expected match")
		}
	}
}
func TestSidecarSameTimestampFallsThroughToMatchingGzip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bundle.js")
	content := bytes.Repeat([]byte("const current = true;\n"), 4096)
	if err := os.WriteFile(path, content, 0644); err != nil {
		t.Fatal(err)
	}
	writeSidecar(t, path+".br", bytes.Repeat([]byte("x"), len(content)), true)
	writeSidecar(t, path+".gz", content, false)
	stamp := time.Unix(1710000000, 0)
	for _, ext := range []string{"", ".br", ".gz"} {
		if err := os.Chtimes(path+ext, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	for _, dev := range []bool{false, true} {
		req := httptest.NewRequest("GET", "/bundle.js", nil)
		req.Header.Set("Accept-Encoding", "br, gzip")
		w := httptest.NewRecorder()
		w.Header().Set("Content-Type", "application/javascript")
		if dev {
			serveDevRuntimeFile(w, req, path, true)
		} else if !serveCompressedFile(w, req, path, func(ext string) (string, bool) { return path + ext, true }) {
			t.Fatal("failed to serve matching sidecar")
		}
		if w.Code != 200 || w.Header().Get("Content-Encoding") != "gzip" {
			t.Fatalf("dev=%t status=%d headers=%v", dev, w.Code, w.Header())
		}
		payload, err := os.ReadFile(path + ".gz")
		if err != nil || !bytes.Equal(payload, w.Body.Bytes()) {
			t.Fatalf("dev=%t served stale bytes: %v", dev, err)
		}
	}
}

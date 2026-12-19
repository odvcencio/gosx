package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/andybalholm/brotli"
)

func TestCompressedSidecarParallelParity(t *testing.T) {
	assets := []struct {
		name string
		data []byte
	}{
		{"empty", nil}, {"incompressible", []byte("small")}, {"small-compressible", bytes.Repeat([]byte("small asset "), 64)},
		{"large-compressible", bytes.Repeat([]byte("repeated asset content\n"), 4096)},
		{"large-incompressible", func() []byte {
			data := make([]byte, 64*1024)
			var x uint32 = 1
			for i := range data {
				x ^= x << 13
				x ^= x >> 17
				x ^= x << 5
				data[i] = byte(x)
			}
			return data
		}()},
	}
	for _, asset := range assets {
		t.Run(asset.name, func(t *testing.T) {
			gotPath := filepath.Join(t.TempDir(), "asset")
			wantPath := filepath.Join(t.TempDir(), "asset")
			if err := writeCompressedSidecarsIfSmaller(gotPath, asset.data); err != nil {
				t.Fatal(err)
			}
			if err := writeGzipSidecarIfSmaller(wantPath, asset.data); err != nil {
				t.Fatal(err)
			}
			if err := writeBrotliSidecarIfSmaller(wantPath, asset.data); err != nil {
				t.Fatal(err)
			}
			for _, ext := range []string{".gz", ".br"} {
				got, gotErr := os.ReadFile(gotPath + ext)
				want, wantErr := os.ReadFile(wantPath + ext)
				if gotErr != nil || wantErr != nil {
					if !os.IsNotExist(gotErr) || !os.IsNotExist(wantErr) {
						t.Fatalf("%s sidecar presence differs: %v, %v", ext, gotErr, wantErr)
					}
					continue
				}
				if !bytes.Equal(got, want) {
					t.Fatalf("%s bytes differ", ext)
				}
				var reader io.Reader
				if ext == ".gz" {
					gz, err := gzip.NewReader(bytes.NewReader(got))
					if err != nil {
						t.Fatal(err)
					}
					reader = gz
				} else {
					reader = brotli.NewReader(bytes.NewReader(got))
				}
				decoded, err := io.ReadAll(reader)
				if ext == ".gz" {
					_ = reader.(*gzip.Reader).Close()
				}
				if err != nil || !bytes.Equal(decoded, asset.data) {
					t.Fatalf("%s does not decode to source: %v", ext, err)
				}
			}
		})
	}
}

package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

func microcosmTestPNG(t *testing.T) []byte {
	t.Helper()
	var buffer bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 3, 2))
	img.Set(1, 1, color.RGBA{R: 255, A: 255})
	if err := png.Encode(&buffer, img); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func TestMicrocosmPosterFetchAndIntegration(t *testing.T) {
	pngBytes := microcosmTestPNG(t)
	var request microcosmRenderRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/render" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode request: %v", err)
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(pngBytes)
	}))
	defer server.Close()

	dir := t.TempDir()
	req := MicrocosmPosterRequest{YawDeg: 12, PitchDeg: 4, Radius: 7, Height: 2, FOVDeg: 45, Alt: "A scene"}
	cfg, filePath, err := FetchMicrocosmPoster(context.Background(), server.URL+"///", req, dir, "/assets/posters")
	if err != nil {
		t.Fatal(err)
	}
	if request.Format != "png" || request.YawDeg != req.YawDeg || request.PitchDeg != req.PitchDeg || request.Radius != req.Radius || request.Height != req.Height || request.FOVDeg != req.FOVDeg {
		t.Fatalf("render request = %+v", request)
	}
	if request.Width != req.Width || request.HeightPx != req.HeightPx {
		t.Fatalf("render dimensions = %dx%d", request.Width, request.HeightPx)
	}
	if !strings.HasPrefix(string(pngBytes), "\x89PNG\r\n\x1a\n") {
		t.Fatal("test PNG has invalid signature")
	}
	wantDigest := sha256.Sum256(pngBytes)
	wantName := "poster-" + hex.EncodeToString(wantDigest[:])[:12] + ".png"
	if filepath.Base(filePath) != wantName {
		t.Fatalf("poster path = %q, want filename %q", filePath, wantName)
	}
	written, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(written, pngBytes) {
		t.Fatal("written poster differs from response")
	}
	if cfg.URL != "/assets/posters/"+wantName || cfg.Alt != req.Alt || cfg.Width != 3 || cfg.Height != 2 {
		t.Fatalf("poster config = %+v", cfg)
	}

	// A repeated render with identical bytes retains the same immutable URL.
	again, againPath, err := FetchMicrocosmPoster(context.Background(), server.URL, req, dir, "/assets/posters")
	if err != nil {
		t.Fatal(err)
	}
	if again.URL != cfg.URL || againPath != filePath {
		t.Fatalf("content-addressed result changed: (%+v, %q) vs (%+v, %q)", again, againPath, cfg, filePath)
	}
	style := ScenePosterMountStyle(cfg)
	if !strings.Contains(style, "aspect-ratio:3 / 2") || !strings.Contains(style, "background-image") {
		t.Fatalf("mount style does not use poster config: %s", style)
	}
	img := gosx.RenderHTML(ScenePosterImage(cfg))
	for _, want := range []string{`src="` + cfg.URL + `"`, `alt="A scene"`, `width="3"`, `height="2"`} {
		if !strings.Contains(img, want) {
			t.Fatalf("poster image missing %q: %s", want, img)
		}
	}
}

func TestMicrocosmPosterFetchRejectsBadResponses(t *testing.T) {
	validPNG := microcosmTestPNG(t)
	for _, test := range []struct {
		name   string
		status int
		body   []byte
	}{
		{name: "non-200", status: http.StatusBadGateway, body: validPNG},
		{name: "non-PNG", status: http.StatusOK, body: []byte("not a PNG")},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(test.status)
				_, _ = w.Write(test.body)
			}))
			defer server.Close()
			if _, _, err := FetchMicrocosmPoster(context.Background(), server.URL, MicrocosmPosterRequest{}, t.TempDir(), "/posters"); err == nil {
				t.Fatal("FetchMicrocosmPoster succeeded for invalid response")
			}
		})
	}
}

func TestMicrocosmPosterRenderRejectsMissingEOSBinary(t *testing.T) {
	_, _, err := RenderMicrocosmPosterFromPLY(context.Background(), filepath.Join(t.TempDir(), "missing-eos"), "scene.ply", "y", "cpu", MicrocosmPosterRequest{}, t.TempDir(), "/posters")
	if err == nil {
		t.Fatal("RenderMicrocosmPosterFromPLY succeeded with a missing eos binary")
	}
}

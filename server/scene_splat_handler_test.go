package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMicrocosmSplatAssetServingAndRejection(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "scene.ply"), []byte("ply contents"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("not a splat"), 0o644); err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(dir, "chair")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "chair.ply"), []byte("nested chair"), 0o644); err != nil {
		t.Fatal(err)
	}
	handler := NewMicrocosmSplatHandler(MicrocosmSplatHandlerConfig{AssetDir: dir})

	req := httptest.NewRequest(http.MethodGet, "/assets/scene.ply", nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, req)
	if response.Code != http.StatusOK || response.Body.String() != "ply contents" {
		t.Fatalf("asset response %d %q", response.Code, response.Body.String())
	}
	if got := response.Header().Get("Content-Type"); got != "application/octet-stream" {
		t.Fatalf("Content-Type = %q", got)
	}
	if got := response.Header().Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
		t.Fatalf("Cache-Control = %q", got)
	}
	if response.Header().Get("ETag") == "" {
		t.Fatal("missing ETag")
	}

	head := httptest.NewRecorder()
	handler.ServeHTTP(head, httptest.NewRequest(http.MethodHead, "/assets/scene.ply", nil))
	if head.Code != http.StatusOK || head.Body.Len() != 0 || head.Header().Get("ETag") == "" {
		t.Fatalf("HEAD response %d body=%q etag=%q", head.Code, head.Body.String(), head.Header().Get("ETag"))
	}

	nestedRequest := httptest.NewRecorder()
	handler.ServeHTTP(nestedRequest, httptest.NewRequest(http.MethodGet, "/assets/chair.ply", nil))
	if nestedRequest.Code != http.StatusOK || nestedRequest.Body.String() != "nested chair" {
		t.Fatalf("nested asset response %d %q", nestedRequest.Code, nestedRequest.Body.String())
	}

	rangeReq := httptest.NewRequest(http.MethodGet, "/assets/scene.ply", nil)
	rangeReq.Header.Set("Range", "bytes=0-2")
	rangeResponse := httptest.NewRecorder()
	handler.ServeHTTP(rangeResponse, rangeReq)
	if rangeResponse.Code != http.StatusPartialContent || rangeResponse.Body.String() != "ply" {
		t.Fatalf("range response %d %q", rangeResponse.Code, rangeResponse.Body.String())
	}

	for _, path := range []string{"/assets/../secret.ply", "/assets/sub/scene.ply", "/assets/notes.txt", "/assets/missing.ply", "/assets/", "/assets/chair/chair.ply", "/assets\\scene.ply", "/assets/scene.PLY/../../evil.ply"} {
		t.Run(path, func(t *testing.T) {
			bad := httptest.NewRequest(http.MethodGet, "/", nil)
			bad.URL.Path = path
			got := httptest.NewRecorder()
			handler.ServeHTTP(got, bad)
			if got.Code != http.StatusNotFound {
				t.Fatalf("status = %d, want 404", got.Code)
			}
		})
	}
}

func TestMicrocosmPosterHandler(t *testing.T) {
	pngBytes := microcosmTestPNG(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/render" {
			t.Errorf("upstream request %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(pngBytes)
	}))
	defer upstream.Close()
	cfg := MicrocosmSplatHandlerConfig{MicrocosmEndpoint: upstream.URL, PosterOutDir: t.TempDir(), PosterPublicPrefix: "/posters"}
	handler := NewMicrocosmSplatHandler(cfg)
	request := MicrocosmPosterRequest{Alt: "Test scene", Width: 3, HeightPx: 2}
	body, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/poster", bytes.NewReader(body)))
	if response.Code != http.StatusOK {
		t.Fatalf("poster status %d: %s", response.Code, response.Body.String())
	}
	var result struct {
		Poster     ScenePosterConfig `json:"poster"`
		MountStyle string            `json:"mountStyle"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Poster.URL == "" || result.Poster.Alt != request.Alt || result.Poster.Width != 3 || result.Poster.Height != 2 {
		t.Fatalf("poster config = %+v", result.Poster)
	}
	if result.MountStyle != ScenePosterMountStyle(result.Poster) || !strings.Contains(result.MountStyle, "aspect-ratio:3 / 2") {
		t.Fatalf("mountStyle = %q", result.MountStyle)
	}
	if _, err := os.Stat(filepath.Join(cfg.PosterOutDir, filepath.Base(result.Poster.URL))); err != nil {
		t.Fatalf("poster not saved: %v", err)
	}
}

func TestMicrocosmRenderHandler(t *testing.T) {
	pngBytes := microcosmTestPNG(t)
	var received microcosmRenderRequest
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/render" {
			t.Errorf("path = %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&received); err != nil {
			t.Errorf("decode: %v", err)
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(pngBytes)
	}))
	defer upstream.Close()
	handler := NewMicrocosmSplatHandler(MicrocosmSplatHandlerConfig{MicrocosmEndpoint: upstream.URL})
	body, _ := json.Marshal(MicrocosmPosterRequest{Width: 8, HeightPx: 6, YawDeg: 12})
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/render", bytes.NewReader(body)))
	if response.Code != http.StatusOK || response.Header().Get("Content-Type") != "image/png" || !bytes.Equal(response.Body.Bytes(), pngBytes) {
		t.Fatalf("render response %d %s %q", response.Code, response.Header().Get("Content-Type"), response.Body.Bytes())
	}
	if received.Format != "png" || received.Width != 8 || received.HeightPx != 6 || received.YawDeg != 12 {
		t.Fatalf("upstream request = %+v", received)
	}

	unconfigured := NewMicrocosmSplatHandler(MicrocosmSplatHandlerConfig{})
	for _, endpoint := range []string{"/render", "/poster"} {
		missing := httptest.NewRecorder()
		unconfigured.ServeHTTP(missing, httptest.NewRequest(http.MethodPost, endpoint, strings.NewReader(`{}`)))
		if missing.Code != http.StatusNotImplemented {
			t.Errorf("%s status = %d, want 501", endpoint, missing.Code)
		}
	}

	failedUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "failed", http.StatusServiceUnavailable) }))
	defer failedUpstream.Close()
	badProxy := NewMicrocosmSplatHandler(MicrocosmSplatHandlerConfig{MicrocosmEndpoint: failedUpstream.URL})
	failed := httptest.NewRecorder()
	badProxy.ServeHTTP(failed, httptest.NewRequest(http.MethodPost, "/render", strings.NewReader(`{}`)))
	if failed.Code != http.StatusBadGateway {
		t.Fatalf("bad upstream status = %d, want 502", failed.Code)
	}
}

func TestSplatStateCacheBounds(t *testing.T) {
	splatETags.Lock()
	splatETags.entries = make(map[string]splatETagEntry)
	splatETags.Unlock()
	for i := 0; i <= maxSplatETagEntries; i++ {
		path := filepath.Join(t.TempDir(), "asset.ply")
		if err := os.WriteFile(path, []byte("asset"), 0o644); err != nil {
			t.Fatal(err)
		}
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		info, err := file.Stat()
		if err != nil {
			file.Close()
			t.Fatal(err)
		}
		if _, err := cachedSplatETag(path, info, file); err != nil {
			file.Close()
			t.Fatal(err)
		}
		file.Close()
	}
	splatETags.RLock()
	etagCount := len(splatETags.entries)
	splatETags.RUnlock()
	if etagCount > maxSplatETagEntries {
		t.Fatalf("ETag cache has %d entries, cap is %d", etagCount, maxSplatETagEntries)
	}

	splatJobMu.Lock()
	oldState := splatJobState
	splatJobState = make(map[string]splatJob, maxSplatJobEntries)
	for i := 0; i < maxSplatJobEntries; i++ {
		splatJobState[fmt.Sprintf("active-%d", i)] = splatJob{Status: "running"}
	}
	splatJobMu.Unlock()
	t.Cleanup(func() {
		splatJobMu.Lock()
		splatJobState = oldState
		splatJobMu.Unlock()
	})
	if storeSplatJob("overflow", splatJob{Status: "queued"}) {
		t.Fatal("active jobs should not exceed the state cap")
	}
	updateSplatJob("active-0", func(job *splatJob) { job.Status = "ready" })
	if !storeSplatJob("replacement", splatJob{Status: "queued"}) {
		t.Fatal("completed job should be evicted to admit new jobs")
	}
	splatJobMu.RLock()
	jobCount := len(splatJobState)
	splatJobMu.RUnlock()
	if jobCount > maxSplatJobEntries {
		t.Fatalf("job state has %d entries, cap is %d", jobCount, maxSplatJobEntries)
	}
}

func TestSplatJobHandler(t *testing.T) {
	localAssets := t.TempDir()
	if err := os.WriteFile(filepath.Join(localAssets, "chair.ply"), []byte("chair"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(localAssets, "lego"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(localAssets, "lego", "lego.ply"), []byte("lego"), 0o644); err != nil {
		t.Fatal(err)
	}
	local := NewMicrocosmSplatHandler(MicrocosmSplatHandlerConfig{AssetDir: localAssets})
	for _, tc := range []struct{ prompt, want string }{{"wooden chair", "/assets/chair.ply"}, {"bright LEGO blocks", "/assets/lego.ply"}} {
		response := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/jobs", strings.NewReader("prompt="+strings.ReplaceAll(tc.prompt, " ", "+")))
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		local.ServeHTTP(response, request)
		if response.Code != http.StatusAccepted || !strings.Contains(response.Body.String(), tc.want) {
			t.Fatalf("local %q job: status=%d body=%s", tc.prompt, response.Code, response.Body.String())
		}
	}
	unconfigured := httptest.NewRecorder()
	NewMicrocosmSplatHandler(MicrocosmSplatHandlerConfig{}).ServeHTTP(unconfigured, httptest.NewRequest(http.MethodPost, "/jobs", strings.NewReader(`{"prompt":"chair"}`)))
	if unconfigured.Code != http.StatusNotImplemented {
		t.Fatalf("unconfigured jobs status=%d, want 501", unconfigured.Code)
	}

	pngBytes := microcosmTestPNG(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/render" {
			t.Errorf("path=%s", r.URL.Path)
		}
		_, _ = w.Write(pngBytes)
	}))
	defer upstream.Close()
	done := make(chan struct{})
	handler := NewMicrocosmSplatHandler(MicrocosmSplatHandlerConfig{MicrocosmEndpoint: upstream.URL, PosterOutDir: t.TempDir(), RunGeneration: func(_ context.Context, prompt, output string) (string, error) {
		if prompt != "chair" {
			t.Errorf("prompt=%s", prompt)
		}
		close(done)
		return "/assets/generated.ply", nil
	}})
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/jobs", strings.NewReader(`{"prompt":"chair"}`)))
	if response.Code != http.StatusAccepted {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	var created struct {
		JobID     string `json:"jobId"`
		Status    string `json:"status"`
		PosterURL string `json:"posterUrl"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Status != "queued" || created.PosterURL == "" {
		t.Fatalf("job=%+v", created)
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("runner not called")
	}
	for i := 0; i < 100; i++ {
		poll := httptest.NewRecorder()
		handler.ServeHTTP(poll, httptest.NewRequest(http.MethodGet, "/jobs/"+created.JobID, nil))
		if strings.Contains(poll.Body.String(), `"ready"`) {
			if !strings.Contains(poll.Body.String(), "generated.ply") {
				t.Fatalf("result=%s", poll.Body.String())
			}
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("job did not become ready")
}
func TestMicrocosmSplatHealth(t *testing.T) {
	response := httptest.NewRecorder()
	NewMicrocosmSplatHandler(MicrocosmSplatHandlerConfig{AssetDir: "assets", MicrocosmEndpoint: "http://localhost"}).ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/health", nil))
	var health struct {
		HasAssetDir bool `json:"hasAssetDir"`
		HasUpstream bool `json:"hasUpstream"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if !health.HasAssetDir || !health.HasUpstream {
		t.Fatalf("health = %+v", health)
	}
	if _, err := io.ReadAll(response.Body); err != nil {
		t.Fatal(err)
	}
}

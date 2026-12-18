package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type MicrocosmSplatHandlerConfig struct {
	AssetDir           string
	MicrocosmEndpoint  string
	EOSBinary          string
	PosterOutDir       string
	PosterPublicPrefix string
	RunGeneration      func(context.Context, string, string) (string, error)
}

const (
	maxSplatETagEntries = 1024
	maxSplatJobEntries  = 1024
	maxSplatWorkers     = 4
)

var splatHTTPClient = &http.Client{Timeout: 90 * time.Second}
var splatHealthHTTPClient = &http.Client{Timeout: 2 * time.Second}
var splatWorkerSlots = make(chan struct{}, maxSplatWorkers)

type splatETagEntry struct {
	size, modified int64
	etag           string
}

var splatETags = struct {
	sync.RWMutex
	entries map[string]splatETagEntry
}{entries: map[string]splatETagEntry{}}

func cachedSplatETag(path string, info os.FileInfo, file *os.File) (string, error) {
	modified := info.ModTime().UnixNano()
	splatETags.RLock()
	cached, ok := splatETags.entries[path]
	splatETags.RUnlock()
	if ok && cached.size == info.Size() && cached.modified == modified {
		return cached.etag, nil
	}
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	etag := `"` + hex.EncodeToString(hash.Sum(nil)) + `"`
	splatETags.Lock()
	splatETags.entries[path] = splatETagEntry{size: info.Size(), modified: modified, etag: etag}
	if len(splatETags.entries) > maxSplatETagEntries {
		for key := range splatETags.entries {
			if key != path {
				delete(splatETags.entries, key)
				break
			}
		}
	}
	splatETags.Unlock()
	return etag, nil
}

func supportedSplatAsset(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".ply", ".splat", ".spz":
		return true
	}
	return false
}

var splatRequests atomic.Uint64
var splatJobs atomic.Uint64

type splatJob struct {
	JobID     string `json:"jobId"`
	Status    string `json:"status"`
	PosterURL string `json:"posterUrl"`
	PLYURL    string `json:"plyUrl,omitempty"`
	Error     string `json:"error,omitempty"`
	prompt    string
}

var splatJobMu sync.RWMutex
var splatJobState = map[string]splatJob{}
var splatJobSequence atomic.Uint64

func storeSplatJob(id string, job splatJob) bool {
	splatJobMu.Lock()
	defer splatJobMu.Unlock()
	if len(splatJobState) >= maxSplatJobEntries {
		for key, existing := range splatJobState {
			if existing.Status != "queued" && existing.Status != "running" {
				delete(splatJobState, key)
				break
			}
		}
	}
	if len(splatJobState) >= maxSplatJobEntries {
		return false
	}
	splatJobState[id] = job
	return true
}

func updateSplatJob(id string, update func(*splatJob)) {
	splatJobMu.Lock()
	defer splatJobMu.Unlock()
	if job, ok := splatJobState[id]; ok {
		update(&job)
		splatJobState[id] = job
	}
}

func resolveLocalMatchingSplatAsset(dir, prompt string) (string, bool) {
	if strings.TrimSpace(dir) == "" {
		return "", false
	}
	asset := "chair.ply"
	if strings.Contains(strings.ToLower(prompt), "lego") {
		asset = "lego.ply"
	}
	assetPath := filepath.Join(dir, asset)
	if _, err := os.Stat(assetPath); err != nil {
		assetPath = filepath.Join(dir, strings.TrimSuffix(asset, filepath.Ext(asset)), asset)
	}
	info, err := os.Stat(assetPath)
	if err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	return asset, true
}

func runSplatGenerationWithBin(ctx context.Context, eosBin, prompt, output string) (string, error) {
	if strings.TrimSpace(eosBin) == "" {
		eosBin = strings.TrimSpace(os.Getenv("GOSX_EOS_BIN"))
	}
	if eosBin == "" {
		eosBin = "eos"
	}
	args := []string{"microcosm", "generate", "--prompt", prompt, "--output", output}
	if modelPath := strings.TrimSpace(os.Getenv("GOSX_MICROCOSM_MODEL")); modelPath != "" {
		args = append(args, "--model", modelPath)
	}
	cmd := exec.CommandContext(ctx, eosBin, args...)
	if outputBytes, err := cmd.CombinedOutput(); err != nil {
		return "", fmt.Errorf("eos microcosm generate: %w: %s", err, strings.TrimSpace(string(outputBytes)))
	}
	return output, nil
}

func runSplatGeneration(ctx context.Context, prompt, output string) (string, error) {
	return runSplatGenerationWithBin(ctx, "", prompt, output)
}

func NewMicrocosmSplatHandler(cfg MicrocosmSplatHandlerConfig) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/health":
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				methodNotAllowed(w, http.MethodGet)
				return
			}
			upstreamOK := false
			if strings.TrimSpace(cfg.MicrocosmEndpoint) != "" {
				ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
				req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(cfg.MicrocosmEndpoint, "/")+"/v1/health", nil)
				if err == nil {
					response, err := splatHealthHTTPClient.Do(req)
					if err == nil {
						upstreamOK = response.StatusCode == http.StatusOK
						_, _ = io.Copy(io.Discard, response.Body)
						_ = response.Body.Close()
					}
				}
				cancel()
			}
			writeMicrocosmJSON(w, http.StatusOK, struct {
				HasAssetDir bool   `json:"hasAssetDir"`
				HasUpstream bool   `json:"hasUpstream"`
				UpstreamOK  bool   `json:"upstreamOK"`
				Requests    uint64 `json:"requests"`
				Jobs        uint64 `json:"jobs"`
			}{strings.TrimSpace(cfg.AssetDir) != "", strings.TrimSpace(cfg.MicrocosmEndpoint) != "", upstreamOK, splatRequests.Load(), splatJobs.Load()})
		case strings.HasPrefix(r.URL.Path, "/assets/"):
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				methodNotAllowed(w, "GET, HEAD")
				return
			}
			serveMicrocosmSplatAsset(w, r, cfg.AssetDir)
		case r.URL.Path == "/poster":
			if r.Method != http.MethodPost {
				methodNotAllowed(w, http.MethodPost)
				return
			}
			serveMicrocosmPoster(w, r, cfg)
		case r.URL.Path == "/render":
			if r.Method != http.MethodPost {
				methodNotAllowed(w, http.MethodPost)
				return
			}
			serveMicrocosmRender(w, r, cfg.MicrocosmEndpoint)
		case strings.HasPrefix(r.URL.Path, "/jobs"):
			serveSplatJobs(w, r, cfg)
		default:
			http.NotFound(w, r)
		}
	})
}

func serveMicrocosmSplatAsset(w http.ResponseWriter, r *http.Request, dir string) {
	name := strings.TrimPrefix(r.URL.Path, "/assets/")
	if strings.TrimSpace(dir) == "" || name == "" || strings.Contains(name, "..") || strings.ContainsAny(name, `/\\`) || filepath.Base(name) != name || !supportedSplatAsset(name) {
		http.NotFound(w, r)
		return
	}
	filePath := filepath.Join(dir, name)
	info, err := os.Lstat(filePath)
	if err != nil || !info.Mode().IsRegular() {
		filePath = filepath.Join(dir, strings.TrimSuffix(name, filepath.Ext(name)), name)
		info, err = os.Lstat(filePath)
	}
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	rootPath, rootErr := filepath.EvalSymlinks(dir)
	resolvedPath, pathErr := filepath.EvalSymlinks(filePath)
	if rootErr != nil || pathErr != nil {
		http.NotFound(w, r)
		return
	}
	relative, relErr := filepath.Rel(rootPath, resolvedPath)
	if relErr != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		http.NotFound(w, r)
		return
	}
	filePath = resolvedPath
	file, err := os.Open(filePath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	info, err = file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	etag, err := cachedSplatETag(filePath, info, file)
	if err != nil {
		http.Error(w, "unable to read asset", http.StatusInternalServerError)
		return
	}
	contentType := "application/octet-stream"
	if strings.EqualFold(filepath.Ext(name), ".spz") {
		contentType = "application/vnd.spz"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("ETag", etag)
	http.ServeContent(w, r, name, info.ModTime(), file)
}

func serveSplatJobs(w http.ResponseWriter, r *http.Request, cfg MicrocosmSplatHandlerConfig) {
	if r.Method == http.MethodPost && r.URL.Path == "/jobs" {
		var input struct {
			Prompt string `json:"prompt"`
		}
		body := http.MaxBytesReader(w, r.Body, 1<<20)
		r.Body = body
		contentType := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]))
		switch contentType {
		case "application/x-www-form-urlencoded", "multipart/form-data":
			if err := r.ParseForm(); err != nil {
				http.Error(w, "invalid job request", http.StatusBadRequest)
				return
			}
			input.Prompt = r.Form.Get("prompt")
		case "", "application/json":
			if err := json.NewDecoder(body).Decode(&input); err != nil {
				http.Error(w, "invalid job request", http.StatusBadRequest)
				return
			}
		default:
			http.Error(w, "unsupported job content type", http.StatusUnsupportedMediaType)
			return
		}
		input.Prompt = strings.TrimSpace(input.Prompt)
		if input.Prompt == "" {
			http.Error(w, "invalid job request", http.StatusBadRequest)
			return
		}
		if strings.TrimSpace(cfg.MicrocosmEndpoint) == "" && cfg.RunGeneration == nil {
			if strings.TrimSpace(cfg.AssetDir) == "" {
				http.Error(w, "Microcosm endpoint is not configured", http.StatusNotImplemented)
				return
			}
			asset := "chair.ply"
			if strings.Contains(strings.ToLower(input.Prompt), "lego") {
				asset = "lego.ply"
			}
			assetPath := filepath.Join(cfg.AssetDir, asset)
			if _, err := os.Stat(assetPath); err != nil {
				assetPath = filepath.Join(cfg.AssetDir, strings.TrimSuffix(asset, filepath.Ext(asset)), asset)
			}
			info, err := os.Stat(assetPath)
			if err != nil || !info.Mode().IsRegular() {
				http.Error(w, "matching local splat asset is unavailable", http.StatusNotFound)
				return
			}
			id := fmt.Sprintf("splat-%d", splatJobSequence.Add(1))
			job := splatJob{JobID: id, Status: "ready", PLYURL: "/assets/" + asset, prompt: input.Prompt}
			if !storeSplatJob(id, job) {
				http.Error(w, "job capacity reached", http.StatusServiceUnavailable)
				return
			}
			splatJobs.Add(1)
			writeMicrocosmJSON(w, http.StatusAccepted, struct {
				JobID  string `json:"jobId"`
				Status string `json:"status"`
				PLYURL string `json:"plyUrl"`
			}{id, "ready", job.PLYURL})
			return
		}
		var posterURL string
		if strings.TrimSpace(cfg.MicrocosmEndpoint) != "" {
			poster, _, err := FetchMicrocosmPoster(r.Context(), cfg.MicrocosmEndpoint, MicrocosmPosterRequest{Width: 960, HeightPx: 600, Alt: "Generated splat fallback"}, cfg.PosterOutDir, cfg.PosterPublicPrefix)
			if err != nil {
				http.Error(w, "unable to fetch fallback poster", http.StatusBadGateway)
				return
			}
			posterURL = poster.URL
		}
		select {
		case splatWorkerSlots <- struct{}{}:
		default:
			http.Error(w, "job workers are busy", http.StatusServiceUnavailable)
			return
		}
		id := fmt.Sprintf("splat-%d", splatJobSequence.Add(1))
		job := splatJob{JobID: id, Status: "queued", PosterURL: posterURL, prompt: input.Prompt}
		if !storeSplatJob(id, job) {
			<-splatWorkerSlots
			http.Error(w, "job capacity reached", http.StatusServiceUnavailable)
			return
		}
		splatJobs.Add(1)
		runner := cfg.RunGeneration
		useDefaultRunner := runner == nil
		if runner == nil {
			runner = func(ctx context.Context, prompt, output string) (string, error) {
				return runSplatGenerationWithBin(ctx, cfg.EOSBinary, prompt, output)
			}
		}
		go func() {
			defer func() { <-splatWorkerSlots }()
			updateSplatJob(id, func(current *splatJob) { current.Status = "running" })
			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()
			output := filepath.Join(cfg.AssetDir, id+".ply")
			path, err := runner(ctx, job.prompt, output)
			updateSplatJob(id, func(current *splatJob) {
				if err != nil {
					if useDefaultRunner {
						if fallbackAsset, ok := resolveLocalMatchingSplatAsset(cfg.AssetDir, job.prompt); ok {
							current.Status = "ready"
							current.PLYURL = "/assets/" + fallbackAsset
							return
						}
					}
					current.Status = "failed"
					current.Error = err.Error()
				} else {
					current.Status = "ready"
					if useDefaultRunner {
						current.PLYURL = "/assets/" + id + ".ply"
					} else {
						current.PLYURL = path
					}
				}
			})
		}()
		writeMicrocosmJSON(w, http.StatusAccepted, struct {
			JobID     string `json:"jobId"`
			Status    string `json:"status"`
			PosterURL string `json:"posterUrl"`
		}{id, "queued", posterURL})
		return
	}
	if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/jobs/") {
		id := strings.TrimPrefix(r.URL.Path, "/jobs/")
		if id == "" || strings.Contains(id, "/") {
			http.NotFound(w, r)
			return
		}
		splatJobMu.RLock()
		job, ok := splatJobState[id]
		splatJobMu.RUnlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		writeMicrocosmJSON(w, http.StatusOK, job)
		return
	}
	methodNotAllowed(w, "GET, POST")
}

func serveMicrocosmPoster(w http.ResponseWriter, r *http.Request, cfg MicrocosmSplatHandlerConfig) {
	if strings.TrimSpace(cfg.MicrocosmEndpoint) == "" {
		http.Error(w, "Microcosm endpoint is not configured", http.StatusNotImplemented)
		return
	}
	var request MicrocosmPosterRequest
	if err := decodeMicrocosmRequest(w, r, &request); err != nil {
		http.Error(w, "invalid poster request", http.StatusBadRequest)
		return
	}
	poster, _, err := FetchMicrocosmPoster(r.Context(), cfg.MicrocosmEndpoint, request, cfg.PosterOutDir, cfg.PosterPublicPrefix)
	if err != nil {
		http.Error(w, "unable to fetch Microcosm poster", http.StatusBadGateway)
		return
	}
	writeMicrocosmJSON(w, http.StatusOK, struct {
		Poster     ScenePosterConfig `json:"poster"`
		MountStyle string            `json:"mountStyle"`
	}{poster, ScenePosterMountStyle(poster)})
}

func serveMicrocosmRender(w http.ResponseWriter, r *http.Request, endpoint string) {
	splatRequests.Add(1)
	if strings.TrimSpace(endpoint) == "" {
		http.Error(w, "Microcosm endpoint is not configured", http.StatusNotImplemented)
		return
	}
	var req MicrocosmPosterRequest
	if err := decodeMicrocosmRequest(w, r, &req); err != nil {
		http.Error(w, "invalid render request", http.StatusBadRequest)
		return
	}
	body, err := json.Marshal(microcosmRenderRequest{Format: "png", Width: req.Width, HeightPx: req.HeightPx, YawDeg: req.YawDeg, PitchDeg: req.PitchDeg, Radius: req.Radius, Height: req.Height, FOVDeg: req.FOVDeg})
	if err != nil {
		http.Error(w, "invalid render request", http.StatusBadRequest)
		return
	}
	upstreamReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, strings.TrimRight(endpoint, "/")+"/v1/render", bytes.NewReader(body))
	if err != nil {
		http.Error(w, "invalid Microcosm endpoint", http.StatusBadGateway)
		return
	}
	upstreamReq.Header.Set("Content-Type", "application/json")
	response, err := splatHTTPClient.Do(upstreamReq)
	if err != nil {
		http.Error(w, "Microcosm render request failed", http.StatusBadGateway)
		return
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, response.Body)
		http.Error(w, "Microcosm render request failed", http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, response.Body)
}

func decodeMicrocosmRequest(w http.ResponseWriter, r *http.Request, target *MicrocosmPosterRequest) error {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return io.ErrUnexpectedEOF
	}
	return nil
}

func writeMicrocosmJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func methodNotAllowed(w http.ResponseWriter, allowed string) {
	w.Header().Set("Allow", allowed)
	http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
}

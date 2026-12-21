package dev

import (
	"bytes"
	"container/list"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"m31labs.dev/selena"
)

const (
	SelenaHotSwapPath           = "/api/studio/selena/hotswap"
	defaultSelenaHotSwapBodyMax = 1 << 20
	defaultSelenaHotSwapCache   = 64
)

// SelenaHotSwapOption configures a SelenaHotSwapHandler.
type SelenaHotSwapOption func(*SelenaHotSwapHandler)

// WithSelenaHotSwapCacheCapacity sets the maximum number of compiled variants
// retained by the handler's LRU cache. A non-positive value disables caching.
func WithSelenaHotSwapCacheCapacity(capacity int) SelenaHotSwapOption {
	return func(handler *SelenaHotSwapHandler) { handler.cacheCapacity = capacity }
}

// WithSelenaHotSwapMaxRequestBytes sets the maximum accepted JSON request size.
func WithSelenaHotSwapMaxRequestBytes(maxBytes int64) SelenaHotSwapOption {
	return func(handler *SelenaHotSwapHandler) {
		if maxBytes > 0 {
			handler.maxRequestBytes = maxBytes
		}
	}
}

// WithSelenaHotSwapCacheSize is an alias for WithSelenaHotSwapCacheCapacity.
func WithSelenaHotSwapCacheSize(capacity int) SelenaHotSwapOption {
	return WithSelenaHotSwapCacheCapacity(capacity)
}

// SelenaHotSwapHandler compiles Selena source on demand and memoizes results by
// source hash, material name, and target set.
type SelenaHotSwapHandler struct {
	cacheMu         sync.Mutex
	compileMu       sync.Mutex
	cache           map[string]*list.Element
	lru             *list.List
	cacheCapacity   int
	maxRequestBytes int64
}

type selenaHotSwapRequest struct {
	Material string   `json:"material"`
	Source   string   `json:"source"`
	Targets  []string `json:"targets,omitempty"`
}

type selenaHotSwapResponse struct {
	OK         bool    `json:"ok"`
	Material   string  `json:"material"`
	SHA256     string  `json:"sha256"`
	CacheHit   bool    `json:"cacheHit"`
	LatencyMs  float64 `json:"latencyMs"`
	Sub16ms    bool    `json:"sub16ms"`
	WGSLBytes  int     `json:"wgslBytes"`
	MetalBytes int     `json:"metalBytes"`
	Error      string  `json:"error,omitempty"`
}

type selenaHotSwapCacheEntry struct {
	key      string
	response selenaHotSwapResponse
}

// NewSelenaHotSwapHandler returns an HTTP handler for POST
// /api/studio/selena/hotswap. Unchanged material/source/target variants use a
// bounded LRU cache and return immediately without recompiling.
func NewSelenaHotSwapHandler(opts ...SelenaHotSwapOption) *SelenaHotSwapHandler {
	handler := &SelenaHotSwapHandler{
		cache:           make(map[string]*list.Element),
		lru:             list.New(),
		cacheCapacity:   defaultSelenaHotSwapCache,
		maxRequestBytes: defaultSelenaHotSwapBodyMax,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(handler)
		}
	}
	if handler.cacheCapacity < 0 {
		handler.cacheCapacity = 0
	}
	return handler
}

func (h *SelenaHotSwapHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	setDevNoCache(w.Header())
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if r.URL.Path != SelenaHotSwapPath {
		h.writeResponse(w, http.StatusNotFound, selenaHotSwapResponse{Error: "hot-swap endpoint not found"})
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		h.writeResponse(w, http.StatusMethodNotAllowed, selenaHotSwapResponse{Error: "method not allowed"})
		return
	}
	if rejectForeignDevWrite(w, r) {
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, h.maxRequestBytes+1))
	if err != nil {
		h.writeResponse(w, http.StatusBadRequest, selenaHotSwapResponse{Error: "failed to read Selena hot-swap request"})
		return
	}
	if int64(len(body)) > h.maxRequestBytes {
		h.writeResponse(w, http.StatusRequestEntityTooLarge, selenaHotSwapResponse{Error: "Selena hot-swap request exceeds body size limit"})
		return
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	var request selenaHotSwapRequest
	if err := decoder.Decode(&request); err != nil {
		h.writeResponse(w, http.StatusBadRequest, selenaHotSwapResponse{Error: "invalid Selena hot-swap JSON: " + err.Error()})
		return
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		h.writeResponse(w, http.StatusBadRequest, selenaHotSwapResponse{Error: "expected a single Selena hot-swap JSON object"})
		return
	}
	request.Material = strings.TrimSpace(request.Material)
	if request.Material == "" {
		h.writeResponse(w, http.StatusBadRequest, selenaHotSwapResponse{Error: "material is required"})
		return
	}
	if strings.TrimSpace(request.Source) == "" {
		h.writeResponse(w, http.StatusBadRequest, selenaHotSwapResponse{Material: request.Material, Error: "source is required"})
		return
	}

	targets, targetNames, err := normalizeSelenaHotSwapTargets(request.Targets)
	if err != nil {
		h.writeResponse(w, http.StatusBadRequest, selenaHotSwapResponse{Material: request.Material, Error: err.Error()})
		return
	}
	source := []byte(request.Source)
	sum := sha256.Sum256(source)
	sha := hex.EncodeToString(sum[:])
	key := sha + "\x00" + request.Material + "\x00" + strings.Join(targetNames, ",")
	if cached, ok := h.cached(key); ok {
		cached.CacheHit = true
		cached.LatencyMs = 0
		cached.Sub16ms = true
		h.writeResponse(w, hotSwapStatus(cached), cached)
		return
	}

	// Serialize compiler access and recheck after acquiring the gate: this keeps
	// concurrent requests for the same source from compiling duplicate artifacts.
	h.compileMu.Lock()
	if cached, ok := h.cached(key); ok {
		h.compileMu.Unlock()
		cached.CacheHit = true
		cached.LatencyMs = 0
		cached.Sub16ms = true
		h.writeResponse(w, hotSwapStatus(cached), cached)
		return
	}
	started := time.Now()
	response := compileSelenaHotSwap(request.Material, source, sha, targets)
	response.LatencyMs = float64(time.Since(started).Nanoseconds()) / 1e6
	response.Sub16ms = response.LatencyMs < 16
	h.store(key, response)
	h.compileMu.Unlock()
	h.writeResponse(w, hotSwapStatus(response), response)
}

func (h *SelenaHotSwapHandler) writeResponse(w http.ResponseWriter, status int, response selenaHotSwapResponse) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(response)
}

func hotSwapStatus(response selenaHotSwapResponse) int {
	if !response.OK && response.Error != "" {
		return http.StatusUnprocessableEntity
	}
	return http.StatusOK
}

func (h *SelenaHotSwapHandler) cached(key string) (selenaHotSwapResponse, bool) {
	h.cacheMu.Lock()
	defer h.cacheMu.Unlock()
	if h.cache == nil {
		return selenaHotSwapResponse{}, false
	}
	element, ok := h.cache[key]
	if !ok {
		return selenaHotSwapResponse{}, false
	}
	h.lru.MoveToFront(element)
	return element.Value.(*selenaHotSwapCacheEntry).response, true
}

func (h *SelenaHotSwapHandler) store(key string, response selenaHotSwapResponse) {
	if h.cacheCapacity <= 0 {
		return
	}
	h.cacheMu.Lock()
	defer h.cacheMu.Unlock()
	if element, ok := h.cache[key]; ok {
		element.Value.(*selenaHotSwapCacheEntry).response = response
		h.lru.MoveToFront(element)
		return
	}
	if h.cache == nil {
		h.cache = make(map[string]*list.Element)
		h.lru = list.New()
	}
	element := h.lru.PushFront(&selenaHotSwapCacheEntry{key: key, response: response})
	h.cache[key] = element
	for h.lru.Len() > h.cacheCapacity {
		oldest := h.lru.Back()
		if oldest == nil {
			break
		}
		delete(h.cache, oldest.Value.(*selenaHotSwapCacheEntry).key)
		h.lru.Remove(oldest)
	}
}

func normalizeSelenaHotSwapTargets(requested []string) ([]selena.Target, []string, error) {
	if len(requested) == 0 {
		requested = []string{"wgsl", "metal"}
	}
	selected := make(map[selena.Target]bool)
	for _, value := range requested {
		switch strings.ToLower(strings.TrimSpace(value)) {
		case "wgsl", "webgpu":
			selected[selena.TargetWGSL] = true
		case "metal", "msl":
			selected[selena.TargetMetal] = true
		case "gles", "glsl":
			selected[selena.TargetGLES] = true
		case "all":
			selected[selena.TargetWGSL], selected[selena.TargetGLES], selected[selena.TargetMetal] = true, true, true
		default:
			return nil, nil, errors.New("unsupported target " + value + "; expected wgsl, metal, gles, or all")
		}
	}
	ordered := make([]selena.Target, 0, len(selected))
	for _, target := range []selena.Target{selena.TargetWGSL, selena.TargetGLES, selena.TargetMetal} {
		if selected[target] {
			ordered = append(ordered, target)
		}
	}
	names := make([]string, len(ordered))
	for i, target := range ordered {
		names[i] = string(target)
	}
	return ordered, names, nil
}

func compileSelenaHotSwap(material string, source []byte, sha string, targets []selena.Target) selenaHotSwapResponse {
	response := selenaHotSwapResponse{Material: material, SHA256: sha}
	compiled, err := selena.Compile(source, selena.CompileOptions{Material: material, Targets: targets})
	if err != nil {
		response.Error = err.Error()
		return response
	}
	for _, artifact := range compiled.Artifacts {
		artifactSource := artifact.Source
		if artifactSource == "" {
			artifactSource = artifact.Fragment
		}
		switch artifact.Target {
		case selena.TargetWGSL:
			response.WGSLBytes = len([]byte(artifactSource))
		case selena.TargetMetal:
			response.MetalBytes = len([]byte(artifactSource))
		}
	}
	response.OK = true
	return response
}

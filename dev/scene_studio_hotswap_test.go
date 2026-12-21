package dev

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

const hotSwapValidSelena = `// Test material for live compiler hot-swap.
material Glow {
    context {
        sunDir   : vec3
        sunColor : vec3
        ambient  : vec3
    }
    param baseColor : color = rgb(0.8, 0.5, 0.3)
    param gain      : float = 1.0

    surface(geo) -> color {
        let n = normalize(geo.worldNormal)
        return baseColor * gain * (ambient + sunColor * max(dot(n, sunDir), 0.0))
    }
}`

func doSelenaHotSwap(t testing.TB, handler http.Handler, material, source string) (selenaHotSwapResponse, int) {
	t.Helper()
	payload, err := json.Marshal(map[string]any{"material": material, "source": source})
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, SelenaHotSwapPath, bytes.NewReader(payload))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	var decoded selenaHotSwapResponse
	if err := json.Unmarshal(response.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode status %d response %q: %v", response.Code, response.Body.String(), err)
	}
	return decoded, response.Code
}

func TestSelenaHotSwapColdCompileAndWarmHashCache(t *testing.T) {
	handler := NewSelenaHotSwapHandler()
	cold, status := doSelenaHotSwap(t, handler, "Glow", hotSwapValidSelena)
	if status != http.StatusOK || !cold.OK {
		t.Fatalf("cold compile status=%d response=%+v", status, cold)
	}
	if len(cold.SHA256) != 64 || cold.CacheHit || cold.WGSLBytes == 0 || cold.MetalBytes == 0 {
		t.Fatalf("cold compile missing artifacts/hash: %+v", cold)
	}
	if cold.Sub16ms != (cold.LatencyMs < 16) {
		t.Fatalf("sub16ms does not describe measured latency: %+v", cold)
	}
	warm, status := doSelenaHotSwap(t, handler, "Glow", hotSwapValidSelena)
	if status != http.StatusOK || !warm.OK || !warm.CacheHit || warm.LatencyMs >= 1 {
		t.Fatalf("warm cache response status=%d response=%+v", status, warm)
	}
	if warm.SHA256 != cold.SHA256 || warm.WGSLBytes != cold.WGSLBytes || warm.MetalBytes != cold.MetalBytes {
		t.Fatalf("warm response differs from cached compile: cold=%+v warm=%+v", cold, warm)
	}
}

func TestSelenaHotSwapCompilerErrorDiagnostic(t *testing.T) {
	response, status := doSelenaHotSwap(t, NewSelenaHotSwapHandler(), "Broken", "material Broken {")
	if status != http.StatusUnprocessableEntity || response.OK || response.Error == "" {
		t.Fatalf("expected parse diagnostic, status=%d response=%+v", status, response)
	}
	if response.Material != "Broken" || len(response.SHA256) != 64 {
		t.Fatalf("error response omitted request identity: %+v", response)
	}
}

func TestSelenaHotSwapRequestBodyLimit(t *testing.T) {
	handler := NewSelenaHotSwapHandler(WithSelenaHotSwapMaxRequestBytes(32))
	request := httptest.NewRequest(http.MethodPost, SelenaHotSwapPath, strings.NewReader(strings.Repeat("x", 33)))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body status=%d: %s", response.Code, response.Body)
	}
	var decoded selenaHotSwapResponse
	if err := json.Unmarshal(response.Body.Bytes(), &decoded); err != nil || !strings.Contains(decoded.Error, "size limit") {
		t.Fatalf("oversized body diagnostic=%+v err=%v", decoded, err)
	}
}

func TestSelenaHotSwapLRUEviction(t *testing.T) {
	handler := NewSelenaHotSwapHandler(WithSelenaHotSwapCacheCapacity(2))
	variantB := strings.Replace(hotSwapValidSelena, "0.8, 0.5, 0.3", "0.6, 0.5, 0.3", 1)
	variantC := strings.Replace(hotSwapValidSelena, "0.8, 0.5, 0.3", "0.4, 0.5, 0.3", 1)
	for _, source := range []string{hotSwapValidSelena, variantB} {
		if response, status := doSelenaHotSwap(t, handler, "Glow", source); status != http.StatusOK || !response.OK || response.CacheHit {
			t.Fatalf("initial compile status=%d response=%+v", status, response)
		}
	}
	if response, status := doSelenaHotSwap(t, handler, "Glow", hotSwapValidSelena); status != http.StatusOK || !response.CacheHit {
		t.Fatalf("access should promote A to most-recent: status=%d response=%+v", status, response)
	}
	if response, status := doSelenaHotSwap(t, handler, "Glow", variantC); status != http.StatusOK || !response.OK || response.CacheHit {
		t.Fatalf("compile C should evict least-recent B: status=%d response=%+v", status, response)
	}
	if response, status := doSelenaHotSwap(t, handler, "Glow", hotSwapValidSelena); status != http.StatusOK || !response.CacheHit {
		t.Fatalf("most-recent A should remain cached: status=%d response=%+v", status, response)
	}
	if response, status := doSelenaHotSwap(t, handler, "Glow", variantB); status != http.StatusOK || !response.OK || response.CacheHit {
		t.Fatalf("least-recent B should have been evicted: status=%d response=%+v", status, response)
	}
}

func TestSelenaHotSwapConcurrentRequests(t *testing.T) {
	handler := NewSelenaHotSwapHandler()
	const count = 12
	var wait sync.WaitGroup
	var cacheMu sync.Mutex
	cacheMisses := 0
	errs := make(chan string, count)
	wait.Add(count)
	for i := 0; i < count; i++ {
		go func() {
			defer wait.Done()
			payload, _ := json.Marshal(map[string]string{"material": "Glow", "source": hotSwapValidSelena})
			request := httptest.NewRequest(http.MethodPost, SelenaHotSwapPath, bytes.NewReader(payload))
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			var decoded selenaHotSwapResponse
			if err := json.Unmarshal(response.Body.Bytes(), &decoded); err != nil {
				errs <- err.Error()
				return
			}
			if response.Code != http.StatusOK || !decoded.OK || len(decoded.SHA256) != 64 {
				errs <- response.Body.String()
			}
			if !decoded.CacheHit {
				cacheMu.Lock()
				cacheMisses++
				cacheMu.Unlock()
			}
		}()
	}
	wait.Wait()
	close(errs)
	for err := range errs {
		t.Errorf("concurrent hot-swap failed: %s", err)
	}
	if cacheMisses != 1 {
		t.Errorf("same-source concurrent requests compiled %d times; want one cold compile", cacheMisses)
	}
}

func BenchmarkSelenaHotSwapWarmHit(b *testing.B) {
	handler := NewSelenaHotSwapHandler()
	payload, err := json.Marshal(map[string]string{"material": "Glow", "source": hotSwapValidSelena})
	if err != nil {
		b.Fatal(err)
	}
	warm := func() *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, SelenaHotSwapPath, bytes.NewReader(payload))
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		return response
	}
	if response := warm(); response.Code != http.StatusOK {
		b.Fatalf("cold compile status=%d: %s", response.Code, response.Body)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		response := warm()
		if response.Code != http.StatusOK {
			b.Fatalf("warm request status=%d: %s", response.Code, response.Body)
		}
	}
}

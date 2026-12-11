//go:build !js || !wasm

package audio

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHTTPLoaderNonOKStatusErrors(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()
	if _, err := (HTTPLoader{}).Load(server.URL); err == nil {
		t.Fatal("expected a non-200 status to error")
	}
}

func TestHTTPLoaderRefusesOversizedResponse(t *testing.T) {
	old := maxEncodedClipBytes
	maxEncodedClipBytes = 16
	defer func() { maxEncodedClipBytes = old }()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		for i := 0; i < 4; i++ {
			_, _ = w.Write(make([]byte, 16))
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	defer server.Close()
	data, err := (HTTPLoader{}).Load(server.URL)
	if err == nil {
		t.Fatalf("Load accepted %d bytes over the limit", len(data))
	}
	wantServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("small"))
	}))
	defer wantServer.Close()
	data, err = (HTTPLoader{}).Load(wantServer.URL)
	if err != nil || string(data) != "small" {
		t.Fatalf("small response: data=%q err=%v", data, err)
	}
}

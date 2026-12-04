package voicerender

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/toolscript"
)

func TestBoothServesCompiledScripts(t *testing.T) {
	handler := (&Booth{}).Handler()
	for _, script := range []struct{ path, source, name string }{
		{"/booth.js", string(boothJS), "booth.ts"},
		{"/recorder-worklet.js", string(boothWorklet), "recorder-worklet.ts"},
	} {
		t.Run(script.path, func(t *testing.T) {
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, script.path, nil))
			if response.Code != http.StatusOK || !strings.HasPrefix(response.Header().Get("Content-Type"), "text/javascript") {
				t.Fatalf("script response: status=%d headers=%v", response.Code, response.Header())
			}
			if want := toolscript.Compile(script.source, script.name); response.Body.String() != want {
				t.Fatal("script route did not serve the compiled TypeScript")
			}
		})
	}
}

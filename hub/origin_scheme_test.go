package hub

import (
	"net/http/httptest"
	"testing"
)

func TestDefaultWebSocketOriginMatchesTransport(t *testing.T) {
	for _, tc := range []struct {
		name    string
		request string
		origin  string
		want    bool
	}{
		{name: "https matches https", request: "https://game.example:8443/ws", origin: "https://game.example:8443", want: true},
		{name: "https rejects http downgrade", request: "https://game.example:8443/ws", origin: "http://game.example:8443", want: false},
		{name: "http matches http", request: "http://game.example:8443/ws", origin: "http://game.example:8443", want: true},
		{name: "http behind tls proxy allows https", request: "http://game.example:8443/ws", origin: "https://game.example:8443", want: true},
		{name: "http rejects foreign host", request: "http://game.example:8443/ws", origin: "https://evil.example", want: false},
		{name: "https rejects foreign host", request: "https://game.example:8443/ws", origin: "https://evil.example", want: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", tc.request, nil)
			if !sameOrigin(r, false) || sameOrigin(r, true) {
				t.Fatal("missing origin policy changed")
			}
			r.Header.Set("Origin", tc.origin)
			r.Header.Set("X-Forwarded-Proto", "https")
			if got := sameOrigin(r, true); got != tc.want {
				t.Errorf("sameOrigin(%s, origin=%s) = %v, want %v", tc.request, tc.origin, got, tc.want)
			}
		})
	}
}

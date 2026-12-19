package hub

import (
	"net/http/httptest"
	"testing"
)

func TestDefaultWebSocketOriginMatchesTransport(t *testing.T) {
	for _, request := range []string{"http://", "https://"} {
		r := httptest.NewRequest("GET", request+"game.example:8443/ws", nil)
		if !sameOrigin(r, false) || sameOrigin(r, true) {
			t.Fatal("missing origin policy changed")
		}
		for _, origin := range []string{"http://", "https://"} {
			r.Header.Set("Origin", origin+r.Host)
			r.Header.Set("X-Forwarded-Proto", "https")
			if sameOrigin(r, true) != (request == origin) {
				t.Errorf("transport %s, origin %s", request, origin)
			}
		}
	}
}

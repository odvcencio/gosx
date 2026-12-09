package browser_test

import (
	"testing"

	"m31labs.dev/gosx/client/browser"
)

func TestLocationWebSocketURL(t *testing.T) {
	httpLoc := browser.Location{Protocol: "http:", Host: "127.0.0.1:8080"}
	if got := httpLoc.WebSocketURL("/room/events?project=p1"); got != "ws://127.0.0.1:8080/room/events?project=p1" {
		t.Fatalf("got %q", got)
	}
	httpsLoc := browser.Location{Protocol: "https:", Host: "studio.example.com"}
	if got := httpsLoc.WebSocketURL("hosted/events"); got != "wss://studio.example.com/hosted/events" {
		t.Fatalf("got %q", got)
	}
	if got := httpsLoc.WebSocketURL("wss://custom.example.com/ws"); got != "wss://custom.example.com/ws" {
		t.Fatalf("got %q", got)
	}
}

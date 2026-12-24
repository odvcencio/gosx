package server

import (
	"bytes"
	"log"
	"os"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

type refusalError struct{}

func (refusalError) Error() string         { return "compile /srv/app/card.gsx: refused" }
func (refusalError) PublicMessage() string { return "The server could not finish this section." }

func TestStreamHidesRefusalTextAndLogsIt(t *testing.T) {
	for _, dev := range []string{"", "1"} {
		t.Setenv("GOSX_DEV", dev)
		var logs bytes.Buffer
		log.SetOutput(&logs)
		html := resolveDeferred(deferredBlock{resolve: func() (gosx.Node, error) { return gosx.Node{}, refusalError{} }}, nil).html
		log.SetOutput(os.Stderr)
		if got, want := strings.Contains(html, "/srv/app"), dev == "1"; got != want {
			t.Fatalf("GOSX_DEV=%q html=%s", dev, html)
		}
		if !strings.Contains(logs.String(), "/srv/app/card.gsx") {
			t.Fatalf("GOSX_DEV=%q log=%q", dev, logs.String())
		}
	}
}

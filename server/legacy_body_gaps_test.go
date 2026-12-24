package server

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

type wordedRefusal struct{ path string }

func (e wordedRefusal) Error() string       { return "compile " + e.path + ": refused" }
func (wordedRefusal) PublicMessage() string { return "This part is not available." }

// A streamed section that fails shows the public message of a PublicError, the
// text of any other error, and a fixed text for an error without any. The log
// gets the error's own text. Development shows the error's text.
func TestWhatAFailedStreamSectionShowsAndLogs(t *testing.T) {
	const fallback = "The server could not finish this section."
	for name, tc := range map[string]struct {
		err         error
		prod, debug string
		logged      string
	}{
		"public":         {wordedRefusal{"card.gsx"}, "This part is not available.", "compile card.gsx: refused", "compile card.gsx: refused"},
		"wrapped public": {fmt.Errorf("load: %w", wordedRefusal{"card.gsx"}), "This part is not available.", "load: compile card.gsx: refused", "load: compile card.gsx: refused"},
		"ordinary":       {errors.New("quota reached"), "quota reached", "quota reached", "quota reached"},
		"without text":   {errors.New(""), fallback, fallback, "deferred section error"},
	} {
		for dev, want := range map[string]string{"": tc.prod, "1": tc.debug} {
			t.Run(name+" dev="+dev, func(t *testing.T) {
				t.Setenv("GOSX_ENV", "")
				t.Setenv("GOSX_DEV", dev)
				var logs bytes.Buffer
				log.SetOutput(&logs)
				defer log.SetOutput(os.Stderr)
				got := resolveDeferred(deferredBlock{resolve: func() (gosx.Node, error) { return gosx.Node{}, tc.err }}, nil).html
				if want := `<div data-gosx-stream-error="true">` + want + `</div>`; got != want {
					t.Errorf("html = %q, want %q", got, want)
				}
				if !strings.Contains(logs.String(), tc.logged) {
					t.Errorf("log = %q, want %q", logs.String(), tc.logged)
				}
			})
		}
	}
}

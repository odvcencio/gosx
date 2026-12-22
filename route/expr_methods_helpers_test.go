package route

import (
	"bytes"
	"errors"
	"log"
	"os"
	"testing"
)

func asRenderError(err error, target **RenderError) bool { return errors.As(err, target) }

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	buf := new(bytes.Buffer)
	log.SetOutput(buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	return buf
}

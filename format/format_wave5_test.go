package format

import "testing"

func TestSourceRejectsSyntaxErrorsWithoutPanic(t *testing.T) {
	malformed := []string{
		"package p\n\ncomponent Broken() {\n\treturn <>\n}\n",
		"package p\n\ncomponent Broken() {\n\treturn <div><span></div>\n}\n",
	}
	for _, src := range malformed {
		if _, err := Source([]byte(src)); err == nil {
			t.Fatalf("expected error for malformed source %q", src)
		}
	}
}

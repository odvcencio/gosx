package imageformat

import (
	"strings"
	"testing"
)

func TestValidateProducible(t *testing.T) {
	for _, format := range []string{"", "  ", "jpg", "JPEG", " png ", "gif"} {
		if err := ValidateProducible(format); err != nil {
			t.Errorf("ValidateProducible(%q) = %v, want no error", format, err)
		}
	}
	for format, want := range map[string]string{"webp": "no built-in WebP encoder", "avif": "not a producible output format"} {
		if err := ValidateProducible(format); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("ValidateProducible(%q) = %v, want an error with %q", format, err, want)
		}
	}
}

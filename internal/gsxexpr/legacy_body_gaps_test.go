package gsxexpr_test

import (
	"testing"

	"m31labs.dev/gosx/internal/gsxexpr"
)

// An import without an alias is named by the last part of its path, less the
// usual version and "go" decorations. Nothing else is cut off.
func TestImportNameDropsOnlyTheUsualDecorations(t *testing.T) {
	for _, tc := range []struct{ alias, path, want string }{
		{"other", "example.test/auth/v2", "other"},
		{".", "example.test/auth", "."},
		{"_", "example.test/auth", "_"},
		{"", "strings", "strings"},
		{"", "example.test/auth", "auth"},
		{"", "example.test/auth/v2", "auth"},
		{"", "example.test/auth/v12", "auth"},
		{"", "gopkg.in/auth.v3", "auth"},
		{"", "example.test/go-auth", "auth"},
		{"", "example.test/auth-go", "auth"},
		{"", "example.test/go-auth/v2", "auth"},
		// Not a version.
		{"", "v2", "v2"},
		{"", "example.test/s3", "s3"},
		{"", "example.test/vault", "vault"},
		{"", "example.test/auth/v", "v"},
		{"", "example.test/auth/vNext", "vNext"},
		{"", "example.test/data.json", "data.json"},
	} {
		if got := gsxexpr.ImportName(tc.alias, tc.path); got != tc.want {
			t.Errorf("ImportName(%q, %q) = %q, want %q", tc.alias, tc.path, got, tc.want)
		}
	}
}

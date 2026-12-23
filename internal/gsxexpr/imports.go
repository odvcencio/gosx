package gsxexpr

import (
	"path"
	"strings"
)

// ImportName is the name that an import binds in its file. Without an alias it
// is taken from the last part of the path, less the usual version and "go"
// decorations, because the package itself is not loaded: "auth" for x/auth/v2,
// x/auth.v3, x/go-auth and x/auth-go.
func ImportName(alias, importPath string) string {
	if alias != "" {
		return alias
	}
	dir, name := path.Split(importPath)
	if isVersion(name) && dir != "" {
		name = path.Base(dir)
	}
	if base, version, _ := strings.Cut(name, "."); isVersion(version) {
		name = base
	}
	return strings.TrimSuffix(strings.TrimPrefix(name, "go-"), "-go")
}

func isVersion(s string) bool {
	return len(s) > 1 && s[0] == 'v' && strings.Trim(s[1:], "0123456789") == ""
}

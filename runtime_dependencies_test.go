package gosx_test

import (
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
)

// Count only packages selected for a consumer build. An optional dependency in
// go.mod or one pulled in by a test is not part of this closure.
func TestRuntimeDependencyBoundaries(t *testing.T) {
	const server = "github.com/andybalholm/brotli github.com/odvcencio/gotreesitter github.com/rivo/uniseg golang.org/x/image golang.org/x/net"
	const deterministic = "./engine ./netplay ./det ./physics"
	for _, tc := range []struct {
		name, packages, allowed string
		wasm                    bool
	}{
		{"root", ".", "github.com/andybalholm/brotli github.com/odvcencio/gotreesitter golang.org/x/net", false},
		{"action", "./action", "golang.org/x/net", false},
		{"server", "./server", server, false},
		{"routes", "./route", server + " github.com/evanw/esbuild golang.org/x/sys m31labs.dev/prism m31labs.dev/selena", false},
		{"game", "./game", "github.com/odvcencio/gotreesitter m31labs.dev/prism m31labs.dev/selena", false},
		{"sim", "./sim", "github.com/gorilla/websocket m31labs.dev/turboquant", false},
		{"deterministic", deterministic, "", false},
		{"wasm", "./netplay ./det ./physics", "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			args := []string{"list", "-deps", "-f", "{{with .Module}}{{if not .Main}}{{.Path}}{{end}}{{end}}"}
			cmd := exec.Command("go", append(args, strings.Fields(tc.packages)...)...)
			cmd.Env = append(os.Environ(), "GOWORK=off")
			if tc.wasm {
				cmd.Env = append(cmd.Env, "GOOS=js", "GOARCH=wasm")
			}
			out, err := cmd.Output()
			if err != nil {
				if e, ok := err.(*exec.ExitError); ok {
					t.Log(string(e.Stderr))
				}
				t.Fatal(err)
			}
			allowed := strings.Fields(tc.allowed)
			modules := strings.Fields(string(out))
			slices.Sort(modules)
			for _, m := range slices.Compact(modules) {
				if !slices.Contains(allowed, m) {
					t.Errorf("%s imports external module %s outside the boundary in MODULES.md", tc.packages, m)
				}
			}
		})
	}
}

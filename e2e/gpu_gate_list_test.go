//go:build e2e

package e2e

import (
	"bufio"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"sort"
	"strings"
	"testing"
)

// gpuGateListFile names the tests `make gpu-gate` runs, one per line.
const gpuGateListFile = "gpu_gate_tests.txt"

// gpuGateSeeds are the helpers that skip, or change behaviour, when no GPU
// runner is present. A function that calls one, directly or through another
// function in this package, is a GPU test.
var gpuGateSeeds = []string{"skipNoGPU", "requireRenderGPU", "requireGPUBrowser", "gpuRunnerAvailable", "waterRequireWebGPU"}

func readGPUGateList(t *testing.T) (list, run map[string]bool) {
	t.Helper()
	file, err := os.Open(gpuGateListFile)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	list, run = map[string]bool{}, map[string]bool{}
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		// "!Name reason" records a GPU-dependent test that the gate reviewed and does not run.
		if strings.HasPrefix(line, "!") {
			name, _, _ := strings.Cut(strings.TrimPrefix(line, "!"), " ")
			list[name] = true
			continue
		}
		list[line] = true
		run[line] = true
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	return list, run
}

// gpuTestsInPackage returns the Test functions that depend on a GPU runner and
// every Test function, found by reading this package's source.
func gpuTestsInPackage(t *testing.T) (gpu, all map[string]bool) {
	t.Helper()
	fset := token.NewFileSet()
	pkgs, err := parser.ParseDir(fset, ".", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	calls := map[string]map[string]bool{}
	for _, pkg := range pkgs {
		for _, file := range pkg.Files {
			for _, decl := range file.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Body == nil || fn.Recv != nil {
					continue
				}
				callees := map[string]bool{}
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					if call, ok := n.(*ast.CallExpr); ok {
						if id, ok := call.Fun.(*ast.Ident); ok {
							callees[id.Name] = true
						}
					}
					return true
				})
				calls[fn.Name.Name] = callees
			}
		}
	}
	tainted := map[string]bool{}
	for _, seed := range gpuGateSeeds {
		tainted[seed] = true
	}
	for changed := true; changed; {
		changed = false
		for name, callees := range calls {
			if tainted[name] {
				continue
			}
			for callee := range callees {
				if tainted[callee] {
					tainted[name] = true
					changed = true
					break
				}
			}
		}
	}
	gpu, all = map[string]bool{}, map[string]bool{}
	for name := range calls {
		if strings.HasPrefix(name, "Test") {
			all[name] = true
			if tainted[name] {
				gpu[name] = true
			}
		}
	}
	return gpu, all
}

// TestGPUGateListNamesEveryGPUTest keeps gpu_gate_tests.txt honest: a test that
// skips without a GPU must be in the list, as a test to run or as a reviewed
// exclusion ("!Name reason"), or it would run on no runner; a listed name must
// still exist.
func TestGPUGateListNamesEveryGPUTest(t *testing.T) {
	list, _ := readGPUGateList(t)
	gpu, all := gpuTestsInPackage(t)
	var missing, stale []string
	for name := range gpu {
		if !list[name] {
			missing = append(missing, name)
		}
	}
	for name := range list {
		if !all[name] {
			stale = append(stale, name)
		}
	}
	sort.Strings(missing)
	sort.Strings(stale)
	if len(missing) > 0 {
		t.Errorf("tests that need a GPU but are not in %s: %v", gpuGateListFile, missing)
	}
	if len(stale) > 0 {
		t.Errorf("%s names tests that do not exist: %v", gpuGateListFile, stale)
	}
}

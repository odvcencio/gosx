package runtimebundle

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestElioShaderPackingPreservesSharedBytes(t *testing.T) {
	for _, kernel := range elioKernels {
		// Unpacked locals make this fail if the bundler ever rewrites the
		// shared payload, even when today's generated shader is already packed.
		source := "const " + kernel.exportName + " = `@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) invocation: vec3<u32>) { let recordIndex = invocation.x; }`;\n"
		if packed := packBuiltinWGSL(source); packed != source {
			t.Errorf("%s was rewritten by the browser shader packer", kernel.name)
		}
	}
}

func TestElioKernelSourceCoverage(t *testing.T) {
	dir := shippedClientJS(t)
	sources, err := filepath.Glob(filepath.Join(dir, "../runtime/scene3d/kernels/*.elio"))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{}
	for _, kernel := range elioKernels {
		want[kernel.name+".elio"] = true
	}
	for _, source := range sources {
		name := filepath.Base(source)
		if !want[name] {
			t.Errorf("%s has no browser/native generation entry", name)
		}
		delete(want, name)
	}
	for name := range want {
		t.Errorf("missing Elio source %s", name)
	}
}

func TestElioKernelCheckRejectsStaleArtifactsAndSource(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "client/js")
	for _, rel := range []string{"client/js/bootstrap-src", "client/runtime/scene3d/kernels", "render/bundle"} {
		if err := os.MkdirAll(filepath.Join(root, rel), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	entry := output{name: "kernels.js"}
	var artifacts []string
	for _, kernel := range elioKernels {
		source := "../runtime/scene3d/kernels/" + kernel.name + ".elio"
		data, err := os.ReadFile(filepath.Join(shippedClientJS(t), source))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, source), data, 0o644); err != nil {
			t.Fatal(err)
		}
		entry.sources = append(entry.sources, sourceFile("../runtime/scene3d/"+kernel.browserFile))
		artifacts = append(artifacts, "client/runtime/scene3d/"+kernel.browserFile, "render/bundle/"+kernel.name+".wgsl")
	}
	useOutputs(t, entry)
	if err := runTool(t, "--dir", dir); err != nil {
		t.Fatal(err)
	}
	if err := runTool(t, "--dir", dir, "--check"); err != nil {
		t.Fatal(err)
	}
	for _, artifact := range artifacts {
		t.Run(artifact, func(t *testing.T) {
			path := filepath.Join(root, artifact)
			original, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			for _, missing := range []bool{false, true} {
				if missing {
					err = os.Remove(path)
				} else {
					err = os.WriteFile(path, []byte("// stale\n"), 0o644)
				}
				if err != nil {
					t.Fatal(err)
				}
				err = runTool(t, "--dir", dir, "--check")
				if err == nil || !strings.Contains(err.Error(), "stale Elio kernel "+path) {
					t.Fatalf("--check accepted stale/missing %s: %v", artifact, err)
				}
				if missing {
					if _, err := os.Stat(path); !os.IsNotExist(err) {
						t.Fatal("--check wrote a missing artifact")
					}
				} else if data, _ := os.ReadFile(path); string(data) != "// stale\n" {
					t.Fatal("--check rewrote a stale artifact")
				}
				if err := os.WriteFile(path, original, 0o644); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
	path := filepath.Join(root, "client/runtime/scene3d/kernels/instanced-cull.elio")
	source, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	changed := strings.Replace(string(source), "@workgroup(64)", "@workgroup(32)", 1)
	if err := os.WriteFile(path, []byte(changed), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := runTool(t, "--dir", dir, "--check"); err == nil || !strings.Contains(err.Error(), "stale Elio kernel") {
		t.Fatalf("--check accepted changed Elio source: %v", err)
	}
	if err := runTool(t, "--dir", dir); err != nil {
		t.Fatal(err)
	}
	if err := runTool(t, "--dir", dir, "--check"); err != nil {
		t.Fatal(err)
	}
}

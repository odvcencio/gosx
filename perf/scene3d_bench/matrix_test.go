package scene3d_bench

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestBrowserMatrixArgvAndDecode(t *testing.T) {
	dir := t.TempDir()
	record := filepath.Join(dir, "args")

	// Fake Node records argv and writes a report with the runner's actual schema.
	payload := `{"version":1,"versions":{"gosx":"rev"},"width":800,"height":600,"warmup":12,"frames":34,"repeats":2,"modes":["presented"],"backends":["webgpu"],"trials":[` +
		`{"engine":"gosx","backend":"webgpu","workload":"1k-unique-meshes","width":800,"height":600,"warmup":12,"frames":34,"mode":"presented","round":0,"status":"ok","version":"rev","device":"fixture","selectedBackend":"webgpu","fixtureHash":"mesh"},` +
		`{"engine":"gosx","backend":"webgpu","workload":"1k-unique-meshes","width":800,"height":600,"warmup":12,"frames":34,"mode":"presented","round":1,"status":"ok","version":"rev","device":"fixture","selectedBackend":"webgpu","fixtureHash":"mesh"}]}`
	out := filepath.Join(dir, "output")
	fake := filepath.Join(dir, "fake-node")
	body := `#!/bin/sh
printf '%s\n' "$@" > ` + record + `
mkdir -p ` + out + `
printf '%s' '` + payload + `' > ` + filepath.Join(out, "report.json") + `
`
	if err := os.WriteFile(fake, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
	report, err := RunBrowserMatrix(context.Background(), BrowserMatrixConfig{NodePath: fake, RunnerPath: "runner.mjs", OutputPath: out, Engines: []string{"gosx"}, Cases: []string{"1k-unique-meshes"}, Modes: []string{"presented"}, Backends: []string{"webgpu"}, Trials: 2, Width: 800, Height: 600, Warmup: 12, Frames: 34})
	if err != nil {
		t.Fatal(err)
	}
	if report.Trials[0].Engine != "gosx" || len(report.Trials) != 2 {
		t.Fatalf("decoded report: %+v", report)
	}
	got, err := os.ReadFile(record)
	if err != nil {
		t.Fatal(err)
	}
	args := strings.Split(strings.TrimSpace(string(got)), "\n")
	want := []string{filepath.Clean("runner.mjs"), "--out=" + out, "--engines=gosx", "--cases=1k-unique-meshes", "--modes=presented", "--backends=webgpu", "--width=800", "--height=600", "--warmup=12", "--frames=34", "--trials=2", "--soak-seconds=0"}
	// Runner paths are absolute by contract.
	want[0], _ = filepath.Abs(want[0])
	if _, err := RunBrowserMatrix(context.Background(), BrowserMatrixConfig{OutputPath: out}); err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("accepted stale results: %v", err)
	}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("argv mismatch\ngot  %#v\nwant %#v", args, want)
	}
}

func TestBrowserMatrixRejectsOptionsAndMissingReport(t *testing.T) {
	if _, err := RunBrowserMatrix(context.Background(), BrowserMatrixConfig{Engines: []string{"gosx", "gosx"}}); err == nil {
		t.Fatal("duplicate engine accepted")
	}
	if _, err := RunBrowserMatrix(context.Background(), BrowserMatrixConfig{Width: 9000}); err == nil {
		t.Fatal("invalid width accepted")
	}
	dir := t.TempDir()
	node := filepath.Join(dir, "node")
	if err := os.WriteFile(node, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	_, err := RunBrowserMatrix(context.Background(), BrowserMatrixConfig{NodePath: node, RunnerPath: "runner.mjs", OutputPath: filepath.Join(dir, "out"), Engines: []string{"gosx"}, Cases: []string{"cold-start-first-frame"}, Modes: []string{"uncapped"}, Backends: []string{"webgpu"}})
	if err == nil || !strings.Contains(err.Error(), "report") {
		t.Fatalf("missing report error=%v", err)
	}
}

func TestBrowserMatrixContextCancellation(t *testing.T) {
	dir := t.TempDir()
	node := filepath.Join(dir, "node")
	if err := os.WriteFile(node, []byte("#!/bin/sh\nsleep 10\n"), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := RunBrowserMatrix(ctx, BrowserMatrixConfig{NodePath: node, RunnerPath: "runner.mjs", OutputPath: filepath.Join(dir, "out"), Engines: []string{"gosx"}, Cases: []string{"cold-start-first-frame"}, Modes: []string{"uncapped"}, Backends: []string{"webgpu"}})
	if err == nil {
		t.Fatal("canceled command succeeded")
	}
}

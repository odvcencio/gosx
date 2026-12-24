package main

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"m31labs.dev/gosx/perf/ouroboros"
)

func TestRuntimeBuildWorkersBoundCoverageAndErrors(t *testing.T) {
	for _, limit := range []int{1, 2, 8} {
		t.Run(string(rune('0'+limit)), func(t *testing.T) {
			previous := runtime.GOMAXPROCS(limit)
			defer runtime.GOMAXPROCS(previous)
			started := make(chan int, 5)
			release := make(chan struct{})
			var active, peak atomic.Int32
			var calls [5]atomic.Int32
			fault := errors.New("compiler fixture failed")
			tasks := make([]func() error, 5)
			for i := range tasks {
				tasks[i] = func() error {
					calls[i].Add(1)
					n := active.Add(1)
					for old := peak.Load(); n > old && !peak.CompareAndSwap(old, n); old = peak.Load() {
					}
					started <- i
					<-release
					active.Add(-1)
					if i == 2 {
						return fault
					}
					return nil
				}
			}
			done := make(chan []error, 1)
			go func() { done <- runRuntimeBuildTasks(tasks) }()
			for range min(limit, 5) {
				<-started
			}
			if limit < len(tasks) {
				select {
				case extra := <-started:
					t.Errorf("variant %d started while all %d workers were occupied", extra, limit)
				case <-time.After(20 * time.Millisecond):
				}
			}
			if got := active.Load(); got != int32(min(limit, 5)) {
				t.Errorf("active compilers=%d, want %d", got, min(limit, 5))
			}
			close(release)
			results := <-done
			if got := peak.Load(); got != int32(min(limit, 5)) {
				t.Errorf("peak compilers=%d, want %d", got, min(limit, 5))
			}
			for i, err := range results {
				if calls[i].Load() != 1 {
					t.Errorf("variant %d compiled %d times", i, calls[i].Load())
				}
				if (i == 2 && !errors.Is(err, fault)) || (i != 2 && err != nil) {
					t.Errorf("variant %d error=%v", i, err)
				}
			}
		})
	}
}

func TestRuntimeBuildWorkersEmpty(t *testing.T) {
	if result := runRuntimeBuildTasks(nil); len(result) != 0 {
		t.Fatalf("empty task results=%v", result)
	}
}

func TestBuildRuntimeCompilesVariantsSideBySide(t *testing.T) {
	defer saveRuntimeBuildHooks()()
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(len(runtimeBuildTargets())))
	repoRoot := t.TempDir()
	stubSuccessfulRuntimeBuild(t, repoRoot)

	// Each compile waits until all have started.
	var started atomic.Int32
	all := make(chan struct{})
	compile := runtimeBuildTinyGoWASM
	runtimeBuildTinyGoWASM = func(gosxRoot, workDir, outputPath, tinygoPath string, tags ...string) error {
		if int(started.Add(1)) == len(runtimeBuildTargets()) {
			close(all)
		}
		select {
		case <-all:
		case <-time.After(10 * time.Second):
			return errors.New("the variants do not compile side by side")
		}
		return compile(gosxRoot, workDir, outputPath, tinygoPath, tags...)
	}
	var written *ouroboros.RuntimeBuildEvidence
	runtimeWriteBuildEvidence = func(_ string, evidence *ouroboros.RuntimeBuildEvidence) error {
		written = evidence
		return nil
	}
	options := buildRuntimeOptions{OuroborosOut: filepath.Join(t.TempDir(), "evidence"), RepoRoot: repoRoot}
	if err := RunBuildRuntimeWithOptions(filepath.Join(t.TempDir(), "runtime"), options); err != nil {
		t.Fatal(err)
	}
	for i, target := range runtimeBuildTargets() {
		if i >= len(written.Variants) || written.Variants[i].ID != target.id || written.Variants[i].File != target.file {
			t.Fatalf("variant %d is not %s: %+v", i, target.id, written.Variants)
		}
	}
}

func TestBuildRuntimeReportsTheFirstFailedVariant(t *testing.T) {
	defer saveRuntimeBuildHooks()()
	repoRoot := t.TempDir()
	stubSuccessfulRuntimeBuild(t, repoRoot)
	fault := errors.New("compiler fixture failed")
	runtimeBuildTinyGoWASM = func(_, _, outputPath, _ string, _ ...string) error {
		if filepath.Base(outputPath) == "gosx-runtime-core.wasm" {
			return os.WriteFile(outputPath, []byte("wasm"), 0o644)
		}
		return fault
	}
	options := buildRuntimeOptions{OuroborosOut: filepath.Join(t.TempDir(), "evidence"), RepoRoot: repoRoot}
	outDir := filepath.Join(t.TempDir(), "runtime")
	err := RunBuildRuntimeWithOptions(outDir, options)
	if want := "build engine runtime with TinyGo: compiler fixture failed"; !errors.Is(err, fault) || err.Error() != want {
		t.Fatalf("error = %v, want %q", err, want)
	}
	if _, err := os.Stat(outDir); !os.IsNotExist(err) {
		t.Fatalf("failed build published its output: %v", err)
	}
}

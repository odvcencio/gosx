package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/dev"
	"m31labs.dev/gosx/env"
	"m31labs.dev/gosx/island/program"
)

const defaultDevListenAddr = ":3000"

type DevOptions struct {
	SceneInspector   bool
	DisableInspector bool
}

// RunDev stages local runtime assets, runs the target app on an internal port,
// and fronts it with the GoSX dev proxy for live reload.
func RunDev(dir string) error {
	return RunDevWithOptions(dir, DevOptions{})
}

// RunDevWithOptions stages local runtime assets, runs the target app on an
// internal port, and fronts it with the GoSX dev proxy for live reload.
func RunDevWithOptions(dir string, options DevOptions) error {
	stage := newDevStageLog(os.Stderr)
	absDir, err := canonicalExistingDir(dir)
	if err != nil {
		return fmt.Errorf("resolve %s: %w", dir, err)
	}
	discovery, err := collectProjectIslandDiscovery(absDir)
	if err != nil {
		return err
	}
	stage.done("discovered islands")
	if err := checkVersionSkew(absDir); err != nil {
		return err
	}

	isMain, err := isMainPackage(absDir)
	if err != nil {
		return fmt.Errorf("inspect package: %w", err)
	}
	if !isMain {
		return fmt.Errorf("gosx dev requires a runnable app directory (package main): %s", absDir)
	}
	if err := syncModulesPackage(absDir); err != nil {
		return err
	}
	if err := ensureModuleDependencies(absDir); err != nil {
		return err
	}
	stage.done("checked module dependencies")

	if err := env.LoadDir(absDir, ""); err != nil {
		return fmt.Errorf("load env: %w", err)
	}
	if err := checkStrictProject(context.Background(), absDir); err != nil {
		return fmt.Errorf("check strict components: %w", err)
	}
	if err := checkProjectRuntimeCompatibility(absDir); err != nil {
		return err
	}
	stage.done("checked strict components and runtime compatibility")
	if err := prepareDevAssetsWithPrograms(absDir, discovery.Programs); err != nil {
		return err
	}
	stage.done("staged assets (Selena artifacts, runtime wasm, runtime scripts)")

	internalPort, err := pickFreePort()
	if err != nil {
		return fmt.Errorf("pick internal port: %w", err)
	}
	internalBaseURL := fmt.Sprintf("http://127.0.0.1:%s", internalPort)

	inspectorDisabled := devInspectorDisabled(options)
	runner := &devRunner{dir: absDir, inspector: !inspectorDisabled}
	var startupErr error
	if err := runner.start(internalPort); err != nil {
		startupErr = err
	} else {
		stage.done("started the app with go run (compiles it on a cold cache)")
		if err := waitForAppReadyWithExit(internalBaseURL, 20*time.Second, runner.exitChan(), runner.stderrTail); err != nil {
			_ = runner.stop()
			startupErr = fmt.Errorf("wait for app ready: %w", err)
		} else {
			stage.done("app answered readiness")
		}
	}
	defer runner.stop()

	publicAddr := publicListenAddr()
	publicURL := displayListenURL(publicAddr)
	buildDir := filepath.Join(absDir, "build")
	var devServer *dev.Server
	devServer = &dev.Server{
		Dir:              absDir,
		BuildDir:         buildDir,
		WatchDirs:        discovery.WatchDirs,
		WatchFiles:       discovery.WatchFiles,
		WatchGoFiles:     discovery.WatchGoFiles,
		ProxyTarget:      internalBaseURL,
		SceneInspector:   options.SceneInspector,
		DisableInspector: inspectorDisabled,
		Logf: func(format string, args ...any) {
			fmt.Fprintf(os.Stderr, "gosx dev: "+format+"\n", args...)
		},
		PreflightChange: func(_ []string) error {
			return preflightChangedDevApp(context.Background(), absDir, runner)
		},
		OnChange: func() error {
			fmt.Fprintln(os.Stderr, "gosx dev: change detected, rebuilding assets and restarting app")
			if err := rebuildChangedDevApp(context.Background(), absDir, runner, internalPort, internalBaseURL); err != nil {
				return err
			}
			devServer.ClearBuildError()
			devServer.RecordBaselineGSX()
			return nil
		},
		RefreshWatchTargets: func() ([]string, []string, []string, error) {
			return collectProjectIslandWatchTargets(absDir)
		},
		SelenaChange: devSelenaChange(absDir),
	}
	devServer.RecordBaselineGSX()
	if startupErr != nil {
		devServer.ReportBuildError("build", startupErr)
		fmt.Fprintf(os.Stderr, "gosx dev: initial app start failed (keeping dev server alive for overlay & recovery): %v\n", startupErr)
	}

	serverErr := make(chan error, 1)
	go func() {
		serverErr <- devServer.ListenAndServe(publicAddr)
	}()

	fmt.Fprintf(os.Stderr, "gosx dev: staged assets in %s\n", buildDir)
	fmt.Fprintf(os.Stderr, "gosx dev: proxy %s -> %s\n", publicURL, internalBaseURL)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	select {
	case err := <-serverErr:
		if err != nil && err != http.ErrServerClosed {
			return err
		}
		return nil
	case <-sigCh:
		fmt.Fprintln(os.Stderr, "gosx dev: shutting down")
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := devServer.Shutdown(ctx); err != nil && err != http.ErrServerClosed {
			return err
		}
		return nil
	}
}

// devStageLog prints one line per start-up stage with the stage's duration and
// the total since gosx dev began. Cold starts compile Go for a while before
// the first byte is served, and without these lines a slow start looks hung.
type devStageLog struct {
	w     io.Writer
	begin time.Time
	last  time.Time
}

func newDevStageLog(w io.Writer) *devStageLog {
	now := time.Now()
	fmt.Fprintln(w, "gosx dev: starting")
	return &devStageLog{w: w, begin: now, last: now}
}

func (l *devStageLog) done(name string) {
	now := time.Now()
	fmt.Fprintf(l.w, "gosx dev: %s (%s, %s since start)\n", name,
		now.Sub(l.last).Round(time.Millisecond), now.Sub(l.begin).Round(time.Millisecond))
	l.last = now
}

type devProcessStopper interface {
	stop() error
}

// preflightChangedDevApp validates every watched batch, including island-only
// hot swaps. When source is invalid it stops the old app process so the proxy
// cannot keep serving newly mutated files through a previously valid binary.
func preflightChangedDevApp(ctx context.Context, dir string, runner devProcessStopper) error {
	if _, _, err := collectProjectIslandPrograms(dir); err != nil {
		if runner != nil {
			if stopErr := runner.stop(); stopErr != nil {
				return fmt.Errorf("check island programs: %w (also stop invalid app: %v)", err, stopErr)
			}
		}
		return fmt.Errorf("check island programs: %w", err)
	}
	if err := checkStrictProject(ctx, dir); err != nil {
		if runner != nil {
			if stopErr := runner.stop(); stopErr != nil {
				return fmt.Errorf("check strict components: %w (also stop invalid app: %v)", err, stopErr)
			}
		}
		return fmt.Errorf("check strict components: %w", err)
	}
	return nil
}

func rebuildChangedDevApp(ctx context.Context, dir string, runner *devRunner, internalPort, internalBaseURL string) error {
	if err := checkStrictProject(ctx, dir); err != nil {
		return fmt.Errorf("check strict components: %w", err)
	}
	if err := prepareDevAssets(dir); err != nil {
		return fmt.Errorf("build assets: %w", err)
	}
	if err := runner.restart(internalPort); err != nil {
		return fmt.Errorf("restart app: %w", err)
	}
	if err := waitForAppReadyWithExit(internalBaseURL, 20*time.Second, runner.exitChan(), runner.stderrTail); err != nil {
		return fmt.Errorf("wait for app ready: %w", err)
	}
	return nil
}

func prepareDevAssets(dir string) error {
	islands, _, err := collectProjectIslandPrograms(dir)
	if err != nil {
		return err
	}
	return prepareDevAssetsWithPrograms(dir, islands)
}

func prepareDevAssetsWithPrograms(dir string, islands []*IslandProgramSource) error {
	if err := validateUniqueIslandProgramNames(islands); err != nil {
		return err
	}
	selenaStart := time.Now()
	if err := devSelenaBuild(dir, os.Stderr); err != nil {
		return fmt.Errorf("build selena artifacts: %w", err)
	}
	fmt.Fprintf(os.Stderr, "gosx dev: Selena artifacts checked (%s)\n", time.Since(selenaStart).Round(time.Millisecond))
	buildDir := filepath.Join(dir, "build")
	islandDir := filepath.Join(buildDir, "islands")
	cssDir := filepath.Join(buildDir, "css")
	if err := os.MkdirAll(islandDir, 0755); err != nil {
		return fmt.Errorf("create island build dir: %w", err)
	}
	if err := os.MkdirAll(cssDir, 0755); err != nil {
		return fmt.Errorf("create css build dir: %w", err)
	}

	gosxRoot, err := resolveGoSXModuleRoot(dir)
	if err != nil {
		return err
	}
	wasmPath := filepath.Join(buildDir, "gosx-runtime.wasm")
	if err := ensureCachedDevRuntimeWASM(dir, gosxRoot, wasmPath); err != nil {
		return err
	}

	cfg, err := loadProjectConfig(dir)
	if err != nil {
		return err
	}
	if len(cfg.Build.GoWASM) > 0 {
		if err := buildDevGoWASM(dir, cfg.Build.GoWASM); err != nil {
			return err
		}
	}

	if err := copyFirstExisting(
		filepath.Join(buildDir, "wasm_exec.js"),
		filepath.Join(getGOROOT(), "lib", "wasm", "wasm_exec.js"),
		filepath.Join(getGOROOT(), "misc", "wasm", "wasm_exec.js"),
	); err != nil {
		return fmt.Errorf("stage wasm_exec.js: %w", err)
	}
	var standardGoWASMExec []byte
	if len(cfg.Build.GoWASM) > 0 {
		standardGoWASMExec, err = readProjectStandardGoWASMExec(dir)
	} else {
		standardGoWASMExec, err = readStandardGoWASMExec()
	}
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(buildDir, "standard-go-wasm_exec.js"), wrapStandardGoWASMExec(standardGoWASMExec), 0644); err != nil {
		return fmt.Errorf("stage standard-Go wasm_exec.js: %w", err)
	}
	var runtimeAssets RuntimeAssets
	if err := stageDevRuntimeJavaScript(gosxRoot, buildDir, &runtimeAssets); err != nil {
		return err
	}
	if err := stageProjectVendored(dir, buildDir, false); err != nil {
		return err
	}

	if err := writeDevIslandPrograms(islandDir, islands); err != nil {
		return err
	}
	if err := stageSidecarCSS(dir, cssDir); err != nil {
		return err
	}
	// Automatic .gsx engine-surface discovery is preview/post-v1 and is not
	// part of dev asset staging. The v1 engine surface is programmatic
	// engine.Config, whose runtime assets are staged above.
	return writeDevRuntimeManifest(buildDir, runtimeAssets)
}

func devInspectorDisabled(options DevOptions) bool {
	if options.DisableInspector {
		return true
	}
	if strings.TrimSpace(os.Getenv("GOSX_NO_INSPECTOR")) == "1" {
		return true
	}
	if strings.TrimSpace(os.Getenv("GOSX_DEV_INSPECTOR")) == "0" {
		return true
	}
	return false
}

func runtimeWASMCacheKey(gosxRoot string) (string, error) {
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "gosx=%s\ngo=%s\n", gosx.Version, runtime.Version())
	wasmDir := filepath.Join(gosxRoot, "client", "wasm")
	var files []string
	err := filepath.WalkDir(wasmDir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		name := d.Name()
		if strings.HasSuffix(name, "_test.go") || !strings.HasSuffix(name, ".go") {
			return nil
		}
		rel, err := filepath.Rel(wasmDir, path)
		if err != nil {
			return err
		}
		files = append(files, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		return "", fmt.Errorf("hash client/wasm sources: %w", err)
	}
	sort.Strings(files)
	for _, rel := range files {
		data, err := os.ReadFile(filepath.Join(wasmDir, filepath.FromSlash(rel)))
		if err != nil {
			return "", fmt.Errorf("read client/wasm/%s: %w", rel, err)
		}
		_, _ = fmt.Fprintf(h, "%s:%d\n", rel, len(data))
		_, _ = h.Write(data)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func isValidWASMBinary(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	var magic [8]byte
	n, err := io.ReadFull(f, magic[:])
	return err == nil && n == 8 && bytes.Equal(magic[:], []byte("\x00asm\x01\x00\x00\x00"))
}

var buildRuntimeWASMFunc = func(dir, wasmPath string) error {
	cmd := exec.Command("go", "build", "-o", wasmPath, gosxModuleImportPath+"/client/wasm")
	cmd.Dir = dir
	cmd.Env = append(execEnvWithoutGoFlags(), "GOOS=js", "GOARCH=wasm", "GOWORK=off", "GOFLAGS="+goModuleCommandFlags)
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func ensureCachedDevRuntimeWASM(dir, gosxRoot, wasmPath string) error {
	key, err := runtimeWASMCacheKey(gosxRoot)
	if err != nil {
		return err
	}
	stampPath := filepath.Join(filepath.Dir(wasmPath), ".gosx-runtime.wasm.key")
	if stamp, readErr := os.ReadFile(stampPath); readErr == nil && strings.TrimSpace(string(stamp)) == key && isValidWASMBinary(wasmPath) {
		return nil
	}

	if err := ensureWASMRuntimeDependencies(dir); err != nil {
		return err
	}

	userCachePath := ""
	if cacheRoot, cacheErr := userCacheDir(); cacheErr == nil && strings.TrimSpace(cacheRoot) != "" {
		userCachePath = filepath.Join(cacheRoot, "gosx", "dev-runtime", "gosx-runtime-"+key+".wasm")
		if isValidWASMBinary(userCachePath) {
			if copyErr := copyFile(wasmPath, userCachePath); copyErr == nil && isValidWASMBinary(wasmPath) {
				_ = os.WriteFile(stampPath, []byte(key+"\n"), 0644)
				return nil
			}
		}
	}

	if err := buildRuntimeWASMFunc(dir, wasmPath); err != nil {
		return fmt.Errorf("build runtime wasm: %w", err)
	}
	_ = os.WriteFile(stampPath, []byte(key+"\n"), 0644)
	if userCachePath != "" {
		if mkErr := os.MkdirAll(filepath.Dir(userCachePath), 0755); mkErr == nil {
			tmpPath := userCachePath + fmt.Sprintf(".tmp-%d", os.Getpid())
			if copyFile(tmpPath, wasmPath) == nil {
				_ = os.Rename(tmpPath, userCachePath)
			} else {
				_ = os.Remove(tmpPath)
			}
		}
	}
	return nil
}

func buildDevGoWASM(dir string, entries map[string]string) error {
	distDir := filepath.Join(dir, "dist")
	assets, err := buildGoWASMAssetsWithOptions(dir, distDir, entries, false)
	if err != nil {
		return err
	}
	// Prune stale hashed builds from earlier dev saves for rebuilt modules.
	assetDir := filepath.Join(distDir, "assets", "go-wasm")
	keep := make(map[string]struct{}, len(assets))
	for _, asset := range assets {
		keep[asset.File] = struct{}{}
	}
	if dirEntries, readErr := os.ReadDir(assetDir); readErr == nil {
		for _, entry := range dirEntries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			if _, ok := keep[name]; ok {
				continue
			}
			for modName := range entries {
				if strings.HasPrefix(name, modName+".") && strings.HasSuffix(name, ".wasm") {
					_ = os.Remove(filepath.Join(assetDir, name))
					break
				}
			}
		}
	}
	manifest, loadErr := buildmanifest.Load(filepath.Join(distDir, "build.json"))
	if loadErr != nil || manifest == nil {
		manifest = &BuildManifest{SourceRoot: dir}
	}
	if manifest.SourceRoot == "" {
		manifest.SourceRoot = dir
	}
	manifest.GoWASM = assets
	_, err = writeBuildManifest(distDir, manifest)
	return err
}

func compileDevIslands(dir, islandDir string) error {
	islands, _, err := collectProjectIslandPrograms(dir)
	if err != nil {
		return err
	}
	return writeDevIslandPrograms(islandDir, islands)
}

func writeDevIslandPrograms(islandDir string, islands []*IslandProgramSource) error {
	if err := validateUniqueIslandProgramNames(islands); err != nil {
		return err
	}
	if err := os.MkdirAll(islandDir, 0755); err != nil {
		return fmt.Errorf("create island dir: %w", err)
	}

	entries, err := os.ReadDir(islandDir)
	if err == nil {
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
				_ = os.Remove(filepath.Join(islandDir, entry.Name()))
			}
		}
	}

	for _, isl := range islands {
		data, err := program.EncodeJSON(isl.Program)
		if err != nil {
			return fmt.Errorf("encode island %s: %w", isl.Name, err)
		}
		path := filepath.Join(islandDir, isl.Name+".json")
		if err := os.WriteFile(path, data, 0644); err != nil {
			return fmt.Errorf("write %s: %w", path, err)
		}
	}

	return nil
}

func stageSidecarCSS(dir, cssDir string) error {
	if err := os.MkdirAll(cssDir, 0755); err != nil {
		return fmt.Errorf("create css dir: %w", err)
	}

	entries, err := os.ReadDir(cssDir)
	if err == nil {
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".css") {
				_ = os.Remove(filepath.Join(cssDir, entry.Name()))
			}
		}
	}

	return filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if shouldSkipProjectWalkDir(dir, path, info) {
			return filepath.SkipDir
		}
		if !strings.HasSuffix(path, ".css") || strings.HasPrefix(filepath.Base(path), ".") {
			return nil
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return fmt.Errorf("relative css path %s: %w", path, err)
		}
		dst := filepath.Join(cssDir, rel)
		return copyFile(dst, path)
	})
}

func isMainPackage(dir string) (bool, error) {
	cmd := exec.Command("go", "list", "-f", "{{.Name}}", ".")
	cmd.Dir = dir
	cmd.Env = append(execEnvWithoutGoFlags(), "GOFLAGS="+goModuleCommandFlags, "GOWORK=off")
	out, err := cmd.Output()
	if err != nil {
		if _, ok := err.(*exec.ExitError); ok {
			return false, nil
		}
		return false, err
	}
	return strings.TrimSpace(string(out)) == "main", nil
}

func copyFirstExisting(dst string, candidates ...string) error {
	for _, candidate := range candidates {
		if _, err := os.Stat(candidate); err == nil {
			return copyFile(dst, candidate)
		}
	}
	return fmt.Errorf("no source file found for %s", filepath.Base(dst))
}

func copyFile(dst, src string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0644)
}

type devRunner struct {
	dir       string
	inspector bool

	mu       sync.Mutex
	cmd      *exec.Cmd
	done     chan error
	stopping bool
	stderr   *devStderrTail
}

type devStderrTail struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (t *devStderrTail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	const maxBytes = 64 * 1024
	if t.buf.Len()+len(p) > maxBytes {
		excess := t.buf.Len() + len(p) - maxBytes
		if excess >= t.buf.Len() {
			t.buf.Reset()
		} else {
			t.buf.Next(excess)
		}
	}
	return t.buf.Write(p)
}

func (t *devStderrTail) String() string {
	if t == nil {
		return ""
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(t.buf.String())
}

func (r *devRunner) start(port string) error {
	r.mu.Lock()
	if r.cmd != nil {
		r.mu.Unlock()
		return fmt.Errorf("app already running")
	}

	stderrTail := &devStderrTail{}
	goFlags := devGoFlags(r.dir)
	flags := devAppTagArgs(goFlags, r.inspector)
	var studio devStudioBuild
	if r.inspector {
		var err error
		studio, err = prepareDevStudioBuild(r.dir, goFlags, flags)
		if err != nil {
			r.mu.Unlock()
			return fmt.Errorf("motion studio source index: %w", err)
		}
		if studio.overlay != "" {
			flags = append(flags, "-overlay="+studio.overlay)
		}
	}
	cmd := exec.Command("go", append(append([]string{"run"}, flags...), ".")...)
	cmd.Dir = r.dir
	cmd.Stdout = os.Stdout
	cmd.Stderr = io.MultiWriter(os.Stderr, stderrTail)
	cmd.Stdin = os.Stdin
	cmd.SysProcAttr = childProcessAttributes()
	cmd.Env = append(os.Environ(),
		"GOSX_DEV=1",
		"GOSX_APP_ROOT="+r.dir,
		"GOSX_STUDIO_INPUTS="+studio.inputs,
		"PORT="+port,
		"GOSX_LISTEN_ADDR="+net.JoinHostPort("127.0.0.1", port),
	)
	done := make(chan error, 1)
	if err := cmd.Start(); err != nil {
		studio.cleanup()
		r.mu.Unlock()
		return err
	}

	r.cmd = cmd
	r.done = done
	r.stopping = false
	r.stderr = stderrTail
	r.mu.Unlock()

	go func() {
		err := cmd.Wait()
		studio.cleanup()

		r.mu.Lock()
		expected := r.stopping
		if r.cmd == cmd {
			r.cmd = nil
			r.done = nil
		}
		r.stopping = false
		r.mu.Unlock()

		done <- err
		close(done)

		if expected {
			return
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "gosx dev: app exited: %v\n", err)
			return
		}
		fmt.Fprintln(os.Stderr, "gosx dev: app exited")
	}()

	return nil
}

func (r *devRunner) restart(port string) error {
	if err := r.stop(); err != nil {
		return err
	}
	return r.start(port)
}

func (r *devRunner) stop() error {
	r.mu.Lock()
	cmd := r.cmd
	done := r.done
	if cmd == nil || done == nil {
		r.mu.Unlock()
		return nil
	}
	r.stopping = true
	r.mu.Unlock()

	_ = interruptProcessTree(cmd.Process.Pid)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		_ = terminateProcessTree(cmd.Process.Pid)
		<-done
	}
	return nil
}

func pickFreePort() (string, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	defer ln.Close()

	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		return "", fmt.Errorf("unexpected listener address %T", ln.Addr())
	}
	return fmt.Sprintf("%d", addr.Port), nil
}

func (r *devRunner) exitChan() <-chan error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.done
}

func (r *devRunner) stderrTail() string {
	r.mu.Lock()
	tail := r.stderr
	r.mu.Unlock()
	return tail.String()
}

func waitForAppReady(baseURL string, timeout time.Duration) error {
	return waitForAppReadyWithExit(baseURL, timeout, nil, nil)
}

func waitForAppReadyWithExit(baseURL string, timeout time.Duration, done <-chan error, stderrFn func() string) error {
	client := &http.Client{Timeout: time.Second}
	deadline := time.Now().Add(timeout)
	paths := []string{"/readyz", "/healthz", "/"}

	for time.Now().Before(deadline) {
		if done != nil {
			select {
			case err, ok := <-done:
				if !ok {
					err = nil
				}
				return formatEarlyAppExitError(err, stderrFn)
			default:
			}
		}
		for _, path := range paths {
			resp, err := client.Get(baseURL + path)
			if err != nil {
				continue
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if resp.StatusCode < http.StatusInternalServerError {
				return nil
			}
		}
		if done != nil {
			timer := time.NewTimer(200 * time.Millisecond)
			select {
			case err, ok := <-done:
				timer.Stop()
				if !ok {
					err = nil
				}
				return formatEarlyAppExitError(err, stderrFn)
			case <-timer.C:
			}
		} else {
			time.Sleep(200 * time.Millisecond)
		}
	}
	return fmt.Errorf("timed out waiting for %s", baseURL)
}

func formatEarlyAppExitError(err error, stderrFn func() string) error {
	var detail string
	if stderrFn != nil {
		detail = stderrFn()
	}
	if detail != "" {
		if err != nil {
			return fmt.Errorf("app exited before ready (%v):\n%s", err, detail)
		}
		return fmt.Errorf("app exited before ready:\n%s", detail)
	}
	if err != nil {
		return fmt.Errorf("app exited before ready: %w", err)
	}
	return fmt.Errorf("app exited before ready")
}

func publicListenAddr() string {
	if addr := strings.TrimSpace(os.Getenv("GOSX_LISTEN_ADDR")); addr != "" {
		return addr
	}
	raw := strings.TrimSpace(os.Getenv("PORT"))
	if raw == "" {
		return defaultDevListenAddr
	}
	if strings.HasPrefix(raw, ":") {
		return raw
	}
	if strings.Contains(raw, ":") {
		return raw
	}
	return ":" + raw
}

func displayListenURL(addr string) string {
	if strings.HasPrefix(addr, ":") {
		return "http://localhost" + addr
	}
	if strings.HasPrefix(addr, "127.0.0.1:") || strings.HasPrefix(addr, "localhost:") {
		return "http://" + addr
	}
	return "http://" + addr
}

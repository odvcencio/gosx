package scene3d_bench

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

// BrowserMatrixConfig selects inputs for the independent five-engine browser runner.
type BrowserMatrixConfig struct {
	NodePath, RunnerPath, OutputPath      string
	Engines, Cases, Modes, Backends       []string
	Trials, Width, Height, Warmup, Frames int
	SoakSeconds                           int
	Software                              bool
}

// BrowserMatrixReport preserves unsupported rows and peer measurements.
type BrowserMatrixReport struct {
	OutputPath        string               `json:"-"`
	Versions          map[string]string    `json:"versions"`
	SoakSeconds       int                  `json:"soakSeconds"`
	SoftwareRequested bool                 `json:"softwareRequested"`
	Comparisons       json.RawMessage      `json:"comparisons"`
	Version           int                  `json:"version"`
	Width             int                  `json:"width"`
	Height            int                  `json:"height"`
	Warmup            int                  `json:"warmup"`
	Frames            int                  `json:"frames"`
	Repeats           int                  `json:"repeats"`
	Modes             []string             `json:"modes"`
	Backends          []string             `json:"backends"`
	Trials            []BrowserMatrixTrial `json:"trials"`
}

// BrowserMatrixTrial represents one mode, workload, device, and repetition.
type BrowserMatrixTrial struct {
	Device          string             `json:"device"`
	SelectedBackend string             `json:"selectedBackend"`
	Reason          string             `json:"reason"`
	FixtureHash     string             `json:"fixtureHash"`
	Matched         bool               `json:"matched"`
	Software        bool               `json:"software"`
	FPS             float64            `json:"fps"`
	FirstFrameMS    float64            `json:"firstFrameMs"`
	CPU             map[string]float64 `json:"cpu"`
	GPU             map[string]float64 `json:"gpu"`
	Frame           map[string]float64 `json:"frame"`
	Engine          string             `json:"engine"`
	Backend         string             `json:"backend"`
	Workload        string             `json:"workload"`
	Width           int                `json:"width"`
	Height          int                `json:"height"`
	Warmup          int                `json:"warmup"`
	Frames          int                `json:"frames"`
	Mode            string             `json:"mode"`
	Round           int                `json:"round"`
	Status          string             `json:"status"`
	Version         string             `json:"version"`
}

// RunBrowserMatrix runs browser/run.mjs without a shell and rejects reports that
// do not describe exactly the requested matrix inputs.
func RunBrowserMatrix(ctx context.Context, cfg BrowserMatrixConfig) (BrowserMatrixReport, error) {
	var report BrowserMatrixReport
	engines := cfg.Engines
	if len(engines) == 0 {
		engines = []string{"gosx", "three", "babylon", "playcanvas", "bevy"}
	}
	cases := cfg.Cases
	if len(cases) == 0 {
		cases = []string{"cold-start-first-frame", "1k-unique-meshes", "100k-instances", "fast-camera"}
	}
	modes := cfg.Modes
	if len(modes) == 0 {
		modes = []string{"uncapped", "presented"}
	}
	backends := cfg.Backends
	if len(backends) == 0 {
		backends = []string{"webgpu"}
	}
	width, height, warmup, frames, trials := cfg.Width, cfg.Height, cfg.Warmup, cfg.Frames, cfg.Trials
	if width == 0 {
		width = 1280
	}
	if height == 0 {
		height = 720
	}
	if warmup == 0 {
		warmup = 60
	}
	if frames == 0 {
		frames = 240
	}
	if trials == 0 {
		trials = 3
	}
	if err := validList("engine", engines, map[string]bool{"gosx": true, "three": true, "babylon": true, "playcanvas": true, "bevy": true}); err != nil {
		return report, err
	}
	if err := validList("case", cases, map[string]bool{"cold-start-first-frame": true, "1k-unique-meshes": true, "10k-unique-meshes": true, "1m-instances": true, "dense-pbr": true, "10k-animated-objects": true, "1k-lights": true, "100-shadow-lights": true, "100k-instances": true, "fast-camera": true, "500-skinned-rigs": true, "pbr-postfx-hero": true, "10k-animated-agents": true, "10m-splats": true, "streamed-world": true, "dynamic-indoor-gi": true, "vegetation-overdraw": true, "ocean-weather": true}); err != nil {
		return report, err
	}
	if err := validList("mode", modes, map[string]bool{"uncapped": true, "presented": true}); err != nil {
		return report, err
	}
	if err := validList("backend", backends, map[string]bool{"webgpu": true, "webgl2": true}); err != nil {
		return report, err
	}
	if width < 1 || width > 8192 || height < 1 || height > 8192 || warmup < 1 || warmup > 10000 || frames < 1 || frames > 100000 || trials < 1 || trials > 50 || cfg.SoakSeconds < 0 || cfg.SoakSeconds > 86400 {
		return report, fmt.Errorf("scene3d_bench: invalid browser matrix numeric option")
	}
	node := cfg.NodePath
	if node == "" {
		node = "node"
	}
	runner := cfg.RunnerPath
	if runner == "" {
		runner = filepath.Join("perf", "scene3d_bench", "browser", "run.mjs")
	}
	runner, err := filepath.Abs(runner)
	if err != nil {
		return report, err
	}
	out := cfg.OutputPath
	if out == "" {
		out, err = os.MkdirTemp("", "gosx-scene3d-browser-matrix-")
		if err != nil {
			return report, err
		}
	}
	out, err = filepath.Abs(out)
	if err != nil {
		return report, err
	}
	report.OutputPath = out
	// A failed run must never pick up a report left by a previous revision.
	reportPath := filepath.Join(out, "report.json")
	if _, err := os.Lstat(reportPath); err == nil {
		return report, fmt.Errorf("scene3d_bench: report already exists in %s", out)
	} else if !os.IsNotExist(err) {
		return report, err
	}
	args := []string{runner, "--out=" + out, "--engines=" + strings.Join(engines, ","), "--cases=" + strings.Join(cases, ","), "--modes=" + strings.Join(modes, ","), "--backends=" + strings.Join(backends, ","), fmt.Sprintf("--width=%d", width), fmt.Sprintf("--height=%d", height), fmt.Sprintf("--warmup=%d", warmup), fmt.Sprintf("--frames=%d", frames), fmt.Sprintf("--trials=%d", trials), fmt.Sprintf("--soak-seconds=%d", cfg.SoakSeconds)}
	if cfg.Software {
		args = append(args, "--software")
	}
	cmd := exec.CommandContext(ctx, node, args...)
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return report, ctx.Err()
		}
		return report, fmt.Errorf("scene3d_bench: browser matrix runner: %w", err)
	}
	data, err := os.ReadFile(reportPath)
	if err != nil {
		return report, fmt.Errorf("scene3d_bench: read browser matrix report: %w", err)
	}
	if err = json.Unmarshal(data, &report); err != nil {
		return report, fmt.Errorf("scene3d_bench: decode browser matrix report: %w", err)
	}
	if report.Version != 1 || report.Width != width || report.Height != height ||
		report.Warmup != warmup || report.Frames != frames || report.Repeats != trials || report.SoftwareRequested != cfg.Software ||
		report.SoakSeconds != cfg.SoakSeconds || !slices.Equal(report.Modes, modes) || !slices.Equal(report.Backends, backends) {
		return report, fmt.Errorf("scene3d_bench: browser matrix report input mismatch")
	}
	if len(report.Trials) != len(engines)*len(cases)*len(modes)*len(backends)*trials {
		return report, fmt.Errorf("scene3d_bench: browser matrix report trial count mismatch")
	}
	type sample struct {
		engine, workload, backend, mode string
		round                           int
	}
	seen := make(map[sample]bool, len(report.Trials))
	for _, t := range report.Trials {
		key := sample{t.Engine, t.Workload, t.Backend, t.Mode, t.Round}
		if seen[key] || !slices.Contains(engines, t.Engine) || !slices.Contains(cases, t.Workload) ||
			!slices.Contains(modes, t.Mode) || !slices.Contains(backends, t.Backend) ||
			t.Width != width || t.Height != height || t.Warmup != warmup || t.Round < 0 || t.Round >= trials ||
			t.Version == "" || report.Versions[t.Engine] != t.Version {
			return report, fmt.Errorf("scene3d_bench: unexpected or duplicate browser trial %+v", key)
		}
		seen[key] = true
		switch t.Status {
		case "unsupported":
			if t.Reason == "" {
				return report, fmt.Errorf("scene3d_bench: no explanation for unsupported trial %+v", key)
			}
		case "ok":
			if t.SelectedBackend != t.Backend || t.Frames < frames || (cfg.SoakSeconds == 0 && t.Frames != frames) ||
				t.Software != cfg.Software || t.Device == "" || t.FixtureHash == "" {
				return report, fmt.Errorf("scene3d_bench: trial device, frame count or fixture mismatch %+v", key)
			}
		default:
			return report, fmt.Errorf("scene3d_bench: invalid trial %+v: %s", key, t.Reason)
		}
	}
	return report, nil
}

func validList(name string, values []string, allowed map[string]bool) error {
	seen := map[string]bool{}
	for _, v := range values {
		if !allowed[v] || seen[v] {
			return fmt.Errorf("scene3d_bench: invalid or duplicate %s %q", name, v)
		}
		seen[v] = true
	}
	if len(values) == 0 {
		return fmt.Errorf("scene3d_bench: empty %s selection", name)
	}
	return nil
}

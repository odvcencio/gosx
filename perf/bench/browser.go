package bench

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

// BrowserOptions sets how the 3D scenes run.
type BrowserOptions struct {
	Trials int
	Frames int
	// Hardware asks for the host GPU instead of SwiftShader.
	Hardware bool
	// RuntimeRoot serves prebuilt bundles; empty builds the checkout's.
	RuntimeRoot string
	// Only limits the run to these scene IDs.
	Only []string
	// Full runs every scene and the GoSX cases of run.mts, the cross-engine
	// harness.
	Full bool
	Log  io.Writer
}

// selectScenes picks the named scenes, or else those of the mode.
func selectScenes(scenes []Scene, only []string, full bool) []Scene {
	return slices.DeleteFunc(scenes, func(s Scene) bool {
		if len(only) > 0 {
			return !slices.Contains(only, s.ID)
		}
		return !full && !s.Quick
	})
}

// sceneResult is what mounted.mts prints for one scene.
type sceneResult struct {
	ID   string     `json:"id"`
	Load [2]float64 `json:"load"`
	Rows []struct {
		Metric  string    `json:"metric"`
		Unit    string    `json:"unit"`
		Kind    string    `json:"kind"`
		Status  string    `json:"status"`
		Reason  string    `json:"reason"`
		Samples []float64 `json:"samples"`
	} `json:"rows"`
}

type runnerOutput struct {
	Browser string        `json:"browser"`
	GPU     string        `json:"gpu"`
	Scenes  []sceneResult `json:"scenes"`
}

const benchBrowserDir = "perf/scene3d_bench/browser"

// mergeRunner adds the rows of one runner output to the report.
func mergeRunner(rep *Report, out runnerOutput) {
	for _, s := range out.Scenes {
		for _, r := range s.Rows {
			row := Row{Part: Part3D, Name: s.ID, Metric: r.Metric, Unit: r.Unit, Kind: r.Kind, Status: r.Status, Reason: r.Reason, Samples: r.Samples}
			if r.Kind == Timing && r.Status == OK {
				row.Env = &Env{Machine: rep.Machine.String(), Browser: out.Browser, GPU: out.GPU, Load: s.Load}
			}
			rep.Add(row)
		}
	}
}

func run3D(rep *Report, root string, opts BrowserOptions) {
	fail := func(name, status, reason string) {
		rep.Add(Row{Part: Part3D, Name: name, Metric: "run", Kind: Count, Status: status, Reason: reason})
	}
	if _, err := exec.LookPath("node"); err != nil {
		fail("scenes", NotAvailable, "node is not installed")
		return
	}
	runtimeRoot := opts.RuntimeRoot
	if runtimeRoot == "" {
		cmd := exec.Command("go", "run", "./runtimetest/cmd/root")
		cmd.Dir, cmd.Env, cmd.Stderr = root, append(os.Environ(), "GOWORK=off"), opts.Log
		out, err := cmd.Output()
		if err != nil {
			fail("scenes", Failed, "building the runtime: "+err.Error())
			return
		}
		runtimeRoot = strings.TrimSpace(string(out))
	}
	scenes, err := Scenes3D()
	if err != nil {
		fail("scenes", Failed, err.Error())
		return
	}
	scenes = selectScenes(scenes, opts.Only, opts.Full)
	ids := make([]string, len(scenes))
	for i, s := range scenes {
		ids[i] = s.ID
	}
	rep.Config["scenes"] = strings.Join(ids, ",")
	dir, err := os.MkdirTemp("", "gosxbench-3d-")
	if err != nil {
		fail("scenes", Failed, err.Error())
		return
	}
	defer os.RemoveAll(dir)
	input, output := filepath.Join(dir, "scenes.json"), filepath.Join(dir, "rows.json")
	data, err := json.Marshal(Scene3DOptions{Width: 320, Height: 180, Frames: opts.Frames, Scenes: scenes})
	if err == nil {
		err = os.WriteFile(input, data, 0o644)
	}
	if err != nil {
		fail("scenes", Failed, err.Error())
		return
	}
	software := []string{"--software"}
	if opts.Hardware {
		software = nil
	}
	node := func(script string, args ...string) error {
		cmd := exec.Command("node", append([]string{filepath.Join(benchBrowserDir, script)}, append(args, software...)...)...)
		cmd.Dir, cmd.Stdout, cmd.Stderr = root, opts.Log, opts.Log
		cmd.Env = append(os.Environ(), "GOSX_BUILT_RUNTIME_ROOT="+runtimeRoot)
		if chrome := headlessShell(); chrome != "" {
			cmd.Env = append(cmd.Env, "GOSX_CHROME_BIN="+chrome)
		}
		return cmd.Run()
	}
	runErr := node("mounted.mts", "--scenes="+input, "--out="+output, fmt.Sprintf("--trials=%d", opts.Trials))
	var result runnerOutput
	if data, err = os.ReadFile(output); err == nil {
		err = json.Unmarshal(data, &result)
	}
	if err != nil {
		fail("scenes", Failed, fmt.Sprintf("mounted.mts wrote no result: %v", runErr))
		return
	}
	mergeRunner(rep, result)
	if runErr != nil {
		fail("scenes", Failed, "mounted.mts: "+runErr.Error())
	}
	if opts.Full {
		rep.Config["matrix"] = "true"
		runMatrix(rep, root, dir, opts, result.GPU, node)
	}
}

// headlessShell picks the newest Playwright headless shell that can run, when
// the caller named no browser. It returns "" to keep Playwright's default.
func headlessShell() string {
	if os.Getenv("GOSX_CHROME_BIN") != "" || os.Getenv("CHROME_BIN") != "" {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	found, _ := filepath.Glob(filepath.Join(home, ".cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell"))
	slices.Sort(found)
	for _, path := range slices.Backward(found) {
		if info, err := os.Stat(path); err == nil && info.Mode()&0o111 != 0 {
			return path
		}
	}
	return ""
}

// matrixCases are the cross-engine fixtures that GoSX is tracked on alone.
var matrixCases = []string{"cold-start-first-frame", "1k-unique-meshes", "100k-instances", "fast-camera"}

// runMatrix runs run.mts with --engines=gosx and keeps its counts and timings.
func runMatrix(rep *Report, root, dir string, opts BrowserOptions, gpu string, node func(string, ...string) error) {
	fail := func(status, reason string) {
		rep.Add(Row{Part: Part3D, Name: "matrix", Metric: "run", Kind: Count, Status: status, Reason: reason})
	}
	if _, err := os.Stat(filepath.Join(root, benchBrowserDir, "node_modules", "esbuild")); err != nil {
		fail(NotAvailable, "run pnpm install --frozen-lockfile in "+benchBrowserDir)
		return
	}
	out := filepath.Join(dir, "matrix")
	start := LoadAverage()
	runErr := node("run.mts", "--engines=gosx", "--cases="+strings.Join(matrixCases, ","), "--modes=uncapped",
		"--backends=webgpu", "--width=320", "--height=180", "--warmup=8", "--frames=30",
		fmt.Sprintf("--trials=%d", opts.Trials), "--out="+out)
	load := [2]float64{start, LoadAverage()}
	var report struct {
		BrowserVersion string        `json:"browserVersion"`
		Trials         []matrixTrial `json:"trials"`
	}
	data, err := os.ReadFile(filepath.Join(out, "report.json"))
	if err == nil {
		err = json.Unmarshal(data, &report)
	}
	if err != nil {
		fail(Failed, fmt.Sprintf("run.mts wrote no report: %v", runErr))
		return
	}
	rep.Add(matrixRows(report.Trials, Env{Machine: rep.Machine.String(), Browser: report.BrowserVersion, GPU: gpu, Load: load})...)
}

type matrixTrial struct {
	Workload       string  `json:"workload"`
	Status         string  `json:"status"`
	Reason         string  `json:"reason"`
	FirstFrameMs   float64 `json:"firstFrameMs"`
	Pipelines      float64 `json:"pipelines"`
	GPUAllocations float64 `json:"gpuAllocations"`
	Submissions    float64 `json:"submissions"`
	Transfer       float64 `json:"transfer"`
	CPU            *struct {
		P50 float64 `json:"p50"`
	} `json:"cpu"`
}

func matrixRows(trials []matrixTrial, env Env) []Row {
	var rows []Row
	index := map[string]int{}
	for _, t := range trials {
		name := "matrix " + t.Workload
		add := func(metric, unit, kind string, value float64) {
			key := name + "\x00" + metric
			at, ok := index[key]
			if !ok {
				at = len(rows)
				index[key] = at
				row := Row{Part: Part3D, Name: name, Metric: metric, Unit: unit, Kind: kind, Status: OK}
				if kind == Timing {
					row.Env = &env
				}
				rows = append(rows, row)
			}
			rows[at].Samples = append(rows[at].Samples, value)
		}
		if t.Status != "ok" {
			if _, ok := index[name]; !ok {
				index[name] = len(rows)
				status := Failed
				if t.Status == "unsupported" {
					status = NotAvailable
				}
				rows = append(rows, Row{Part: Part3D, Name: name, Metric: "run", Kind: Count, Status: status, Reason: t.Status + ": " + t.Reason})
			}
			continue
		}
		add("firstFrame", "ms", Timing, t.FirstFrameMs)
		if t.CPU != nil {
			add("frameCpu", "ms", Timing, t.CPU.P50)
		}
		add("pipelines", "", Count, t.Pipelines)
		add("gpuAllocations", "", Count, t.GPUAllocations)
		add("submissions", "", Count, t.Submissions)
		add("transfer", "bytes", Count, t.Transfer)
	}
	return rows
}

package main

import (
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"
)

// The browser suite has two parts. Pull requests run the pull request part in
// the shards of browserLayout. The nightly part holds further picture tests of
// features that the pull request part already looks at, because CI renders
// WebGPU in software and all of them together take about 38 minutes.
//
// A test is nightly only if it is in browserNightly, so a new test runs on
// every pull request unless somebody names the pull request test that covers
// its feature.

// browserNightly maps each nightly test to a pull request test that looks at
// the pixels of the same feature.
var browserNightly = map[string]string{
	"TestScene3DObjectBatchLivePixels":      "TestScene3DObjectBatchPixels",
	"TestScene3DMirrorGlassResizePixels":    "TestScene3DMirrorGlassPixels",
	"TestScene3DMirrorHelperPixels":         "TestScene3DMirrorGlassPixels",
	"TestScene3DPlanarReflectorPixels":      "TestScene3DMirrorGlassPixels",
	"TestScene3DOpticsPixels":               "TestScene3DOpticsAgXPixels",
	"TestScene3DOpticsBackgroundPixels":     "TestScene3DOpticsAgXPixels",
	"TestScene3DRadianceCascadesPixels":     "TestScene3DRadianceCascadesLampPixels",
	"TestScene3DSelenaEffectPixels":         "TestScene3DSelenaParticlesOnlyPixels",
	"TestScene3DSelenaPostChainPixels":      "TestScene3DSelenaPostChainHighlightPixels",
	"TestScene3DStudioIBLPixels":            "TestScene3DStudioProbePixels",
	"TestScene3DWaterWakesPixels":           "TestScene3DWaterWakesRoundedPool",
	"TestScene3DWaterWakesSettingChange":    "TestScene3DWaterWakesRoundedPool",
	"TestScene3DWaterWakesWindowMove":       "TestScene3DWaterWakesRoundedPool",
	"TestScene3DWaterWakesModels":           "TestScene3DWaterWakesRoundedPool",
	"TestScene3DWaterWakesFoam":             "TestScene3DWaterWakesRoundedPool",
	"TestScene3DWaterWakesCausticsSettings": "TestScene3DWaterWakesRoundedPool",
}

// browserNightlyLayout pins follow browserPictureSeconds: about 15 minutes of
// tests in each shard.
var browserNightlyLayout = shardLayout{name: "browser-nightly", cutoffs: []int{50}, pins: map[string]int{
	"TestScene3DWaterWakesModels":       0,
	"TestScene3DWaterWakesWindowMove":   0,
	"TestScene3DOpticsBackgroundPixels": 0,
	"TestScene3DStudioIBLPixels":        0,
	"TestScene3DSelenaEffectPixels":     0,
	"TestScene3DOpticsPixels":           0,

	"TestScene3DWaterWakesCausticsSettings": 1,
	"TestScene3DWaterWakesFoam":             1,
	"TestScene3DPlanarReflectorPixels":      1,
	"TestScene3DWaterWakesSettingChange":    1,
	"TestScene3DWaterWakesPixels":           1,
	"TestScene3DSelenaPostChainPixels":      1,
	"TestScene3DMirrorHelperPixels":         1,
	"TestScene3DObjectBatchLivePixels":      1,
	"TestScene3DMirrorGlassResizePixels":    1,
	"TestScene3DRadianceCascadesPixels":     1,
}}

// browserPictureSeconds is the time each picture test takes with software
// rendering on one 20-CPU development host, measured on 22 December 2026 with
// `go test -tags e2e -v` (the best passing run of each). MirrorGlassResize did
// not pass in software then; its figure is from a failing run. verify balances
// the shards on these numbers, so every nightly test needs one. Measure again
// from the -v output of a full run before moving a pin.
var browserPictureSeconds = map[string]int{
	"TestScene3DFoliagePixelsOnWebGPU":          79,
	"TestScene3DGPUDrivenControllerOnDevice":    2,
	"TestScene3DGPUDrivenPixels":                83,
	"TestScene3DMirrorGlassPixels":              21,
	"TestScene3DMirrorGlassResizePixels":        30,
	"TestScene3DMirrorHelperPixels":             48,
	"TestScene3DObjectBatchLivePixels":          35,
	"TestScene3DObjectBatchPixels":              23,
	"TestScene3DOffscreenWorkerPixels":          35,
	"TestScene3DOpticsAgXPixels":                11,
	"TestScene3DOpticsBackgroundPixels":         142,
	"TestScene3DOpticsPixels":                   56,
	"TestScene3DPlanarReflectorPixels":          125,
	"TestScene3DRadianceCascadesLampPixels":     19,
	"TestScene3DRadianceCascadesPixels":         27,
	"TestScene3DSWRasterPixels":                 11,
	"TestScene3DSelenaEffectPixels":             62,
	"TestScene3DSelenaParticlesOnlyPixels":      8,
	"TestScene3DSelenaPostChainHighlightPixels": 15,
	"TestScene3DSelenaPostChainPixels":          52,
	"TestScene3DSharpenPixels":                  8,
	"TestScene3DStudioIBLPixels":                77,
	"TestScene3DStudioProbePixels":              17,
	"TestScene3DViewsPixels":                    15,
	"TestScene3DVisBufferMeshPixels":            22,
	"TestScene3DVisBufferShadowPixels":          18,
	"TestScene3DWaterWakesCausticsSettings":     238,
	"TestScene3DWaterWakesFoam":                 181,
	"TestScene3DWaterWakesModels":               375,
	"TestScene3DWaterWakesPixels":               63,
	"TestScene3DWaterWakesRoundedPool":          44,
	"TestScene3DWaterWakesSettingChange":        110,
	"TestScene3DWaterWakesWindowMove":           207,
	"TestScene3DXRSkyPixels":                    21,
	"TestScene3DXRStereoPixels":                 9,
}

// browserNightlyTimeout leaves 15 minutes of a 60-minute job for the tool
// installs and the cache warm-up.
const browserNightlyTimeout = "45m"

type browserSuite struct {
	pull, night shardLayout
	nightly     map[string]string // nightly test -> pull request test
	seconds     map[string]int

	// Limits on the measured seconds.
	pullTotal   int // picture tests that the pull request part may hold
	pullSpread  int // between the pull request shards
	nightShard  int // in one nightly shard
	nightSpread int // between the nightly shards
}

var e2eSuite = browserSuite{
	pull:        browserLayout,
	night:       browserNightlyLayout,
	nightly:     browserNightly,
	seconds:     browserPictureSeconds,
	pullTotal:   9 * 60,
	pullSpread:  60,
	nightShard:  30 * 60,
	nightSpread: 5 * 60,
}

// split puts every name in one shard of one part.
func (s browserSuite) split(names []string) (pull, night [][]string, err error) {
	current := make(map[string]bool, len(names))
	for _, name := range names {
		current[name] = true
	}
	for name, cover := range s.nightly {
		switch {
		case !current[name]:
			return nil, nil, fmt.Errorf("nightly browser test %q names no current test", name)
		case !current[cover]:
			return nil, nil, fmt.Errorf("nightly browser test %q is covered by %q, which names no current test", name, cover)
		}
		if _, ok := s.nightly[cover]; ok {
			return nil, nil, fmt.Errorf("nightly browser test %q is covered by %q, which is not a pull request test", name, cover)
		}
	}
	var pullNames, nightNames []string
	for _, name := range names {
		if _, ok := s.nightly[name]; ok {
			nightNames = append(nightNames, name)
		} else {
			pullNames = append(pullNames, name)
		}
	}
	for name := range s.pull.pins {
		if _, ok := s.nightly[name]; ok {
			return nil, nil, fmt.Errorf("%s shard pin %q names a nightly test", s.pull.name, name)
		}
	}
	for name := range s.night.pins {
		if _, ok := s.nightly[name]; !ok && current[name] {
			return nil, nil, fmt.Errorf("%s shard pin %q names a pull request test", s.night.name, name)
		}
	}
	if pull, err = s.pull.split(pullNames); err != nil {
		return nil, nil, err
	}
	if night, err = s.night.split(nightNames); err != nil {
		return nil, nil, err
	}
	return pull, night, checkParts(names, pull, night)
}

// checkParts fails unless every name is in exactly one shard of one part.
func checkParts(names []string, parts ...[][]string) error {
	runs := make(map[string]int, len(names))
	for _, part := range parts {
		for _, shard := range part {
			for _, name := range shard {
				runs[name]++
			}
		}
	}
	var wrong []string
	for _, name := range names {
		if runs[name] != 1 {
			wrong = append(wrong, fmt.Sprintf("%s runs %d times", name, runs[name]))
		}
		delete(runs, name)
	}
	for name := range runs {
		wrong = append(wrong, name+" is not a current test")
	}
	if len(wrong) > 0 {
		slices.Sort(wrong)
		return fmt.Errorf("browser shards: %s", strings.Join(wrong, "; "))
	}
	return nil
}

// balance returns the measured seconds in each shard and fails when a part is
// over its limits.
func (s browserSuite) balance(pull, night [][]string) (pullSeconds, nightSeconds []int, err error) {
	current := make(map[string]bool)
	sum := func(shards [][]string) []int {
		out := make([]int, len(shards))
		for i, shard := range shards {
			for _, name := range shard {
				current[name] = true
				out[i] += s.seconds[name]
			}
		}
		return out
	}
	pullSeconds, nightSeconds = sum(pull), sum(night)
	for name := range s.seconds {
		if !current[name] {
			return nil, nil, fmt.Errorf("browser test time for %q names no current test", name)
		}
	}
	for name := range s.nightly {
		if s.seconds[name] <= 0 {
			return nil, nil, fmt.Errorf("nightly browser test %q has no measured time", name)
		}
	}
	total := 0
	for _, seconds := range pullSeconds {
		total += seconds
	}
	if total > s.pullTotal {
		return nil, nil, fmt.Errorf("pull request picture tests take %ds, limit %ds: move one to browserNightly", total, s.pullTotal)
	}
	if spread := slices.Max(pullSeconds) - slices.Min(pullSeconds); spread > s.pullSpread {
		return nil, nil, fmt.Errorf("%s shards are unbalanced: picture tests take %vs, spread limit %ds", s.pull.name, pullSeconds, s.pullSpread)
	}
	if longest := slices.Max(nightSeconds); longest > s.nightShard {
		return nil, nil, fmt.Errorf("a %s shard takes %ds, limit %ds", s.night.name, longest, s.nightShard)
	}
	if spread := slices.Max(nightSeconds) - slices.Min(nightSeconds); spread > s.nightSpread {
		return nil, nil, fmt.Errorf("%s shards are unbalanced: %vs, spread limit %ds", s.night.name, nightSeconds, s.nightSpread)
	}
	return pullSeconds, nightSeconds, nil
}

// verify checks both parts and prints their shards.
func (s browserSuite) verify(names []string, w io.Writer) error {
	pull, night, err := s.split(names)
	if err != nil {
		return err
	}
	pullSeconds, nightSeconds, err := s.balance(pull, night)
	if err != nil {
		return err
	}
	sizes := func(shards [][]string) string {
		out := make([]string, len(shards))
		for i, shard := range shards {
			out[i] = strconv.Itoa(len(shard))
		}
		return strings.Join(out, "/")
	}
	fmt.Fprintf(w, "citest: browser shards verified tests=%d shards=%s picture-seconds=%v\n", len(names), sizes(pull), pullSeconds)
	fmt.Fprintf(w, "citest: browser-nightly shards verified tests=%d shards=%s picture-seconds=%v\n", len(s.nightly), sizes(night), nightSeconds)
	return nil
}

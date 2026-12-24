// Command compare captures the native and browser Scene3D profiles and
// compares their pixels.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/png"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"m31labs.dev/gosx/scene/imagediff"
)

type config struct {
	native, browser, root, out, fixture     string
	nativeArgs, browserArgs                 string
	repeat, tolerance, maxChanged           int
	shadowControl                           bool
	maxMean                                 float64
	minShadowChanged, maxShadowDisagreement int
}

type report struct {
	Fixture                string                      `json:"fixture"`
	SceneDigest            string                      `json:"sceneDigest"`
	Repeatable             bool                        `json:"repeatable"`
	Comparisons            []imagediff.Result          `json:"comparisons"`
	ShadowControl          map[string]imagediff.Result `json:"shadowControl,omitempty"`
	ShadowMaskDisagreement *int                        `json:"shadowMaskDisagreement,omitempty"`
}

type renderer struct {
	name, executable, readyMarker string
	args                          []string
}

type capture struct {
	digest string
	frame  image.Image
}

var sceneDigest = regexp.MustCompile(`\bscene=([a-f0-9]{64})\b`)

func main() {
	var cfg config
	flag.StringVar(&cfg.native, "native", "scene-native", "path to the native profile")
	flag.StringVar(&cfg.browser, "browser", "scene-chrome", "path to the browser profile: Chrome or WebView2")
	flag.StringVar(&cfg.nativeArgs, "native-args", "", "extra space-separated arguments for the native profile")
	flag.StringVar(&cfg.browserArgs, "browser-args", "", "extra space-separated arguments for the browser profile")
	flag.StringVar(&cfg.root, "root", "../..", "GoSX checkout or runtime asset root")
	flag.StringVar(&cfg.out, "out", "comparison", "parent directory for this run's artifacts")
	flag.StringVar(&cfg.fixture, "fixture", "basic", "scene fixture: basic or textured")
	flag.IntVar(&cfg.repeat, "repeat", 1, "number of independent capture pairs")
	flag.IntVar(&cfg.tolerance, "tolerance", 2, "largest unchanged 8-bit channel difference")
	flag.IntVar(&cfg.maxChanged, "max-changed", -1, "fail above this changed-pixel count (-1 only reports)")
	flag.BoolVar(&cfg.shadowControl, "shadow-control", false, "also capture the textured fixture with shadow casting disabled")
	flag.Float64Var(&cfg.maxMean, "max-mean", -1, "fail above this mean per-pixel channel delta (-1 only reports)")
	flag.IntVar(&cfg.minShadowChanged, "min-shadow-changed", 1, "minimum pixels changed per backend by the shadow control")
	flag.IntVar(&cfg.maxShadowDisagreement, "max-shadow-disagreement", -1, "fail above this count of pixels shadowed by just one backend (-1 only reports)")
	flag.Parse()
	if err := run(cfg); err != nil {
		log.Fatal(err)
	}
}

func run(cfg config) error {
	if cfg.repeat < 1 || cfg.tolerance < 0 || cfg.tolerance > 255 || cfg.maxChanged < -1 {
		return errors.New("repeat must be positive, tolerance must be 0–255, and max-changed must be at least -1")
	}
	if math.IsNaN(cfg.maxMean) || cfg.maxMean < -1 || cfg.maxMean > 255 ||
		(cfg.maxMean < 0 && cfg.maxMean != -1) || cfg.minShadowChanged < 1 {
		return errors.New("max-mean must be -1 or 0–255, and min-shadow-changed must be positive")
	}
	if cfg.fixture != "basic" && cfg.fixture != "textured" || cfg.shadowControl && cfg.fixture != "textured" {
		return errors.New("fixture must be basic or textured, and shadow control requires textured")
	}
	if cfg.maxShadowDisagreement < -1 || (cfg.maxShadowDisagreement >= 0 && !cfg.shadowControl) {
		return errors.New("max-shadow-disagreement must be at least -1 and requires shadow control")
	}
	if err := os.MkdirAll(cfg.out, 0o755); err != nil {
		return err
	}
	dir, err := os.MkdirTemp(cfg.out, cfg.fixture+"-")
	if err != nil {
		return err
	}
	fmt.Println("Artifacts:", dir)

	native := renderer{"native", cfg.native, "first_scene_present_accepted_ms=", strings.Fields(cfg.nativeArgs)}
	browser := renderer{"browser", cfg.browser, "backend=webgpu failed=0", append([]string{"-root", cfg.root}, strings.Fields(cfg.browserArgs)...)}
	results := report{Fixture: cfg.fixture, Repeatable: true}
	var failures []error
	for i := range cfg.repeat {
		pairDir := filepath.Join(dir, fmt.Sprintf("run-%02d", i+1))
		if err := os.Mkdir(pairDir, 0o755); err != nil {
			return err
		}
		nativeImage, browserImage, err := capturePair(native, browser, pairDir, cfg.fixture, true)
		if err != nil {
			return err
		}
		diff, err := compare(pairDir, "diff", browserImage, nativeImage, cfg.tolerance)
		if err != nil {
			return err
		}
		if i == 0 {
			results.SceneDigest = nativeImage.digest
			if cfg.shadowControl {
				results.ShadowControl, results.ShadowMaskDisagreement, err = compareShadowControl(native, browser, pairDir, cfg, nativeImage, browserImage)
				if err != nil {
					failures = append(failures, err)
				}
			}
		} else {
			first := results.Comparisons[0]
			results.Repeatable = results.Repeatable && nativeImage.digest == results.SceneDigest &&
				diff.ReferenceSHA256 == first.ReferenceSHA256 && diff.CandidateSHA256 == first.CandidateSHA256
		}
		fmt.Printf("Run %d  %s, mean %.4f\n", i+1, diff.Summary(), diff.MeanChannelDelta)
		results.Comparisons = append(results.Comparisons, diff)
		if cfg.maxChanged >= 0 && diff.ChangedPixels > cfg.maxChanged {
			failures = append(failures, fmt.Errorf("run %d changed %d pixels above the limit of %d", i+1, diff.ChangedPixels, cfg.maxChanged))
		}
		if cfg.maxMean >= 0 && diff.MeanChannelDelta > cfg.maxMean {
			failures = append(failures, fmt.Errorf("run %d mean channel delta %.4f exceeds %.4f", i+1, diff.MeanChannelDelta, cfg.maxMean))
		}
	}
	if !results.Repeatable {
		failures = append(failures, errors.New("a repeated capture changed its scene or pixel hash"))
	}
	return errors.Join(writeJSON(filepath.Join(dir, "report.json"), results), errors.Join(failures...))
}

func capturePair(native, browser renderer, dir, fixture string, shadows bool) (capture, capture, error) {
	nativeImage, err := native.capture(dir, fixture, shadows)
	if err != nil {
		return capture{}, capture{}, err
	}
	browserImage, err := browser.capture(dir, fixture, shadows)
	if err != nil {
		return capture{}, capture{}, err
	}
	if nativeImage.digest != browserImage.digest {
		return capture{}, capture{}, fmt.Errorf("fixture digest mismatch: native %s, browser %s", nativeImage.digest, browserImage.digest)
	}
	return nativeImage, browserImage, nil
}

func (r renderer) capture(dir, fixture string, shadows bool) (capture, error) {
	executable, err := filepath.Abs(r.executable)
	if err != nil {
		return capture{}, err
	}
	imagePath, err := filepath.Abs(filepath.Join(dir, r.name+".png"))
	if err != nil {
		return capture{}, err
	}
	args := append([]string{"-fixture", fixture, "-shadows=" + strconv.FormatBool(shadows), "-capture", imagePath, "-hold", "150ms"}, r.args...)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, executable, args...)
	command.WaitDelay = 2 * time.Second
	output, runErr := command.CombinedOutput()
	logPath := filepath.Join(dir, r.name+".log")
	if err := os.WriteFile(logPath, output, 0o644); err != nil {
		return capture{}, err
	}
	if runErr != nil {
		return capture{}, fmt.Errorf("%s capture failed (%s): %w\n%s", r.name, logPath, errors.Join(runErr, ctx.Err()), output)
	}
	digest := sceneDigest.FindSubmatch(output)
	if len(digest) != 2 || !strings.Contains(string(output), r.readyMarker) {
		return capture{}, fmt.Errorf("%s did not report its fixture digest and a completed frame (%s)", r.name, logPath)
	}

	file, err := os.Open(imagePath)
	if err != nil {
		return capture{}, err
	}
	defer file.Close()
	frame, err := png.Decode(file)
	if err != nil {
		return capture{}, fmt.Errorf("decode %s: %w", imagePath, err)
	}
	b := frame.Bounds()
	if b.Dx() != 640 || b.Dy() != 360 {
		return capture{}, fmt.Errorf("%s captured %v, want 640x360", r.name, b.Size())
	}
	first := frame.At(b.Min.X, b.Min.Y)
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if frame.At(x, y) != first {
				return capture{digest: string(digest[1]), frame: frame}, nil
			}
		}
	}
	return capture{}, fmt.Errorf("%s returned a flat frame (%s)", r.name, imagePath)
}

func compareShadowControl(native, browser renderer, dir string, cfg config, nativeOn, browserOn capture) (map[string]imagediff.Result, *int, error) {
	offDir := filepath.Join(dir, "shadows-off")
	if err := os.Mkdir(offDir, 0o755); err != nil {
		return nil, nil, err
	}
	nativeOff, browserOff, err := capturePair(native, browser, offDir, cfg.fixture, false)
	if err != nil {
		return nil, nil, err
	}
	if nativeOff.digest == nativeOn.digest {
		return nil, nil, errors.New("shadow control did not change the fixture digest")
	}
	nativeDiff, err := compare(dir, "native-shadow-diff", nativeOff, nativeOn, cfg.tolerance)
	if err != nil {
		return nil, nil, err
	}
	browserDiff, err := compare(dir, "browser-shadow-diff", browserOff, browserOn, cfg.tolerance)
	if err != nil {
		return nil, nil, err
	}
	results := map[string]imagediff.Result{"native": nativeDiff, "browser": browserDiff}
	if nativeDiff.ChangedPixels < cfg.minShadowChanged || browserDiff.ChangedPixels < cfg.minShadowChanged {
		err = fmt.Errorf("shadow control changed %d native pixels and %d browser pixels, below the minimum of %d per backend",
			nativeDiff.ChangedPixels, browserDiff.ChangedPixels, cfg.minShadowChanged)
	}
	disagreement := shadowDisagreement(nativeOff.frame, nativeOn.frame, browserOff.frame, browserOn.frame, cfg.tolerance)
	if cfg.maxShadowDisagreement >= 0 && disagreement > cfg.maxShadowDisagreement {
		err = errors.Join(err, fmt.Errorf("shadow masks disagree on %d pixels above the limit of %d", disagreement, cfg.maxShadowDisagreement))
	}
	return results, &disagreement, err
}

// shadowDisagreement counts pixels whose shadow-on and shadow-off samples
// differ beyond tolerance on exactly one backend.
func shadowDisagreement(nativeOff, nativeOn, browserOff, browserOn image.Image, tolerance int) int {
	changed := func(a, b image.Image, x, y int) bool {
		ar, ag, ab, aa := a.At(x, y).RGBA()
		br, bg, bb, ba := b.At(x, y).RGBA()
		for _, d := range [...]int{int(ar>>8) - int(br>>8), int(ag>>8) - int(bg>>8), int(ab>>8) - int(bb>>8), int(aa>>8) - int(ba>>8)} {
			if d > tolerance || d < -tolerance {
				return true
			}
		}
		return false
	}
	count := 0
	bounds := nativeOn.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			if changed(nativeOff, nativeOn, x, y) != changed(browserOff, browserOn, x, y) {
				count++
			}
		}
	}
	return count
}

func compare(dir, name string, reference, candidate capture, tolerance int) (imagediff.Result, error) {
	result, err := imagediff.Compare(reference.frame, candidate.frame, imagediff.Options{Tolerance: tolerance})
	if err != nil {
		return result, err
	}
	file, err := os.Create(filepath.Join(dir, name+".png"))
	if err != nil {
		return result, err
	}
	encodeErr := png.Encode(file, result.Image)
	result.Image = nil
	return result, errors.Join(encodeErr, file.Close())
}

func writeJSON(path string, result report) error {
	data, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o644)
}

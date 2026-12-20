package main

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/imagepipe"
	"m31labs.dev/gosx/server"
)

// imagePipeSourceExtensions are the source file extensions gosx build's
// image variant stage probes and resizes. imagepipe itself (via its
// blank-imported golang.org/x/image/webp decoder) can already probe and
// decode all four; this set only decides which files under public/ this
// stage bothers to walk into imagepipe.ProcessEach at all.
var imagePipeSourceExtensions = map[string]bool{
	".jpg": true, ".jpeg": true, ".png": true, ".gif": true, ".webp": true,
}

// imagePipeNativeFormat returns the output format that best matches ext's
// own source encoding -- the format a caller that registered no extra
// encoder would still expect a resized variant to keep. It mirrors
// selectTargetImageFormat's source side in server/image.go: GIF sources
// resize to PNG (a GIF's own format is not one Encode builds in), WebP
// sources also resize to PNG by default (gosx ships no WebP encoder --
// register one with imagepipe.RegisterEncoder(imagepipe.FormatWebP, ...) to
// keep a WebP source's own format instead), and an unrecognized extension
// has no native fallback.
func imagePipeNativeFormat(ext string) (imagepipe.Format, bool) {
	switch strings.ToLower(ext) {
	case ".jpg", ".jpeg":
		return imagepipe.FormatJPEG, true
	case ".png":
		return imagepipe.FormatPNG, true
	case ".gif", ".webp":
		return imagepipe.FormatPNG, true
	default:
		return "", false
	}
}

// imagePipeExtraFormats lists every non-native output format this stage
// asks imagepipe.ProcessEach for when -- and only when -- imagepipe.Encoder is
// registered for it (imagepipe.EncoderRegistered). Nothing in this module
// calls imagepipe.RegisterEncoder: gosx ships no wasm runtime, no FFI shim,
// and no WebP encoder in-tree (see package imagepipe's own doc comment). A
// build of this stage that does call RegisterEncoder for one of these
// formats -- before stageImageVariants runs, from the same process --
// picks it up automatically, with no further change to this file.
var imagePipeExtraFormats = []imagepipe.Format{imagepipe.FormatWebP}

// stageImageVariants walks projectDir/public for raster images, resizes
// each down the AutoImageWidths ladder capped at its own intrinsic width,
// encodes every rung to its own native format (plus any extra format named
// in imagePipeExtraFormats with a registered Encoder -- none by default),
// and writes the hashed results into
// distDir/assets/images -- beside the runtime, island, and CSS asset
// buckets gosx build already writes under distDir/assets, and right next
// to the public/ copy stageDeploymentBundle just performed (issue #200).
//
// Every image variant file it writes goes through
// writeHashedWithoutCompressedSidecars, exactly like every other build
// output in this file: gzip/brotli sidecars would waste build time
// re-compressing already-compressed image bytes.
//
// It never fails the whole build over one bad image: a source this stage
// cannot probe (corrupt file, dimensions it cannot use) is skipped with a
// warning on stderr and omitted from the returned assets, matching how
// sidecar CSS is best-effort elsewhere in this file.
func stageImageVariants(projectDir, distDir string) ([]buildmanifest.ImageAsset, error) {
	return stageImageVariantsFromPublicDir(filepath.Join(projectDir, "public"), distDir)
}
func stageImageVariantsFromPublicDir(publicDir, distDir string) ([]buildmanifest.ImageAsset, error) {
	imagesDir := filepath.Join(distDir, "assets", "images")
	if err := os.RemoveAll(imagesDir); err != nil {
		return nil, fmt.Errorf("clean image asset dir: %w", err)
	}
	info, err := os.Lstat(publicDir)
	if err != nil {
		return nil, nil
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, fmt.Errorf("public image source must be a regular directory: %s", publicDir)
	}
	if err := os.MkdirAll(imagesDir, 0755); err != nil {
		return nil, fmt.Errorf("create image asset dir: %w", err)
	}

	candidates := server.AutoImageWidths(0)

	type imageJob struct{ path, source, ext string }
	var jobs []imageJob
	walkErr := filepath.WalkDir(publicDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("public image source contains symlink: %s", path)
		}
		if d.IsDir() {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(path))
		if !imagePipeSourceExtensions[ext] {
			return nil
		}

		rel, err := filepath.Rel(publicDir, path)
		if err != nil {
			return fmt.Errorf("relative image path %s: %w", path, err)
		}
		source := "/" + filepath.ToSlash(rel)

		jobs = append(jobs, imageJob{path, source, ext})
		return nil
	})
	if walkErr != nil {
		return nil, fmt.Errorf("walk public images: %w", walkErr)
	}
	type imageResult struct {
		asset buildmanifest.ImageAsset
		ok    bool
		err   error
	}
	results := make([]imageResult, len(jobs))
	budget := imagepipe.NewWorkerBudget(max(runtime.GOMAXPROCS(0), 1))
	workers := min(budget.Limit(), len(jobs))
	work := make(chan int)
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range work {
				job := jobs[i]
				release := budget.Acquire()
				asset, ok, err := processImagePipeSourceWithBudget(job.path, job.source, job.ext, imagesDir, candidates, budget)
				release()
				results[i] = imageResult{asset, ok, err}
			}
		}()
	}
	for i := range jobs {
		work <- i
	}
	close(work)
	wg.Wait()
	var assets []buildmanifest.ImageAsset
	for i, result := range results {
		if result.err != nil {
			fmt.Fprintf(os.Stderr, "    Images: skip %s (%v)\n", jobs[i].source, result.err)
		} else if result.ok {
			assets = append(assets, result.asset)
		}
	}
	sort.Slice(assets, func(i, j int) bool { return assets[i].Source < assets[j].Source })
	return assets, nil
}

// processImagePipeSource probes, resizes, and encodes one source image and
// writes its variants into imagesDir. ok is false (with a nil error) when
// the source has no usable ladder rungs, or no output format applies to it
// at all (an extension imagePipeNativeFormat does not recognize, with no
// imagePipeExtraFormats encoder registered either); err is non-nil when the
// source could not be probed, decoded, or its variants could not be
// written.
func processImagePipeSource(srcPath, source, ext, imagesDir string, candidates []int) (buildmanifest.ImageAsset, bool, error) {
	return processImagePipeSourceWithBudget(srcPath, source, ext, imagesDir, candidates, nil)
}

func processImagePipeSourceWithBudget(srcPath, source, ext, imagesDir string, candidates []int, budget *imagepipe.WorkerBudget) (buildmanifest.ImageAsset, bool, error) {
	dims, _, err := imagepipe.Probe(srcPath)
	if err != nil {
		return buildmanifest.ImageAsset{}, false, err
	}
	if dims.Width <= 0 || dims.Height <= 0 {
		return buildmanifest.ImageAsset{}, false, fmt.Errorf("unusable dimensions %dx%d", dims.Width, dims.Height)
	}

	widths := imagepipe.Ladder(dims.Width, candidates)
	if len(widths) == 0 {
		return buildmanifest.ImageAsset{}, false, nil
	}

	var formats []imagepipe.Format
	if native, ok := imagePipeNativeFormat(ext); ok {
		formats = append(formats, native)
	}
	for _, extra := range imagePipeExtraFormats {
		if imagepipe.EncoderRegistered(extra) {
			formats = append(formats, extra)
		}
	}
	if len(formats) == 0 {
		return buildmanifest.ImageAsset{}, false, nil
	}

	baseName := imageAssetBaseName(source)
	variantAssets := make([]buildmanifest.ImageVariantAsset, 0, len(widths)*len(formats))
	if budget == nil {
		_, err = imagepipe.ProcessEach(srcPath, widths, formats, imagepipe.EncodeOptions{}, func(variant imagepipe.Variant) error {
			name := fmt.Sprintf("%s-%dw", baseName, variant.Width)
			hashed, err := writeHashedWithoutCompressedSidecars(imagesDir, name, variant.Format.Ext(), variant.Data)
			if err != nil {
				return fmt.Errorf("write %s variant: %w", variant.Format, err)
			}
			variantAssets = append(variantAssets, buildmanifest.ImageVariantAsset{
				Width:       variant.Width,
				Format:      string(variant.Format),
				HashedAsset: hashed,
			})
			return nil
		})
	} else {
		_, err = imagepipe.ProcessEachWithBudgetSlot(srcPath, widths, formats, imagepipe.EncodeOptions{}, budget, func(variant imagepipe.Variant) error {
			name := fmt.Sprintf("%s-%dw", baseName, variant.Width)
			hashed, err := writeHashedWithoutCompressedSidecars(imagesDir, name, variant.Format.Ext(), variant.Data)
			if err != nil {
				return fmt.Errorf("write %s variant: %w", variant.Format, err)
			}
			variantAssets = append(variantAssets, buildmanifest.ImageVariantAsset{
				Width:       variant.Width,
				Format:      string(variant.Format),
				HashedAsset: hashed,
			})
			return nil
		})
	}
	if err != nil {
		return buildmanifest.ImageAsset{}, false, err
	}

	return buildmanifest.ImageAsset{
		Source:   source,
		Width:    dims.Width,
		Height:   dims.Height,
		Variants: variantAssets,
	}, true, nil
}

// imageAssetBaseName turns a root-relative source path such as
// "/photos/team.jpg" into a filesystem- and URL-safe base name such as
// "photos_team", mirroring cssAssetBaseName's own convention for the same
// purpose.
func imageAssetBaseName(source string) string {
	rel := strings.TrimSuffix(strings.TrimPrefix(source, "/"), filepath.Ext(source))
	if rel == "" {
		return "image"
	}
	replacer := strings.NewReplacer("/", "_", "\\", "_", " ", "_", ".", "_")
	name := strings.Trim(replacer.Replace(rel), "_")
	if name == "" {
		return "image"
	}
	return name
}

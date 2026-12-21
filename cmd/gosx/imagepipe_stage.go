package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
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
	file, err := os.Open(srcPath)
	if err != nil {
		return buildmanifest.ImageAsset{}, false, err
	}
	sourceHasher := sha256.New()
	if _, err := io.Copy(sourceHasher, file); err != nil {
		file.Close()
		return buildmanifest.ImageAsset{}, false, err
	}
	if err := file.Close(); err != nil {
		return buildmanifest.ImageAsset{}, false, err
	}
	sourceSHA := hex.EncodeToString(sourceHasher.Sum(nil))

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

	encodeOptions := imagepipe.EncodeOptions{}
	cacheRoot := imagePipeVariantCacheRoot()
	cacheKey := imagePipeVariantCacheKey(sourceSHA, widths, formats, encodeOptions)
	if cacheRoot != "" && cacheKey != "" {
		if asset, ok, err := loadImagePipeVariantCache(cacheRoot, cacheKey, source, dims.Width, dims.Height, widths, formats, imagesDir); err != nil {
			return buildmanifest.ImageAsset{}, false, err
		} else if ok {
			return asset, true, nil
		}
	}

	baseName := imageAssetBaseName(source)
	variantAssets := make([]buildmanifest.ImageVariantAsset, 0, len(widths)*len(formats))
	cachedVariants := make([]imagePipeCachedVariant, 0, len(widths)*len(formats))
	cacheWriteFailed := false
	emit := func(variant imagepipe.Variant) error {
		name := fmt.Sprintf("%s-%dw", baseName, variant.Width)
		hashed, err := writeHashedWithoutCompressedSidecars(imagesDir, name, variant.Format.Ext(), variant.Data)
		if err != nil {
			return fmt.Errorf("write %s variant: %w", variant.Format, err)
		}
		variantAssets = append(variantAssets, buildmanifest.ImageVariantAsset{
			Width: variant.Width, Format: string(variant.Format), HashedAsset: hashed,
		})
		if cacheRoot != "" {
			hash, err := storeImagePipeVariantBlob(cacheRoot, variant.Data)
			if err != nil {
				cacheWriteFailed = true
			} else {
				cachedVariants = append(cachedVariants, imagePipeCachedVariant{Width: variant.Width, Format: string(variant.Format), SHA256: hash})
			}
		}
		return nil
	}
	if budget == nil {
		_, err = imagepipe.ProcessEach(srcPath, widths, formats, encodeOptions, emit)
	} else {
		_, err = imagepipe.ProcessEachWithBudgetSlot(srcPath, widths, formats, encodeOptions, budget, emit)
	}
	if err != nil {
		return buildmanifest.ImageAsset{}, false, err
	}

	asset := buildmanifest.ImageAsset{Source: source, Width: dims.Width, Height: dims.Height, Variants: variantAssets}
	if cacheRoot != "" && cacheKey != "" && !cacheWriteFailed && len(cachedVariants) == len(variantAssets) {
		entry, err := json.Marshal(imagePipeVariantCacheEntry{Version: imagePipeVariantCacheVersion, Key: cacheKey, Width: dims.Width, Height: dims.Height, Variants: cachedVariants})
		if err == nil {
			_ = writeImagePipeCacheFile(filepath.Join(cacheRoot, "entries", cacheKey+".json"), entry)
		}
	}
	return asset, true, nil
}

const imagePipeVariantCacheVersion = 1
const imagePipeVariantCacheEncoderVersion = "gosx-imagepipe-encoder-v1"
const imagePipeVariantCacheQuality = "default"

type imagePipeCachedVariant struct {
	Width  int    `json:"width"`
	Format string `json:"format"`
	SHA256 string `json:"sha256"`
}

type imagePipeVariantCacheEntry struct {
	Version  int                      `json:"version"`
	Key      string                   `json:"key"`
	Width    int                      `json:"width"`
	Height   int                      `json:"height"`
	Variants []imagePipeCachedVariant `json:"variants"`
}

func imagePipeVariantCacheRoot() string {
	base, err := os.UserCacheDir()
	if err != nil || strings.TrimSpace(base) == "" {
		return ""
	}
	return filepath.Join(base, "gosx", "imagepipe-stage")
}

func imagePipeVariantCacheKey(sourceSHA string, widths []int, formats []imagepipe.Format, options imagepipe.EncodeOptions) string {
	formatNames := make([]string, len(formats))
	for i, format := range formats {
		formatNames[i] = string(format)
	}
	payload, err := json.Marshal(struct {
		SourceSHA256   string                  `json:"sourceSha256"`
		Widths         []int                   `json:"widths"`
		Formats        []string                `json:"formats"`
		Quality        string                  `json:"quality"`
		EncoderVersion string                  `json:"encoderVersion"`
		Options        imagepipe.EncodeOptions `json:"options"`
	}{sourceSHA, widths, formatNames, imagePipeVariantCacheQuality, imagePipeVariantCacheEncoderVersion, options})
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func writeImagePipeCacheFile(target string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(target), ".imagepipe-cache-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, target)
}

func storeImagePipeVariantBlob(root string, data []byte) (string, error) {
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	target := filepath.Join(root, "blobs", hash[:2], hash)
	if existing, err := os.ReadFile(target); err == nil && sha256.Sum256(existing) == sum {
		return hash, nil
	}
	return hash, writeImagePipeCacheFile(target, data)
}

func loadImagePipeVariantCache(root, key, source string, width, height int, widths []int, formats []imagepipe.Format, imagesDir string) (buildmanifest.ImageAsset, bool, error) {
	var entry imagePipeVariantCacheEntry
	raw, err := os.ReadFile(filepath.Join(root, "entries", key+".json"))
	if err != nil || json.Unmarshal(raw, &entry) != nil || entry.Version != imagePipeVariantCacheVersion || entry.Key != key || entry.Width != width || entry.Height != height || len(entry.Variants) != len(widths)*len(formats) {
		return buildmanifest.ImageAsset{}, false, nil
	}
	baseName := imageAssetBaseName(source)
	asset := buildmanifest.ImageAsset{Source: source, Width: width, Height: height, Variants: make([]buildmanifest.ImageVariantAsset, 0, len(entry.Variants))}
	for _, cached := range entry.Variants {
		validWidth, validFormat := false, false
		for _, candidate := range widths {
			if cached.Width == candidate {
				validWidth = true
				break
			}
		}
		for _, format := range formats {
			if cached.Format == string(format) {
				validFormat = true
				break
			}
		}
		if !validWidth || !validFormat || len(cached.SHA256) != 64 {
			return buildmanifest.ImageAsset{}, false, nil
		}
		data, err := os.ReadFile(filepath.Join(root, "blobs", cached.SHA256[:2], cached.SHA256))
		if err != nil {
			return buildmanifest.ImageAsset{}, false, nil
		}
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != cached.SHA256 {
			return buildmanifest.ImageAsset{}, false, nil
		}
		format := imagepipe.Format(cached.Format)
		hashed, err := writeHashedWithoutCompressedSidecars(imagesDir, fmt.Sprintf("%s-%dw", baseName, cached.Width), format.Ext(), data)
		if err != nil {
			return buildmanifest.ImageAsset{}, false, err
		}
		asset.Variants = append(asset.Variants, buildmanifest.ImageVariantAsset{Width: cached.Width, Format: cached.Format, HashedAsset: hashed})
	}
	return asset, true, nil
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

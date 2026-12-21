package assetpipe

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"image/color"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/manifest"
)

func TestExecuteIncrementalCacheHitsAndInvalidation(t *testing.T) {
	dir := t.TempDir()
	cacheDir := t.TempDir()
	outDir := t.TempDir()

	pngBytes := writeTestPNG(t, 64, 64, func(x, y int) color.NRGBA {
		return color.NRGBA{R: uint8(x * 4), G: uint8(y * 4), B: 120, A: 255}
	})
	mustWriteBytes(t, filepath.Join(dir, "tex", "albedo.png"), pngBytes)
	mustWriteBytes(t, filepath.Join(dir, "env", "sky.hdr"), writeTestHDR(t, 16, 8, 1, 0.8, 0.5))
	mustWriteBytes(t, filepath.Join(dir, "models", "grid.glb"), buildGridGLB(t, 12))

	report, err := Plan([]string{dir}, Options{})
	if err != nil {
		t.Fatal(err)
	}

	opts := ExecuteOptions{
		Root:      dir,
		OutputDir: outDir,
		CacheDir:  cacheDir,
		IBL:       IBLOptions{CubeSize: 8, Samples: 4, IrradianceSize: 4, BRDFLUTSize: 8, BRDFSamples: 8},
		LOD:       LODOptions{Ratios: []float64{0.5}},
		Texture:   TextureOptions{BlockQuality: "fast"},
	}

	// First run: cold cache misses.
	firstExec, firstReport, err := Execute(report, opts)
	if err != nil {
		t.Fatal(err)
	}
	if firstReport.Totals.Executed == 0 || firstReport.Totals.Cached != 0 {
		t.Fatalf("first run totals unexpected: %+v", firstReport.Totals)
	}
	for _, res := range firstReport.Results {
		if res.Status == StatusExecuted && res.Metrics["cache"] != "miss" {
			t.Errorf("%s %s first run cache metric = %q, want miss", res.Path, res.Action, res.Metrics["cache"])
		}
	}

	// Verify meshopt-compress executed as part of Execute.
	gridAsset := findAsset(t, firstExec, "models/grid.glb")
	var meshoptBuilt bool
	for _, v := range gridAsset.Variants {
		if v.SourceAction == "meshopt-compress" && v.Exists() {
			meshoptBuilt = true
			if _, err := os.Stat(filepath.Join(outDir, filepath.FromSlash(v.URI))); err != nil {
				t.Fatalf("meshopt output missing: %v", err)
			}
		}
	}
	if !meshoptBuilt {
		t.Fatal("meshopt-compress did not produce a built variant in Execute")
	}

	// Second run: same inputs and options -> every executed action hits cache.
	_, secondReport, err := Execute(report, opts)
	if err != nil {
		t.Fatal(err)
	}
	if secondReport.Totals.Cached != secondReport.Totals.Executed || secondReport.Totals.Executed != firstReport.Totals.Executed {
		t.Fatalf("second run totals = %+v, want all %d executed actions cached", secondReport.Totals, firstReport.Totals.Executed)
	}

	// Delete an output file and re-run: cache must restore it cleanly.
	texOut := filepath.Join(outDir, "tex", "albedo.high.bc7-rgba-unorm-srgb.ktx2")
	origBytes, err := os.ReadFile(texOut)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(texOut); err != nil {
		t.Fatal(err)
	}
	_, restoreReport, err := Execute(report, opts)
	if err != nil {
		t.Fatal(err)
	}
	if restoreReport.Totals.Cached != firstReport.Totals.Executed {
		t.Fatalf("restore run cached=%d, want %d", restoreReport.Totals.Cached, firstReport.Totals.Executed)
	}
	restoredBytes, err := os.ReadFile(texOut)
	if err != nil || !bytes.Equal(origBytes, restoredBytes) {
		t.Fatalf("restored output mismatch (err=%v)", err)
	}

	// Change a texture option -> texture-transcode-ktx2 must miss and re-bake, while IBL/LOD/meshopt stay cached.
	optsChanged := opts
	optsChanged.Texture.NoSupercompress = true
	_, optReport, err := Execute(report, optsChanged)
	if err != nil {
		t.Fatal(err)
	}
	for _, res := range optReport.Results {
		if res.Action == "texture-transcode-ktx2" && res.Metrics["cache"] != "miss" {
			t.Errorf("texture-transcode-ktx2 should miss after option change, got %+v", res.Metrics)
		}
		if res.Action == "prefilter-ibl-ggx" && res.Metrics["cache"] != "hit" {
			t.Errorf("prefilter-ibl-ggx should remain cached, got %+v", res.Metrics)
		}
	}

	// Change source content -> texture-transcode-ktx2 must miss.
	pngChanged := writeTestPNG(t, 64, 64, func(x, y int) color.NRGBA {
		return color.NRGBA{R: uint8(x * 3), G: uint8(y * 2), B: 50, A: 255}
	})
	mustWriteBytes(t, filepath.Join(dir, "tex", "albedo.png"), pngChanged)
	_, srcReport, err := Execute(report, optsChanged)
	if err != nil {
		t.Fatal(err)
	}
	for _, res := range srcReport.Results {
		if res.Action == "texture-transcode-ktx2" && res.Metrics["cache"] != "miss" {
			t.Errorf("texture-transcode-ktx2 should miss after source change, got %+v", res.Metrics)
		}
	}

	// NoCache disables cache reads.
	noCacheOpts := opts
	noCacheOpts.NoCache = true
	_, noCacheReport, err := Execute(report, noCacheOpts)
	if err != nil {
		t.Fatal(err)
	}
	if noCacheReport.Totals.Cached != 0 {
		t.Fatalf("NoCache run reported cached=%d, want 0", noCacheReport.Totals.Cached)
	}
}

func TestBuildModelsIncrementalCacheRestoresCleanOutputDir(t *testing.T) {
	src := t.TempDir()
	cacheDir := t.TempDir()
	out1 := t.TempDir()
	out2 := t.TempDir()

	writeSphere(t, src, "hero.glb", sphereFixture{rings: 12, segments: 16})
	opts := BuildOptions{
		Inputs:    []string{src},
		OutputDir: out1,
		LODRatios: []float64{0.5},
		Meshopt:   true,
		CacheDir:  cacheDir,
	}
	m1, err := BuildModels(opts)
	if err != nil {
		t.Fatal(err)
	}

	// Build into a completely fresh output directory sharing the same CacheDir.
	opts.OutputDir = out2
	m2, err := BuildModels(opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(m1.Models) != 1 || len(m2.Models) != 1 || m1.Models[0].Bytes != m2.Models[0].Bytes {
		t.Fatalf("cached model differs: %+v vs %+v", m1.Models, m2.Models)
	}
	for _, lod := range m2.Models[0].LODs {
		b1, err := os.ReadFile(filepath.Join(out1, lod.URI))
		if err != nil {
			t.Fatal(err)
		}
		b2, err := os.ReadFile(filepath.Join(out2, lod.URI))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(b1, b2) {
			t.Fatalf("LOD %s differed between cold and cached output", lod.URI)
		}
	}
	for _, tex := range m2.Models[0].Textures {
		for _, v := range tex.Variants {
			if _, err := os.Stat(filepath.Join(out2, v.URI)); err != nil {
				t.Fatalf("cached texture %s missing from out2: %v", v.URI, err)
			}
		}
	}
}

func TestFilesystemBlobStoreRepairsSameSizeCorruption(t *testing.T) {
	store := filesystemBlobStore{dir: t.TempDir()}
	original := []byte("content addressed bytes")
	sum := sha256.Sum256(original)
	key := hex.EncodeToString(sum[:])
	if err := store.Put(key, original); err != nil {
		t.Fatal(err)
	}
	corrupt := bytes.Repeat([]byte("x"), len(original))
	if bytes.Equal(corrupt, original) {
		t.Fatal("test corruption unexpectedly matches the original")
	}
	if err := os.WriteFile(store.blobPath(key), corrupt, 0600); err != nil {
		t.Fatal(err)
	}
	if err := store.Put(key, original); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(store.blobPath(key))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, original) {
		t.Fatalf("Put left same-size corrupt blob %q, want %q", got, original)
	}
}

func TestBuildCacheUsesPluggableBlobStore(t *testing.T) {
	store := &memoryBlobStore{blobs: map[string][]byte{}}
	cache := openBuildCacheWithBlobStore(t.TempDir(), false, store)
	output := "hero.glb"
	payload := []byte("built model output")
	model := manifest.Model{Name: "hero", URI: output, Bytes: int64(len(payload))}

	if err := cache.storeModel("model-key", model, nil, map[string][]byte{output: payload}); err != nil {
		t.Fatal(err)
	}
	if len(store.blobs) != 2 {
		t.Fatalf("BlobStore received %d entries and blobs, want 2", len(store.blobs))
	}

	// A separate local cache directory must be able to restore using only the
	// shared BlobStore, including the model metadata entry.
	cache = openBuildCacheWithBlobStore(t.TempDir(), false, store)
	outDir := t.TempDir()
	gotModel, _, ok := cache.loadModel("model-key", outDir)
	if !ok {
		t.Fatal("expected model cache hit")
	}
	if gotModel.Name != model.Name {
		t.Fatalf("cached model name = %q, want %q", gotModel.Name, model.Name)
	}
	gotPayload, err := os.ReadFile(filepath.Join(outDir, output))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotPayload, payload) {
		t.Fatalf("restored blob = %q, want %q", gotPayload, payload)
	}
}

type memoryBlobStore struct {
	blobs map[string][]byte
}

func (s *memoryBlobStore) Get(key string) ([]byte, bool, error) {
	data, ok := s.blobs[key]
	return append([]byte(nil), data...), ok, nil
}

func (s *memoryBlobStore) Put(key string, data []byte) error {
	s.blobs[key] = append([]byte(nil), data...)
	return nil
}

func TestBuildModelsIncrementalCacheInvalidatesExternalImage(t *testing.T) {
	src := t.TempDir()
	writeSphere(t, src, "prop.gltf", sphereFixture{rings: 6, segments: 8, external: true})
	imagePath := filepath.Join(src, "albedo.png")
	originalImage, err := os.ReadFile(imagePath)
	if err != nil {
		t.Fatal(err)
	}

	opts := BuildOptions{
		Inputs:     []string{src},
		OutputDir:  t.TempDir(),
		CacheDir:   t.TempDir(),
		NoLOD:      true,
		NoTextures: true,
		NoOptimize: true,
	}
	compareWarmWithClean := func(state string) {
		t.Helper()
		warm, err := BuildModels(opts)
		if err != nil {
			t.Fatalf("warm build with %s image: %v", state, err)
		}

		cleanOpts := opts
		cleanOpts.OutputDir = t.TempDir()
		cleanOpts.CacheDir = t.TempDir()
		cleanOpts.NoCache = true
		clean, err := BuildModels(cleanOpts)
		if err != nil {
			t.Fatalf("clean build with %s image: %v", state, err)
		}
		if !reflect.DeepEqual(warm.Models, clean.Models) {
			t.Fatalf("warm model with %s image differs from clean build:\nwarm:  %+v\nclean: %+v", state, warm.Models, clean.Models)
		}
		for _, rel := range []string{warm.Models[0].URI, "albedo.png"} {
			warmBytes, err := os.ReadFile(filepath.Join(opts.OutputDir, rel))
			if err != nil {
				t.Fatal(err)
			}
			cleanBytes, err := os.ReadFile(filepath.Join(cleanOpts.OutputDir, rel))
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(warmBytes, cleanBytes) {
				t.Fatalf("warm %s output with %s image differs from clean build", rel, state)
			}
		}
	}

	compareWarmWithClean("original")
	changedImage := writeTestPNG(t, 64, 64, func(x, y int) color.NRGBA {
		return color.NRGBA{R: uint8(255 - x*3), G: uint8(y * 2), B: 30, A: 255}
	})
	if bytes.Equal(changedImage, originalImage) {
		t.Fatal("changed image fixture unexpectedly matches original")
	}
	mustWriteBytes(t, imagePath, changedImage)
	compareWarmWithClean("changed")

	if err := os.Remove(imagePath); err != nil {
		t.Fatal(err)
	}
	mustWriteBytes(t, imagePath, originalImage)
	compareWarmWithClean("restored")
}

func TestComputeModelCacheKeyPortableAcrossInputPaths(t *testing.T) {
	options := BuildOptions{NoLOD: true, NoTextures: true}
	source := []byte("same model content")
	resolve := func(string) ([]byte, error) { return nil, os.ErrNotExist }
	first := computeModelCacheKey(options, BuildInput{Path: "/workspace/one/models/hero.glb", Name: "hero"}, source, resolve)
	second := computeModelCacheKey(options, BuildInput{Path: "/workspace/two/models/hero.glb", Name: "hero"}, source, resolve)
	if first != second {
		t.Fatalf("cache keys differ across workspace paths: %q != %q", first, second)
	}
	changed := computeModelCacheKey(options, BuildInput{Path: "/workspace/two/models/hero.glb", Name: "hero"}, []byte("changed model content"), resolve)
	if first == changed {
		t.Fatal("cache key did not change when source content changed")
	}
}

func TestBuildCachePruneUsesLRUAndRetainsReferencedBlobs(t *testing.T) {
	cacheDir := t.TempDir()
	cache := openBuildCache(cacheDir, false)
	shared := []byte("shared artifact")
	oldOnly := []byte("old output that can be pruned")
	newOnly := []byte("new output retained")
	if err := cache.storeAction("old", "build", actionOutcome{}, map[string][]byte{
		"shared.bin": shared,
		"old.bin":    oldOnly,
	}, nil); err != nil {
		t.Fatal(err)
	}
	if err := cache.storeAction("new", "build", actionOutcome{}, map[string][]byte{
		"shared.bin": shared,
		"new.bin":    newOnly,
	}, nil); err != nil {
		t.Fatal(err)
	}

	oldTime := time.Unix(100, 0)
	newTime := time.Unix(200, 0)
	oldEntry := cache.entryPath("actions", "old")
	newEntry := cache.entryPath("actions", "new")
	oldHash := sha256.Sum256(oldOnly)
	oldBlob := (filesystemBlobStore{dir: cacheDir}).blobPath(hex.EncodeToString(oldHash[:]))
	sharedHash := sha256.Sum256(shared)
	sharedBlob := (filesystemBlobStore{dir: cacheDir}).blobPath(hex.EncodeToString(sharedHash[:]))
	newHash := sha256.Sum256(newOnly)
	newBlob := (filesystemBlobStore{dir: cacheDir}).blobPath(hex.EncodeToString(newHash[:]))
	for _, name := range []string{oldEntry, oldBlob, sharedBlob} {
		if err := os.Chtimes(name, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{newEntry, newBlob} {
		if err := os.Chtimes(name, newTime, newTime); err != nil {
			t.Fatal(err)
		}
	}
	entryInfo, err := os.Stat(oldEntry)
	if err != nil {
		t.Fatal(err)
	}
	blobInfo, err := os.Stat(oldBlob)
	if err != nil {
		t.Fatal(err)
	}
	total := cacheDirectoryBytes(t, cacheDir)
	wantFreed := entryInfo.Size() + blobInfo.Size()
	freed, err := cache.Prune(total - wantFreed)
	if err != nil {
		t.Fatal(err)
	}
	if freed != wantFreed {
		t.Fatalf("Prune freed %d bytes, want %d", freed, wantFreed)
	}
	for _, name := range []string{oldEntry, oldBlob} {
		if _, err := os.Stat(name); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("old cache file %s still exists (err=%v)", name, err)
		}
	}
	for _, name := range []string{newEntry, sharedBlob, newBlob} {
		if _, err := os.Stat(name); err != nil {
			t.Errorf("retained cache file %s missing: %v", name, err)
		}
	}
}

func TestBuildCachePruneSkipsTemporaryAndActiveFiles(t *testing.T) {
	cacheDir := t.TempDir()
	cache := openBuildCache(cacheDir, false)
	tempName := filepath.Join(cacheDir, "actions", ".tmp-writing")
	activeName := filepath.Join(cacheDir, "misc", "active.bin")
	ordinaryName := filepath.Join(cacheDir, "misc", "old.bin")
	for name, data := range map[string][]byte{
		tempName:     []byte("temp"),
		activeName:   []byte("active"),
		ordinaryName: []byte("ordinary"),
	} {
		if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	deactivate := markCacheFileActive(activeName)
	freed, err := cache.Prune(0)
	deactivate()
	if err != nil {
		t.Fatal(err)
	}
	if freed != int64(len("ordinary")) {
		t.Fatalf("Prune freed %d bytes, want %d", freed, len("ordinary"))
	}
	for _, name := range []string{tempName, activeName} {
		if _, err := os.Stat(name); err != nil {
			t.Errorf("protected file %s missing: %v", name, err)
		}
	}
	if _, err := os.Stat(ordinaryName); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ordinary file survived prune (err=%v)", err)
	}
}

func TestBuildCachePruneRejectsNegativeLimit(t *testing.T) {
	if _, err := openBuildCache(t.TempDir(), false).Prune(-1); err == nil {
		t.Fatal("Prune accepted a negative byte limit")
	}
}

func cacheDirectoryBytes(t *testing.T, root string) int64 {
	t.Helper()
	var total int64
	if err := filepath.WalkDir(root, func(name string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || strings.HasPrefix(entry.Name(), ".tmp-") {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			total += info.Size()
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return total
}

func TestPlanDetectsMorphTargetsInSkinManifest(t *testing.T) {
	dir := t.TempDir()
	mustWriteBytes(t, filepath.Join(dir, "models", "face.glb"), buildTestGLB(t, map[string]any{
		"asset": map[string]any{"version": "2.0"},
		"meshes": []map[string]any{{
			"primitives": []map[string]any{{
				"attributes": map[string]any{"POSITION": 0},
				"targets": []map[string]any{
					{"POSITION": 1},
					{"POSITION": 2},
				},
			}},
		}},
		"nodes": []map[string]any{{"mesh": 0}},
	}))

	report, err := Plan([]string{dir}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	face := findAsset(t, report, "models/face.glb")
	if face.GLTF == nil || face.GLTF.MorphTargets != 2 {
		t.Fatalf("GLTFInfo.MorphTargets = %+v, want 2", face.GLTF)
	}
	si, ok := report.SkinManifest["models/face.glb"]
	if !ok {
		t.Fatalf("expected models/face.glb in SkinManifest: %v", report.SkinManifest)
	}
	if si.Skinned || !si.MorphTargets {
		t.Fatalf("SkinInfo = %+v, want Skinned=false MorphTargets=true", si)
	}
	if !strings.Contains(SupportedActions()[0], "build") {
		t.Fatalf("unexpected SupportedActions: %v", SupportedActions())
	}
}

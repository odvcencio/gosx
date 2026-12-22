package main

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"m31labs.dev/gosx/island"
)

// stageSceneChunkIndex writes the Scene3D chunk index when an exported page
// names it, and adds every chunk the index names to the files to stage.
func stageSceneChunkIndex(manifest *BuildManifest, outputDir string, refs []string) ([]string, error) {
	at := slices.IndexFunc(refs, func(ref string) bool {
		file := path.Base(ref)
		return strings.HasPrefix(file, "scene3d-chunks.") && strings.HasSuffix(file, ".json")
	})
	if at < 0 || manifest == nil {
		return refs, nil
	}
	ref := refs[at]
	name, data, files, err := island.BuildSceneChunkIndex(manifest)
	if err != nil {
		return nil, fmt.Errorf("scene chunk index: %w", err)
	}
	if name != path.Base(ref) {
		return nil, fmt.Errorf("a page names %s, but this build has the index %s", ref, name)
	}
	target, ok := exportRuntimeOutputPath(outputDir, ref)
	if !ok {
		return nil, fmt.Errorf("invalid scene chunk index path %q", ref)
	}
	if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(target, data, 0644); err != nil {
		return nil, err
	}
	refs = slices.Delete(slices.Clone(refs), at, at+1)
	return append(refs, files...), nil
}

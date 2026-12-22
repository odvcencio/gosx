package main

import (
	"slices"
	"strings"
	"testing"

	"golang.org/x/net/html"
)

const chunkFilesPage = `<html><head></head><body><script data-gosx-script="feature-scene3d" ` +
	`data-gosx-scene3d-files-url="/gosx/assets/runtime/bootstrap-feature-scene3d-,controls.ab12.js,input.cd34.js"></script></body></html>`

func TestExportStagesEveryListedChunk(t *testing.T) {
	refs := map[string]struct{}{}
	addExportRuntimeAssetRefs(refs, chunkFilesPage)
	want := []string{
		"/gosx/assets/runtime/bootstrap-feature-scene3d-controls.ab12.js",
		"/gosx/assets/runtime/bootstrap-feature-scene3d-input.cd34.js",
	}
	if got := sortedExportRuntimeAssetRefs(refs); !slices.Equal(got, want) {
		t.Fatalf("refs = %q, want %q", got, want)
	}
}

func TestStaticExportRewritesTheStartOfTheChunkList(t *testing.T) {
	out, err := rewriteStaticExportHTMLWith("/docs/guide", chunkFilesPage, staticRewriteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	root, err := html.Parse(strings.NewReader(out))
	if err != nil {
		t.Fatal(err)
	}
	want := `data-gosx-scene3d-files-url="../../gosx/assets/runtime/bootstrap-feature-scene3d-,controls.ab12.js,input.cd34.js"`
	if root == nil || !strings.Contains(out, want) {
		t.Fatalf("page = %s", out)
	}
}

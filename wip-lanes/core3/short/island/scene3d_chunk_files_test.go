package island

import (
	"regexp"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/basepath"
	"m31labs.dev/gosx/internal/scenechunks"
)

var chunkFilesValue = regexp.MustCompile(scenechunks.FilesAttr + `="([^"]*)"`)

// listedChunks returns the chunk addresses a page lists in its one attribute.
func listedChunks(page string) []string {
	found := chunkFilesValue.FindStringSubmatch(page)
	if found == nil {
		return nil
	}
	return scenechunks.SplitFiles(found[1])
}

func TestScenePageListsItsChunksInOneAttribute(t *testing.T) {
	page := chunkIndexPage(t, "/gosx/assets", `{"controls":"orbit"}`)
	if got := len(chunkFilesValue.FindAllString(page, -1)); got != 1 {
		t.Fatalf("page has %d file lists: %s", got, page)
	}
	if other := regexp.MustCompile(`data-gosx-scene3d-[a-z0-9-]+-url="/gosx/assets/runtime/bootstrap-feature-scene3d-[^",]*"`).FindString(page); other != "" {
		t.Errorf("a listed chunk has an attribute of its own: %s", other)
	}
	listed := listedChunks(page)
	if want := "/gosx/assets/runtime/bootstrap-feature-scene3d-controls.c1.js"; !slices.Contains(listed, want) {
		t.Errorf("page does not list %s: %q", want, listed)
	}
	prefixed := basepath.HTML("/play", page)
	for _, address := range listedChunks(prefixed) {
		if !strings.HasPrefix(address, "/play/gosx/") {
			t.Errorf("base path did not reach %s", address)
		}
	}
	if len(listedChunks(prefixed)) != len(listed) {
		t.Errorf("base path changed the list: %q", listedChunks(prefixed))
	}
}

// expandChunkFiles writes a page's file list out as one address for each chunk,
// so that a test can name the chunk it means.
func expandChunkFiles(page string) string {
	return chunkFilesValue.ReplaceAllStringFunc(page, func(attr string) string {
		var out []string
		for _, address := range scenechunks.SplitFiles(chunkFilesValue.FindStringSubmatch(attr)[1]) {
			key, _, _ := strings.Cut(address[strings.LastIndex(address, "bootstrap-feature-scene3d-")+len("bootstrap-feature-scene3d-"):], ".")
			out = append(out, `data-gosx-scene3d-`+key+`-url="`+address+`"`)
		}
		return strings.Join(out, " ")
	})
}

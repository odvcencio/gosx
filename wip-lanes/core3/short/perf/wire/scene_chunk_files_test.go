package wire

import (
	"net/url"
	"slices"
	"testing"
)

func TestScanFollowsEveryListedChunk(t *testing.T) {
	page, _ := url.Parse("http://example.test/")
	body := []byte(`<script data-gosx-scene3d-files-url="/gosx/assets/runtime/bootstrap-feature-scene3d-,controls.ab12.js,input.cd34.js"></script>`)
	refs, _, err := scanHTML(body, page)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, ref := range refs {
		got = append(got, ref.href)
	}
	want := []string{
		"/gosx/assets/runtime/bootstrap-feature-scene3d-controls.ab12.js",
		"/gosx/assets/runtime/bootstrap-feature-scene3d-input.cd34.js",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("refs = %q, want %q", got, want)
	}
}

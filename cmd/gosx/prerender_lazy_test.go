package main

import "testing"

func TestPrerenderRecordsPageLazyChunks(t *testing.T) {
	const page = `<script id="gosx-manifest" type="application/json">{"lazyChunks":{"scene3d-terrain":"/game/gosx/terrain.0123456789abcdef.js"}}</script>`
	chunks, err := routeLazyChunksFromHTML(page)
	if err != nil {
		t.Fatal(err)
	}
	if chunks["scene3d-terrain"] != "/game/gosx/terrain.0123456789abcdef.js" {
		t.Fatal(chunks)
	}
	refs := map[string]struct{}{}
	addExportRuntimeAssetRefs(refs, `<script id="gosx-manifest" type="application/json">{"lazyChunks":{"scene3d-terrain":"/gosx/terrain.0123456789abcdef.js"}}</script>`)
	if _, ok := refs["/gosx/terrain.0123456789abcdef.js"]; !ok {
		t.Fatal("lazy asset will not be staged", refs)
	}
	if _, err := routeLazyChunksFromHTML(`<script id="gosx-manifest" type="application/json">{</script>`); err == nil {
		t.Fatal("malformed manifest accepted")
	}
}

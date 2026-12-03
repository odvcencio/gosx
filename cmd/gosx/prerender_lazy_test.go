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

func TestDropBuildOnlyManifestFieldsRemovesLazyChunks(t *testing.T) {
	for _, tc := range []struct{ name, in, want string }{
		{"middle", `{"a":1,"lazyChunks":{"x":"/gosx/x.js"},"b":2}`, `{"a":1,"b":2}`},
		{"last", `{"a":1,"lazyChunks":{"x":"/gosx/x.js"}}`, `{"a":1}`},
		{"first", `{"lazyChunks":{"x":"/gosx/x.js"},"b":2}`, `{"b":2}`},
		{"only", `{"lazyChunks":{"x":"/gosx/x.js"}}`, `{}`},
		{"absent", `{"a":1,"b":{"lazyChunks":3}}`, `{"a":1,"b":{"lazyChunks":3}}`},
		{"not an object", `[1,2]`, `[1,2]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const open, close = `<p>x</p><script id="gosx-manifest" type="application/json">`, `</script><p>y</p>`
			got := dropBuildOnlyManifestFields(open + tc.in + close)
			if got != open+tc.want+close {
				t.Fatalf("got %s, want %s", got, open+tc.want+close)
			}
		})
	}
}

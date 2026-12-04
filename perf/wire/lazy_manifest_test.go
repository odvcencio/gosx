package wire

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestManifestOnlyLazyChunksCountOnceWithoutEagerCost(t *testing.T) {
	for _, route := range []string{"/", "/nested/page/"} {
		t.Run(route, func(t *testing.T) {
			const eager = "/gosx/eager.0123456789abcdef.js"
			const lazy = "/gosx/lazy.0123456789abcdef.js"
			requests := map[string]int{}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests[r.URL.Path]++
				w.Header().Set("Content-Type", "application/javascript")
				switch r.URL.Path {
				case route:
					w.Header().Set("Content-Type", "text/html")
					prefix := ""
					if route != "/" {
						prefix = "../.."
					}
					fmt.Fprintf(w, `<script src="%s"></script><script id="gosx-manifest" type="application/json">{"lazyChunks":{"scene3d-command":"%s%s","duplicate":"%s%s","also-eager":"%s"}}</script>`, eager, prefix, lazy, prefix, lazy, eager)
				case eager:
					fmt.Fprint(w, "eager();")
				case lazy:
					fmt.Fprint(w, "lazy();")
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			report, err := Crawl(context.Background(), Options{}, "fixture", srv.URL, route)
			if err != nil {
				t.Fatal(err)
			}
			if report.LazyWireBytes != 7 || report.WireBytes[KindScript] != 8 || report.Requests != 2 {
				t.Fatalf("lazy=%d eagerJS=%d eagerRequests=%d", report.LazyWireBytes, report.WireBytes[KindScript], report.Requests)
			}
			if requests[lazy] != 1 || requests[eager] != 1 {
				t.Fatal(requests)
			}
		})
	}
}

func TestDeferredSceneTemplateScriptsAreLazy(t *testing.T) {
	refs, _, err := scanHTML([]byte(`<template id="gosx-deferred-scene3d"><script src="/gosx/scene.0123456789abcdef.js"></script></template>`), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(refs) != 1 || refs[0].kind != KindLazyScript {
		t.Fatalf("deferred scene counted as eager: %+v", refs)
	}
}

package wire

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// A page that links to itself marks that link without the navigation runtime
// (client/runtime/host/navigation-loader.ts, tested there and in the browser),
// so the runtime stays out of the page's own totals. If the loader ever fetches
// it while the page opens again, count it here.
func TestSelfLinkLeavesTheNavigationRuntimeOnDemand(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(`<html><head><script data-gosx-navigation="true" defer src="/loader.js" data-gosx-navigation-runtime-url="/gosx/runtime.js"></script></head>` +
				`<body><a href="/" data-gosx-link>Home</a></body></html>`))
			return
		}
		w.Header().Set("Content-Type", "application/javascript")
		_, _ = w.Write([]byte(strings.Repeat("x", 100)))
	}))
	defer server.Close()
	route, err := Crawl(context.Background(), Options{}, "app", server.URL, "/")
	if err != nil {
		t.Fatal(err)
	}
	for _, resource := range route.Resources {
		if strings.HasSuffix(resource.URL, "/runtime.js") {
			if resource.Kind != "lazy-js" {
				t.Fatalf("runtime counted as %q, want lazy-js", resource.Kind)
			}
			return
		}
	}
	t.Fatalf("runtime not listed: %+v", route.Resources)
}

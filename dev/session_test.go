package dev

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"m31labs.dev/gosx/session"
)

func TestDevProxyPreservesHostForCSRF(t *testing.T) {
	m, err := session.New("dev-origin-session-secret", session.Options{})
	if err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(m.Middleware(m.Protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "app.example" {
			t.Errorf("upstream Host = %q, want browser-facing host", r.Host)
		}
		w.WriteHeader(http.StatusNoContent)
	}))))
	defer upstream.Close()
	s := &Server{Dir: t.TempDir(), BuildDir: t.TempDir(), ProxyTarget: upstream.URL}
	s.SetProxyTarget(upstream.URL)
	h := s.Handler()
	for _, tc := range []struct {
		name, origin, site string
		want               int
	}{
		{"same origin", "http://app.example", "same-origin", 204},
		{"origin only", "http://app.example", "", 204},
		{"metadata only", "", "same-origin", 204},
		{"foreign origin", "https://foreign.example", "same-origin", 403},
		{"cross site", "", "cross-site", 403},
		{"missing metadata and token", "", "", 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "http://app.example/form", nil)
			r.Header.Set("Origin", tc.origin)
			r.Header.Set("Sec-Fetch-Site", tc.site)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.want {
				t.Fatalf("POST status = %d, want %d", w.Code, tc.want)
			}
		})
	}
}

// TestDevProxyKeepsQueryAndForwardingHeaders sends what a Rewrite hook drops by
// default: a query that net/url can't parse, and forwarding headers.
func TestDevProxyKeepsQueryAndForwardingHeaders(t *testing.T) {
	var got string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Host + r.RequestURI
		for _, name := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "Accept-Encoding", "Te", "User-Agent"} {
			if values, ok := r.Header[name]; ok {
				got += fmt.Sprintf(" %s=%q", name, values)
			}
		}
	}))
	defer upstream.Close()
	s := &Server{Dir: t.TempDir(), BuildDir: t.TempDir()}
	s.SetProxyTarget(upstream.URL + "/base/?from=target")
	for _, tc := range []struct {
		name, target string
		header       http.Header
		want         string
	}{
		{"plain", "/a%2Fb?q=1", http.Header{}, `app.example/base/a%2Fb?from=target&q=1 X-Forwarded-For=["192.0.2.1"] Accept-Encoding=["gzip"]`},
		{"behind a proxy", "/x?a=1;b=2&c=%zz", http.Header{
			"Forwarded": {"proto=https"}, "X-Forwarded-For": {"10.0.0.1", "10.0.0.2"}, "X-Forwarded-Host": {"public.example"},
			"X-Forwarded-Proto": {"https"}, "Accept-Encoding": {"br"}, "Te": {"trailers"}, "User-Agent": {"test"},
		}, `app.example/base/x?from=target&a=1;b=2&c=%zz Forwarded=["proto=https"] X-Forwarded-For=["10.0.0.1, 10.0.0.2, 192.0.2.1"]` +
			` X-Forwarded-Host=["public.example"] X-Forwarded-Proto=["https"] Accept-Encoding=["gzip"] Te=["trailers"] User-Agent=["test"]`},
		{"meant for the proxy", "/x", http.Header{
			"Connection": {"close, x-forwarded-for", "X-Forwarded-Host"}, "X-Forwarded-For": {"10.0.0.1"}, "X-Forwarded-Host": {"public.example"},
			"X-Forwarded-Proto": {"https"},
		}, `app.example/base/x?from=target X-Forwarded-For=["192.0.2.1"] X-Forwarded-Proto=["https"] Accept-Encoding=["gzip"]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "http://app.example"+tc.target, nil)
			r.Header = tc.header
			w := httptest.NewRecorder()
			s.Handler().ServeHTTP(w, r)
			if w.Code != http.StatusOK || got != tc.want {
				t.Errorf("status %d; the app received\n%s\nwant\n%s", w.Code, got, tc.want)
			}
		})
	}
}

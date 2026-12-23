package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

// A server marks a failed page no-store. The exporter must not take it for a
// private page, which it leaves out of the site without an error.
func TestExportTellsAFailedPageFromAPrivateOne(t *testing.T) {
	for _, tc := range []struct {
		status  int
		header  string
		private bool
	}{
		{http.StatusInternalServerError, "no-store", false},
		{http.StatusServiceUnavailable, "private, no-store", false},
		{http.StatusOK, "no-store", true},
		{http.StatusNotFound, "private", true},
		{http.StatusOK, "public, max-age=60", false},
	} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Cache-Control", tc.header)
			w.WriteHeader(tc.status)
		}))
		_, status, _, err := fetchExportPageResponse(s.Client(), s.URL)
		s.Close()
		if errors.Is(err, errPrivateExportPage) != tc.private || status != tc.status {
			t.Errorf("%d %q: status=%d err=%v", tc.status, tc.header, status, err)
		}
	}
}

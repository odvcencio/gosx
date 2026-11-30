package session

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCSRFRejectsURLQueryTokenFallback(t *testing.T) {
	mgr := MustNew("0123456789abcdef0123456789abcdef", Options{})
	handler := mgr.Middleware(mgr.Protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			Current(r).Set("form", "active")
			_, _ = io.WriteString(w, Token(r))
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})))

	getRec := httptest.NewRecorder()
	getReq := httptest.NewRequest(http.MethodGet, "/form", nil)
	handler.ServeHTTP(getRec, getReq)
	token := strings.TrimSpace(getRec.Body.String())
	if token == "" {
		t.Fatal("missing CSRF token")
	}

	postReq := httptest.NewRequest(http.MethodPost, "/form?csrf_token="+token, strings.NewReader("name=Ada"))
	postReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	for _, c := range getRec.Result().Cookies() {
		postReq.AddCookie(c)
	}
	postRec := httptest.NewRecorder()
	handler.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusForbidden {
		t.Fatalf("query CSRF token returned %d, want %d", postRec.Code, http.StatusForbidden)
	}
}

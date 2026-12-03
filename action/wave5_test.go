package action

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestResultErrorNilStatusAndRedirectOK(t *testing.T) {
	var nilErr *ResultError
	if got := nilErr.StatusCode(); got != http.StatusBadRequest {
		t.Fatalf("nil StatusCode() = %d, want %d", got, http.StatusBadRequest)
	}
	redir := Redirect("/next")
	if got := redir.ActionResult(); !got.OK || got.Redirect != "/next" {
		t.Fatalf("Redirect.ActionResult() = %+v, want OK=true Redirect=/next", got)
	}
	fail := Error(http.StatusConflict, "nope")
	if got := fail.ActionResult(); got.OK {
		t.Fatalf("Error.ActionResult().OK = true, want false")
	}
}

func TestRegistryHTTPFormDataExcludesURLQueryInjection(t *testing.T) {
	reg := NewRegistry()
	var seen map[string]string
	reg.Register("update", func(ctx *Context) error {
		seen = ctx.FormData
		return nil
	})

	req := httptest.NewRequest(http.MethodPost, "/gosx/action/update?role=admin&name=query", strings.NewReader("name=body"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.SetPathValue("name", "update")
	rec := httptest.NewRecorder()
	reg.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if seen["name"] != "body" {
		t.Fatalf("FormData[name] = %q, want body", seen["name"])
	}
	if _, injected := seen["role"]; injected {
		t.Fatalf("URL query injected role into FormData: %+v", seen)
	}
}

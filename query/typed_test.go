package query

import (
	"context"
	"encoding/json"
	"errors"
	"go/parser"
	"go/token"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

type searchInput struct {
	Q    string   `json:"q"`
	Page int      `json:"page"`
	Open bool     `json:"open"`
	Tags []string `json:"tags"`
}

func (s *searchInput) DecodeQuery(v Values) error {
	page, err := v.Int("page", 1)
	if err != nil {
		return err
	}
	open, err := v.Bool("open", false)
	if err != nil {
		return err
	}
	s.Q = v.String("q", "")
	s.Page = page
	s.Open = open
	s.Tags = v.Strings("tags")
	return nil
}

func (s searchInput) EncodeQuery() (url.Values, error) {
	v := url.Values{}
	if s.Q != "" {
		v.Set("q", s.Q)
	}
	if s.Page > 0 && s.Page != 1 {
		v.Set("page", intString(s.Page))
	}
	if s.Open {
		v.Set("open", "true")
	}
	for _, tag := range s.Tags {
		v.Add("tags", tag)
	}
	return v, nil
}

func intString(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

type searchOutput struct {
	Total int      `json:"total"`
	Items []string `json:"items"`
}

func TestTypedFileDoesNotImportReflect(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "typed.go", nil, parser.ImportsOnly)
	if err != nil {
		t.Fatalf("parse typed.go: %v", err)
	}
	for _, imp := range file.Imports {
		if strings.Trim(imp.Path.Value, `"`) == "reflect" {
			t.Fatal("query/typed.go must not import reflect")
		}
	}
}

func TestTypedCallAndHTTPZeroReflectCodec(t *testing.T) {
	q := NewTyped[searchInput, searchOutput](
		"search",
		func(_ context.Context, in searchInput) (searchOutput, error) {
			return searchOutput{
				Total: in.Page * 10,
				Items: append([]string{in.Q}, in.Tags...),
			}, nil
		},
		WithValidator[searchInput, searchOutput](func(in searchInput) error {
			if in.Page < 1 {
				return errors.New("page must be >= 1")
			}
			return nil
		}),
		WithTags[searchInput, searchOutput]("catalog", "search"),
	)

	direct, err := q.Call(context.Background(), searchInput{Q: "wasm", Page: 2, Open: true, Tags: []string{"go", "3d"}})
	if err != nil {
		t.Fatalf("Call: %v", err)
	}
	if direct.Total != 20 || !reflect.DeepEqual(direct.Items, []string{"wasm", "go", "3d"}) {
		t.Fatalf("unexpected direct output: %+v", direct)
	}

	targetURL, err := q.EncodeURL("/gosx/query/search", searchInput{Q: "ssr", Page: 3, Open: true, Tags: []string{"a", "b"}})
	if err != nil {
		t.Fatalf("EncodeURL: %v", err)
	}

	reg := NewTypedRegistry()
	RegisterTyped(reg, q)

	req := httptest.NewRequest(http.MethodGet, targetURL, nil)
	w := httptest.NewRecorder()
	reg.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("GET status = %d body=%s", w.Code, w.Body.String())
	}
	var env struct {
		OK   bool         `json:"ok"`
		Data searchOutput `json:"data"`
		Tags []string     `json:"tags"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !env.OK || env.Data.Total != 30 || !reflect.DeepEqual(env.Data.Items, []string{"ssr", "a", "b"}) {
		t.Fatalf("unexpected GET envelope: %+v", env)
	}
	if !reflect.DeepEqual(env.Tags, []string{"catalog", "search"}) {
		t.Fatalf("unexpected tags: %+v", env.Tags)
	}

	// POST JSON payload & validation error path
	postBad := httptest.NewRequest(http.MethodPost, "/gosx/query/search", strings.NewReader(`{"q":"x","page":0}`))
	postBad.Header.Set("Content-Type", "application/json")
	wBad := httptest.NewRecorder()
	reg.ServeHTTP(wBad, postBad)
	if wBad.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 on validation error, got %d body=%s", wBad.Code, wBad.Body.String())
	}

	// Invalid query param reports field error with 400
	badQuery := httptest.NewRequest(http.MethodGet, "/gosx/query/search?page=abc", nil)
	wBadQuery := httptest.NewRecorder()
	reg.ServeHTTP(wBadQuery, badQuery)
	if wBadQuery.Code != http.StatusBadRequest || !strings.Contains(wBadQuery.Body.String(), "page") {
		t.Fatalf("expected 400 naming field page, got %d body=%s", wBadQuery.Code, wBadQuery.Body.String())
	}
}

func TestTypedQueryHidesInternalErrors(t *testing.T) {
	const sentinel = "internal-db-host-sentinel"
	q := NewTyped[searchInput, searchOutput]("search", func(ctx context.Context, in searchInput) (searchOutput, error) {
		return searchOutput{}, errors.New("database at " + sentinel + " unreachable")
	})
	req := httptest.NewRequest(http.MethodGet, "/gosx/query/search?q=x", nil)
	w := httptest.NewRecorder()
	q.ServeHTTP(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", w.Code)
	}
	if strings.Contains(w.Body.String(), sentinel) {
		t.Fatalf("internal error leaked to client: %s", w.Body.String())
	}
	var envelope struct {
		OK      bool   `json:"ok"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.OK || envelope.Message != "internal error" {
		t.Fatalf("envelope = %+v", envelope)
	}

	validated := NewTyped[searchInput, searchOutput]("search", func(ctx context.Context, in searchInput) (searchOutput, error) {
		return searchOutput{}, nil
	}, WithValidator[searchInput, searchOutput](func(in searchInput) error {
		return errors.New("field q is required")
	}))
	w = httptest.NewRecorder()
	validated.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/gosx/query/search", nil))
	if w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("validation status = %d, want 422", w.Code)
	}
	if !strings.Contains(w.Body.String(), "field q") {
		t.Fatalf("validation message lost: %s", w.Body.String())
	}
}

func TestTypedQueryUnencodableResultReturns500(t *testing.T) {
	nanQuery := NewTyped[searchInput, float64]("ratio", func(ctx context.Context, in searchInput) (float64, error) {
		return math.NaN(), nil
	})
	w := httptest.NewRecorder()
	nanQuery.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/gosx/query/ratio", nil))
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("NaN status = %d, want 500: %s", w.Code, w.Body.String())
	}
	var envelope struct {
		OK      bool   `json:"ok"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("500 body is not a decodable envelope: %v", err)
	}
	if envelope.OK {
		t.Fatalf("envelope = %+v", envelope)
	}

	okQuery := NewTyped[searchInput, float64]("ratio", func(ctx context.Context, in searchInput) (float64, error) {
		return 1.5, nil
	})
	w = httptest.NewRecorder()
	okQuery.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/gosx/query/ratio", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("finite status = %d, want 200", w.Code)
	}
}

func TestTypedEncodeURLInsertsParamsBeforeFragment(t *testing.T) {
	q := NewTyped[searchInput, searchOutput]("search", func(ctx context.Context, in searchInput) (searchOutput, error) {
		return searchOutput{}, nil
	})
	for _, base := range []string{"/search#results", "/search?view=list#results"} {
		encoded, err := q.EncodeURL(base, searchInput{Q: "shoes"})
		if err != nil {
			t.Fatal(err)
		}
		parsed, err := url.Parse(encoded)
		if err != nil {
			t.Fatal(err)
		}
		if parsed.Fragment != "results" {
			t.Fatalf("base %q: fragment = %q, want results (%s)", base, parsed.Fragment, encoded)
		}
		if parsed.Query().Get("q") != "shoes" {
			t.Fatalf("base %q: query = %q (%s)", base, parsed.RawQuery, encoded)
		}
		if strings.Contains(base, "view=list") && parsed.Query().Get("view") != "list" {
			t.Fatalf("base %q: existing query lost (%s)", base, encoded)
		}
	}
}

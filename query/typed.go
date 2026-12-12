package query

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
)

const defaultMaxQueryBodyBytes = 1024 * 1024

// Values wraps url.Values to provide compile-time typed, zero-reflect
// extraction helpers for typed query codecs.
type Values struct {
	raw url.Values
}

// NewValues wraps raw url.Values.
func NewValues(raw url.Values) Values {
	return Values{raw: raw}
}

// Raw returns the underlying url.Values.
func (v Values) Raw() url.Values {
	return v.raw
}

// Has reports whether key is present in the query parameters.
func (v Values) Has(key string) bool {
	return v.raw.Has(key)
}

// String returns the parameter for key, or def if missing.
func (v Values) String(key, def string) string {
	if !v.raw.Has(key) {
		return def
	}
	return v.raw.Get(key)
}

// Int parses key as a base-10 int, returning def when key is absent.
func (v Values) Int(key string, def int) (int, error) {
	if !v.raw.Has(key) {
		return def, nil
	}
	raw := strings.TrimSpace(v.raw.Get(key))
	n, err := strconv.Atoi(raw)
	if err != nil {
		return 0, fmt.Errorf("query: field %q: invalid integer %q", key, raw)
	}
	return n, nil
}

// Int64 parses key as a base-10 int64, returning def when key is absent.
func (v Values) Int64(key string, def int64) (int64, error) {
	if !v.raw.Has(key) {
		return def, nil
	}
	raw := strings.TrimSpace(v.raw.Get(key))
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("query: field %q: invalid integer %q", key, raw)
	}
	return n, nil
}

// Uint64 parses key as a base-10 uint64, returning def when key is absent.
func (v Values) Uint64(key string, def uint64) (uint64, error) {
	if !v.raw.Has(key) {
		return def, nil
	}
	raw := strings.TrimSpace(v.raw.Get(key))
	n, err := strconv.ParseUint(raw, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("query: field %q: invalid unsigned integer %q", key, raw)
	}
	return n, nil
}

// Float64 parses key as a float64, returning def when key is absent.
func (v Values) Float64(key string, def float64) (float64, error) {
	if !v.raw.Has(key) {
		return def, nil
	}
	raw := strings.TrimSpace(v.raw.Get(key))
	f, err := strconv.ParseFloat(raw, 64)
	if err != nil {
		return 0, fmt.Errorf("query: field %q: invalid number %q", key, raw)
	}
	return f, nil
}

// Bool parses key as a boolean, returning def when key is absent.
// Bare presence (`?flag`) and `"on"` evaluate to true.
func (v Values) Bool(key string, def bool) (bool, error) {
	if !v.raw.Has(key) {
		return def, nil
	}
	raw := strings.TrimSpace(v.raw.Get(key))
	if raw == "" || strings.EqualFold(raw, "on") {
		return true, nil
	}
	b, err := strconv.ParseBool(raw)
	if err != nil {
		return false, fmt.Errorf("query: field %q: invalid bool %q", key, raw)
	}
	return b, nil
}

// Strings splits repeated and comma-separated values for key.
func (v Values) Strings(key string) []string {
	if !v.raw.Has(key) {
		return nil
	}
	var out []string
	for _, entry := range v.raw[key] {
		for _, part := range strings.Split(entry, ",") {
			if part = strings.TrimSpace(part); part != "" {
				out = append(out, part)
			}
		}
	}
	return out
}

// QueryDecoder can be implemented by typed query input structs to decode
// url.Values without reflection.
type QueryDecoder interface {
	DecodeQuery(Values) error
}

// QueryEncoder can be implemented by typed query input structs to encode
// url.Values without reflection.
type QueryEncoder interface {
	EncodeQuery() (url.Values, error)
}

// TypedHandler executes a compile-time typed query RPC.
type TypedHandler[In, Out any] func(ctx context.Context, in In) (Out, error)

// TypedOption configures a [Typed] query RPC.
type TypedOption[In, Out any] func(*Typed[In, Out])

// WithCodec registers reflection-free URL query decode/encode functions.
func WithCodec[In, Out any](decode func(Values, *In) error, encode func(In) (url.Values, error)) TypedOption[In, Out] {
	return func(q *Typed[In, Out]) {
		q.decode = decode
		q.encode = encode
	}
}

// WithValidator registers an input validation hook invoked before the handler.
func WithValidator[In, Out any](fn func(In) error) TypedOption[In, Out] {
	return func(q *Typed[In, Out]) {
		q.validate = fn
	}
}

// WithTags associates cache/ISR revalidation tags with the typed query.
func WithTags[In, Out any](tags ...string) TypedOption[In, Out] {
	return func(q *Typed[In, Out]) {
		q.tags = compactTags(tags)
	}
}

// WithMaxBodyBytes overrides the maximum JSON request body size for POST queries.
func WithMaxBodyBytes[In, Out any](n int64) TypedOption[In, Out] {
	return func(q *Typed[In, Out]) {
		if n > 0 {
			q.maxBodyBytes = n
		}
	}
}

// Typed represents a compile-time typed, zero-reflect query RPC endpoint.
type Typed[In, Out any] struct {
	name         string
	handler      TypedHandler[In, Out]
	decode       func(Values, *In) error
	encode       func(In) (url.Values, error)
	validate     func(In) error
	tags         []string
	maxBodyBytes int64
}

// NewTyped constructs a typed, reflection-free query RPC handler.
func NewTyped[In, Out any](name string, handler TypedHandler[In, Out], opts ...TypedOption[In, Out]) *Typed[In, Out] {
	q := &Typed[In, Out]{
		name:         strings.TrimSpace(name),
		handler:      handler,
		maxBodyBytes: defaultMaxQueryBodyBytes,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(q)
		}
	}
	return q
}

// Name returns the registered RPC name.
func (q *Typed[In, Out]) Name() string {
	if q == nil {
		return ""
	}
	return q.name
}

// Tags returns a copy of the cache/ISR tags associated with this query.
func (q *Typed[In, Out]) Tags() []string {
	if q == nil || len(q.tags) == 0 {
		return nil
	}
	out := make([]string, len(q.tags))
	copy(out, q.tags)
	return out
}

// Call invokes the typed query directly in Go with zero reflection or JSON overhead.
func (q *Typed[In, Out]) Call(ctx context.Context, in In) (Out, error) {
	var zero Out
	if q == nil || q.handler == nil {
		return zero, errors.New("query: typed handler is nil")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if q.validate != nil {
		if err := q.validate(in); err != nil {
			return zero, typedValidationError{err: err}
		}
	}
	return q.handler(ctx, in)
}

// DecodeRequest parses In from r without using reflect.
func (q *Typed[In, Out]) DecodeRequest(r *http.Request) (In, error) {
	var in In
	if r == nil {
		return in, nil
	}
	if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Body == nil {
		return q.decodeFromURL(r.URL, in)
	}
	var maxBytes int64 = defaultMaxQueryBodyBytes
	if q != nil && q.maxBodyBytes > 0 {
		maxBytes = q.maxBodyBytes
	}
	limited := http.MaxBytesReader(nil, r.Body, maxBytes)
	defer limited.Close()
	body, err := io.ReadAll(limited)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return in, typedStatusError{status: http.StatusRequestEntityTooLarge, err: errors.New("request body too large")}
		}
		return in, typedStatusError{status: http.StatusBadRequest, err: fmt.Errorf("query: read body: %w", err)}
	}
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return q.decodeFromURL(r.URL, in)
	}
	if err := json.Unmarshal([]byte(trimmed), &in); err != nil {
		return in, typedStatusError{status: http.StatusBadRequest, err: fmt.Errorf("query: invalid json input: %w", err)}
	}
	return in, nil
}

func (q *Typed[In, Out]) decodeFromURL(u *url.URL, in In) (In, error) {
	if u == nil {
		return in, nil
	}
	raw := u.Query()
	vals := NewValues(raw)
	if q != nil && q.decode != nil {
		if err := q.decode(vals, &in); err != nil {
			return in, typedStatusError{status: http.StatusBadRequest, err: err}
		}
		return in, nil
	}
	if dec, ok := any(&in).(QueryDecoder); ok {
		if err := dec.DecodeQuery(vals); err != nil {
			return in, typedStatusError{status: http.StatusBadRequest, err: err}
		}
		return in, nil
	}
	if raw.Has("input") {
		if err := json.Unmarshal([]byte(raw.Get("input")), &in); err != nil {
			return in, typedStatusError{status: http.StatusBadRequest, err: fmt.Errorf("query: invalid json input: %w", err)}
		}
	}
	return in, nil
}

// EncodeURL builds a request URL carrying in encoded via the query codec,
// QueryEncoder interface, or JSON fallback.
func (q *Typed[In, Out]) EncodeURL(baseURL string, in In) (string, error) {
	var params url.Values
	switch {
	case q != nil && q.encode != nil:
		var err error
		params, err = q.encode(in)
		if err != nil {
			return "", err
		}
	case implementsQueryEncoder(in):
		var err error
		params, err = any(in).(QueryEncoder).EncodeQuery()
		if err != nil {
			return "", err
		}
	default:
		data, err := json.Marshal(in)
		if err != nil {
			return "", err
		}
		params = url.Values{"input": {string(data)}}
	}
	encoded := params.Encode()
	if encoded == "" {
		return baseURL, nil
	}
	head, fragment := baseURL, ""
	if idx := strings.Index(baseURL, "#"); idx >= 0 {
		head, fragment = baseURL[:idx], baseURL[idx:]
	}
	sep := "?"
	if strings.Contains(head, "?") {
		sep = "&"
	}
	return head + sep + encoded + fragment, nil
}

func implementsQueryEncoder[In any](in In) bool {
	_, ok := any(in).(QueryEncoder)
	return ok
}

type typedEnvelope[Out any] struct {
	OK      bool     `json:"ok"`
	Data    Out      `json:"data,omitempty"`
	Message string   `json:"message,omitempty"`
	Tags    []string `json:"tags,omitempty"`
}

type statusCoder interface {
	StatusCode() int
}

type typedStatusError struct {
	status int
	err    error
}

func (e typedStatusError) Error() string   { return e.err.Error() }
func (e typedStatusError) Unwrap() error   { return e.err }
func (e typedStatusError) StatusCode() int { return e.status }

type typedValidationError struct {
	err error
}

func (e typedValidationError) Error() string   { return e.err.Error() }
func (e typedValidationError) Unwrap() error   { return e.err }
func (e typedValidationError) StatusCode() int { return http.StatusUnprocessableEntity }

// ServeHTTP serves GET and POST requests for the typed query RPC.
func (q *Typed[In, Out]) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r == nil {
		http.Error(w, "request required", http.StatusBadRequest)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if q == nil || q.handler == nil {
		http.Error(w, "query handler not configured", http.StatusNotFound)
		return
	}
	in, err := q.DecodeRequest(r)
	if err != nil {
		writeTypedQueryError(w, err)
		return
	}
	out, err := q.Call(r.Context(), in)
	if err != nil {
		writeTypedQueryError(w, err)
		return
	}
	body, err := json.Marshal(typedEnvelope[Out]{
		OK:   true,
		Data: out,
		Tags: q.Tags(),
	})
	if err != nil {
		writeTypedQueryError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

func writeTypedQueryError(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	var sc statusCoder
	if errors.As(err, &sc) && sc.StatusCode() > 0 {
		status = sc.StatusCode()
	}
	message := err.Error()
	if status >= http.StatusInternalServerError {
		log.Printf("[gosx] query: %v", err)
		message = "internal error"
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(typedEnvelope[struct{}]{
		OK:      false,
		Message: message,
	})
}

// TypedRegistry routes named typed query RPC handlers under /gosx/query/{name}.
type TypedRegistry struct {
	mu       sync.RWMutex
	handlers map[string]http.Handler
}

// NewTypedRegistry creates an empty typed query registry.
func NewTypedRegistry() *TypedRegistry {
	return &TypedRegistry{handlers: make(map[string]http.Handler)}
}

// Register adds a named query HTTP handler.
func (r *TypedRegistry) Register(name string, handler http.Handler) {
	if r == nil || handler == nil {
		return
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return
	}
	r.mu.Lock()
	if r.handlers == nil {
		r.handlers = make(map[string]http.Handler)
	}
	r.handlers[name] = handler
	r.mu.Unlock()
}

// RegisterTyped registers a [Typed] query RPC under its configured name.
func RegisterTyped[In, Out any](r *TypedRegistry, q *Typed[In, Out]) {
	if r == nil || q == nil {
		return
	}
	r.Register(q.Name(), q)
}

// ServeHTTP dispatches /gosx/query/{name} requests to registered handlers.
func (r *TypedRegistry) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if r == nil || req == nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	name := req.PathValue("name")
	if name == "" {
		const prefix = "/gosx/query/"
		if !strings.HasPrefix(req.URL.Path, prefix) {
			http.Error(w, "invalid query path", http.StatusBadRequest)
			return
		}
		name = strings.TrimPrefix(req.URL.Path, prefix)
	}
	name = strings.TrimSpace(name)
	if name == "" {
		http.Error(w, "query name required", http.StatusBadRequest)
		return
	}
	r.mu.RLock()
	h, ok := r.handlers[name]
	r.mu.RUnlock()
	if !ok || h == nil {
		http.Error(w, fmt.Sprintf("query %q not found", name), http.StatusNotFound)
		return
	}
	h.ServeHTTP(w, req)
}

func compactTags(tags []string) []string {
	if len(tags) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(tags))
	out := make([]string, 0, len(tags))
	for _, tag := range tags {
		tag = strings.TrimSpace(tag)
		if tag == "" {
			continue
		}
		if _, exists := seen[tag]; exists {
			continue
		}
		seen[tag] = struct{}{}
		out = append(out, tag)
	}
	return out
}

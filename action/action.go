// Package action defines the event and action model for GoSX components.
//
// Actions are explicit, named event handlers that can be client-callable
// or server-callable. They replace arbitrary closure serialization with
// a tractable binding model.
//
// # Error handling
//
// A handler that wants full control over the client-facing result and
// status code returns a *ResultError (see Error and Validation). GoSX
// sends that result unchanged.
//
// A handler that returns any other error gets a fail-closed default: GoSX
// logs the error through ErrorLogger and sends UnsafeErrorMessage to the
// client instead of the error's own text. To choose the text a client
// sees, implement SafeMessager on the error type.
package action

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"unicode/utf8"

	"m31labs.dev/gosx/internal/basepath"
	"m31labs.dev/gosx/session"
)

// maxActionBodyBytes is the default request-body cap enforced by
// [ServeHandler]. A caller that needs a larger cap (for example, an action
// that accepts file uploads) calls [ServeHandlerWithOptions] with a
// [ServeHandlerOptions.MaxBodyBytes] value instead; the default never
// changes.
const maxActionBodyBytes = 1024 * 1024

const actionFlashKey = "__gosx_action_state"

// ReturnTargetField is the reserved progressive-enhancement field that lets
// a native form preserve its authored same-origin return path, query, and
// fragment across a POST redirect.
const ReturnTargetField = "__gosx_return_to"

type returnTargetContextKey struct{}

func isBodyTooLarge(err error) bool {
	var maxErr *http.MaxBytesError
	return errors.As(err, &maxErr)
}

// InvalidateTagsHeader carries comma-separated cache/ISR tags invalidated by a
// committed action response so upstream ISR middleware and clients can react
// without coupling action handlers to server types.
const InvalidateTagsHeader = "X-GoSX-Invalidate-Tags"

// TagInvalidator is satisfied by *server.App and *server.Revalidator (or any
// store/cache implementing RevalidateTag) so action commits can invalidate
// matching ISR route tags without creating a package import cycle.
type TagInvalidator interface {
	RevalidateTag(tag string) uint64
}

// Handler is a server-side action handler.
type Handler func(ctx *Context) error

// Result is the structured response contract for actions.
type Result struct {
	OK          bool              `json:"ok"`
	Message     string            `json:"message,omitempty"`
	Data        json.RawMessage   `json:"data,omitempty"`
	FieldErrors map[string]string `json:"fieldErrors,omitempty"`
	Values      map[string]string `json:"values,omitempty"`
	// Redirect is emitted as a same-origin, root-relative target. Non-empty
	// values that do not satisfy that contract are deterministically replaced
	// with "/" before a native Location header or managed JSON is written.
	Redirect string `json:"redirect,omitempty"`
	// InvalidateTags lists cache/ISR tags invalidated by this committed action.
	InvalidateTags []string `json:"invalidateTags,omitempty"`
}

// ResultError is a structured action error with an explicit HTTP status code.
type ResultError struct {
	Status int
	Result Result
}

func (e *ResultError) Error() string {
	if e == nil {
		return ""
	}
	if e.Result.Message != "" {
		return e.Result.Message
	}
	return "action failed"
}

func (e *ResultError) StatusCode() int {
	if e == nil {
		return http.StatusBadRequest
	}
	if e.Status == 0 {
		if len(e.Result.FieldErrors) > 0 {
			return http.StatusUnprocessableEntity
		}
		return http.StatusBadRequest
	}
	return e.Status
}

func (e *ResultError) ActionResult() Result {
	if e == nil {
		return Result{OK: false}
	}
	res := e.Result
	if !(res.OK && res.Redirect != "") {
		res.OK = false
	}
	return res
}

// Error constructs a structured action error.
func Error(status int, message string) *ResultError {
	return &ResultError{
		Status: status,
		Result: Result{
			OK:      false,
			Message: message,
		},
	}
}

// Validation constructs a structured validation failure.
func Validation(message string, fieldErrors map[string]string, values map[string]string) *ResultError {
	return &ResultError{
		Status: http.StatusUnprocessableEntity,
		Result: Result{
			OK:          false,
			Message:     message,
			FieldErrors: cloneStrings(fieldErrors),
			Values:      cloneStrings(values),
		},
	}
}

// Redirect constructs a successful redirect result. Redirect targets are
// sanitized to same-origin, root-relative paths when the result is emitted;
// an unsafe non-empty target resolves to "/".
func Redirect(url string) *ResultError {
	return &ResultError{
		Status: http.StatusSeeOther,
		Result: Result{
			OK:       true,
			Redirect: url,
		},
	}
}

type resultProvider interface {
	ActionResult() Result
	StatusCode() int
}

// SafeMessager marks an error whose text is safe to show an end user. An
// application error type satisfies this interface the same way it already
// satisfies the package's other structural contracts: implement the method,
// with no import of this package required.
//
// GoSX checks for SafeMessager only on an error that does not already carry
// a structured result (see resultFromError). Wrap an internal error with a
// type that implements SafeMessage to choose the text a browser sees.
type SafeMessager interface {
	// SafeMessage returns the text GoSX may send to a browser in
	// Result.Message. Return only text that is safe for an end user to
	// read; GoSX does not sanitize this string further.
	SafeMessage() string
}

// UnsafeErrorMessage is the Result.Message text GoSX sends to a browser for
// a handler error that carries no structured result (see resultProvider)
// and does not implement SafeMessager. Replace it to change the wording for
// your application. Do not set it to an error's own text, because GoSX
// cannot verify that text is safe to expose.
var UnsafeErrorMessage = "Something went wrong. Please try again."

// ErrorLogger receives every error that resultFromError suppresses because
// the error carries no structured result and does not implement
// SafeMessager. It defaults to the standard library log package, matching
// the convention the session package already uses for its own errors.
// Replace it to route suppressed action errors to your own logging system;
// set it to a no-op func to silence them.
var ErrorLogger = func(err error) {
	log.Printf("[gosx] action: %v", err)
}

// Context provides action execution context.
type Context struct {
	// Request is the originating HTTP request (for server actions).
	Request *http.Request

	// FormData contains parsed form values.
	FormData map[string]string

	// Payload is the JSON request body (for client-invoked actions).
	Payload json.RawMessage

	status         int
	result         *Result
	invalidateTags []string
}

// InvalidateTags records cache/ISR tags to invalidate when this action commits
// successfully.
func (c *Context) InvalidateTags(tags ...string) {
	if c == nil || len(tags) == 0 {
		return
	}
	c.invalidateTags = compactActionTags(append(c.invalidateTags, tags...))
}

// InvalidatedTags returns the tags queued for invalidation on this Context.
func (c *Context) InvalidatedTags() []string {
	if c == nil || len(c.invalidateTags) == 0 {
		return nil
	}
	out := make([]string, len(c.invalidateTags))
	copy(out, c.invalidateTags)
	return out
}

// Files returns the uploaded file headers submitted under the given
// multipart form field name.
//
// [ServeHandler] and [ServeHandlerWithOptions] populate the backing form by
// calling [http.Request.ParseMultipartForm] with the configured body-size
// limit (1 MiB by default; see [ServeHandlerOptions.MaxBodyBytes]). Parts up
// to that limit are held in memory; parts beyond it spill to temporary files
// on disk for the life of the request, per the standard library's own
// ParseMultipartForm behavior. Files is nil-safe: a non-multipart request, a
// nil Context, or a field name absent from the form all return nil.
func (c *Context) Files(name string) []*multipart.FileHeader {
	if c == nil || c.Request == nil || c.Request.MultipartForm == nil {
		return nil
	}
	return c.Request.MultipartForm.File[name]
}

// File returns the first uploaded file header submitted under the given
// multipart form field name, or nil if the request carried none. It is a
// singular convenience over [Context.Files]; see that method's doc comment
// for the parse limit and memory/disk-spill behavior.
func (c *Context) File(name string) *multipart.FileHeader {
	files := c.Files(name)
	if len(files) == 0 {
		return nil
	}
	return files[0]
}

// View is the browser-facing action state surfaced back to HTML pages after a
// redirect-backed form submission.
type View struct {
	Name   string `json:"name"`
	Status int    `json:"status"`
	Result Result `json:"result"`
}

// Submitted reports whether this action has a flashed result for the request.
func (v View) Submitted() bool {
	return v.Name != ""
}

// OK reports whether the action completed successfully.
func (v View) OK() bool {
	return v.Result.OK
}

// Message returns the action message.
func (v View) Message() string {
	return v.Result.Message
}

// Value returns a submitted form value by key.
func (v View) Value(name string) string {
	return v.Result.Values[name]
}

// Error returns a field-level error by key.
func (v View) Error(name string) string {
	return v.Result.FieldErrors[name]
}

// HasError reports whether the named field has a validation error.
func (v View) HasError(name string) bool {
	return v.Error(name) != ""
}

// Redirect returns the redirect target carried by the action result.
func (v View) Redirect() string {
	return v.Result.Redirect
}

// SetResult replaces the structured action result.
func (c *Context) SetResult(result Result) {
	if result.Values == nil && len(c.FormData) > 0 {
		result.Values = cloneResultFormValues(c.FormData)
	}
	c.result = &result
}

// SetStatus overrides the HTTP status for the eventual response.
func (c *Context) SetStatus(status int) {
	c.status = status
}

// Success stores a structured successful result with optional message/data.
func (c *Context) Success(message string, data any) error {
	res := Result{
		OK:      true,
		Message: message,
		Values:  cloneResultFormValues(c.FormData),
	}
	if data != nil {
		raw, err := json.Marshal(data)
		if err != nil {
			return err
		}
		res.Data = raw
	}
	c.result = &res
	if c.status == 0 {
		c.status = http.StatusOK
	}
	return nil
}

// Redirect sends a browser-friendly redirect after a successful action. The
// explicit destination remains authoritative, but is sanitized to a
// same-origin, root-relative path when the response is emitted.
func (c *Context) Redirect(url string) {
	c.result = &Result{
		OK:       true,
		Redirect: url,
		Values:   cloneResultFormValues(c.FormData),
	}
	if c.status == 0 {
		c.status = http.StatusSeeOther
	}
}

// RedirectWithMessage sends a browser-friendly redirect after a successful
// action and carries a human-readable completion message through both
// progressive-enhancement paths. Native form submissions flash the structured
// result before redirecting; managed forms receive the same message in their
// JSON result and can project it without a page reload. The explicit
// destination remains authoritative; unsafe non-empty destinations resolve to
// "/" when the response is emitted.
func (c *Context) RedirectWithMessage(url, message string) {
	c.result = &Result{
		OK:       true,
		Message:  strings.TrimSpace(message),
		Redirect: url,
		Values:   cloneResultFormValues(c.FormData),
	}
	if c.status == 0 {
		c.status = http.StatusSeeOther
	}
}

// RedirectBackWithMessage sends a successful action result to the submitted
// same-origin return target when one was provided through ReturnTargetField.
// When the submitted target is absent or invalid, fallback is used if it is a
// valid root-relative target; otherwise the safe root path "/" is used.
// Query strings and fragments are preserved. The completion message follows
// the same native POST-redirect-GET and managed JSON semantics as
// RedirectWithMessage.
//
// This method is opt-in: RedirectWithMessage remains the explicit-destination
// API for workflows that intentionally choose a different destination.
func (c *Context) RedirectBackWithMessage(fallback, message string) {
	c.result = &Result{
		OK:       true,
		Message:  strings.TrimSpace(message),
		Redirect: redirectBackTarget(c.Request, fallback),
		Values:   cloneResultFormValues(c.FormData),
	}
	if c.status == 0 {
		c.status = http.StatusSeeOther
	}
}

// ValidationFailure records field-level validation errors for the response.
func (c *Context) ValidationFailure(message string, fieldErrors map[string]string) {
	c.result = &Result{
		OK:          false,
		Message:     message,
		FieldErrors: cloneStrings(fieldErrors),
		Values:      cloneResultFormValues(c.FormData),
	}
	c.status = http.StatusUnprocessableEntity
}

// Registry maps action names to handlers.
type Registry struct {
	mu           sync.RWMutex
	handlers     map[string]Handler
	tags         map[string][]string
	maxBodyBytes map[string]int64
	invalidators map[string]TagInvalidator
	invalidator  TagInvalidator
}

// NewRegistry creates an empty action registry.
func NewRegistry() *Registry {
	return &Registry{
		handlers:     make(map[string]Handler),
		tags:         make(map[string][]string),
		maxBodyBytes: make(map[string]int64),
		invalidators: make(map[string]TagInvalidator),
	}
}

// SetInvalidator configures the TagInvalidator notified whenever a registered
// action commits with tags.
func (r *Registry) SetInvalidator(inv TagInvalidator) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.invalidator = inv
	r.mu.Unlock()
}

// Register adds a named action handler.
func (r *Registry) Register(name string, handler Handler) {
	r.mu.Lock()
	r.handlers[name] = handler
	delete(r.maxBodyBytes, name)
	delete(r.invalidators, name)
	r.mu.Unlock()
}

// RegisterWithTags adds a named action handler with automatic tag invalidation
// upon commit.
func (r *Registry) RegisterWithTags(name string, handler Handler, tags ...string) {
	r.mu.Lock()
	r.ensureOptionMapsLocked()
	delete(r.maxBodyBytes, name)
	delete(r.invalidators, name)
	r.handlers[name] = handler
	if len(tags) > 0 {
		r.tags[name] = compactActionTags(tags)
	} else {
		delete(r.tags, name)
	}
	r.mu.Unlock()
}

func (r *Registry) ensureOptionMapsLocked() {
	if r.maxBodyBytes == nil {
		r.maxBodyBytes = make(map[string]int64)
	}
	if r.invalidators == nil {
		r.invalidators = make(map[string]TagInvalidator)
	}
}

// registerTyped installs a typed action's handler, tags, and per-action
// serving options together under one lock acquisition, so a concurrent
// ServeHTTP (or a same-name replacement) can never observe one action's
// handler paired with another's options.
func (r *Registry) registerTyped(name string, handler Handler, tags []string, maxBodyBytes int64, inv TagInvalidator) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ensureOptionMapsLocked()
	r.handlers[name] = handler
	if len(tags) > 0 {
		r.tags[name] = compactActionTags(tags)
	} else {
		delete(r.tags, name)
	}
	if maxBodyBytes > 0 {
		r.maxBodyBytes[name] = maxBodyBytes
	} else {
		delete(r.maxBodyBytes, name)
	}
	if inv != nil {
		r.invalidators[name] = inv
	} else {
		delete(r.invalidators, name)
	}
}

// Invoke calls a named action handler.
func (r *Registry) Invoke(name string, ctx *Context) error {
	r.mu.RLock()
	h, ok := r.handlers[name]
	r.mu.RUnlock()

	if !ok {
		return fmt.Errorf("action %q not registered", name)
	}
	return h(ctx)
}

// Has returns true if the named action is registered.
func (r *Registry) Has(name string) bool {
	r.mu.RLock()
	_, ok := r.handlers[name]
	r.mu.RUnlock()
	return ok
}

// List returns all registered action names.
func (r *Registry) List() []string {
	r.mu.RLock()
	names := make([]string, 0, len(r.handlers))
	for name := range r.handlers {
		names = append(names, name)
	}
	r.mu.RUnlock()
	return names
}

// ServeHTTP handles action invocations over HTTP.
// POST /gosx/action/{name} with JSON body or form data.
func (r *Registry) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	name := req.PathValue("name")
	if name == "" {
		// Fallback: extract from URL path (for routers without PathValue support).
		const prefix = "/gosx/action/"
		if !strings.HasPrefix(req.URL.Path, prefix) {
			http.Error(w, "invalid action path", http.StatusBadRequest)
			return
		}
		name = strings.TrimPrefix(req.URL.Path, prefix)
		if name == "" {
			http.Error(w, "action name required", http.StatusBadRequest)
			return
		}
	}

	r.mu.RLock()
	handler, ok := r.handlers[name]
	tags := append([]string(nil), r.tags[name]...)
	inv := r.invalidator
	if perActionInv := r.invalidators[name]; perActionInv != nil {
		inv = perActionInv
	}
	maxBodyBytes := r.maxBodyBytes[name]
	r.mu.RUnlock()
	if !ok {
		http.Error(w, fmt.Sprintf("action %q not found", name), http.StatusNotFound)
		return
	}

	ServeHandlerWithOptions(w, req, handler, ServeHandlerOptions{
		MaxBodyBytes:   maxBodyBytes,
		Invalidator:    inv,
		InvalidateTags: tags,
	})
}

// ServeHandlerOptions configures [ServeHandlerWithOptions].
type ServeHandlerOptions struct {
	// MaxBodyBytes caps the request body accepted for this action, enforced
	// with [http.MaxBytesReader] semantics: a request over the cap fails
	// with 413 Request Entity Too Large rather than being silently
	// truncated. Zero or a negative value falls back to the package default
	// of 1 MiB (the same default [ServeHandler] uses).
	MaxBodyBytes int64

	// Invalidator receives committed tags when the action succeeds.
	Invalidator TagInvalidator

	// InvalidateTags specifies tags automatically invalidated on commit.
	InvalidateTags []string

	// OnCommit is invoked after a successful action commit with the finalized result.
	OnCommit func(ctx *Context, result Result)
}

// ServeHandler handles a single action handler over HTTP using the same form,
// JSON, redirect, and validation semantics as Registry.ServeHTTP. The request
// body is capped at 1 MiB; call [ServeHandlerWithOptions] to raise that cap,
// for example for an action that accepts file uploads.
func ServeHandler(w http.ResponseWriter, req *http.Request, handler Handler) {
	serveHandler(w, req, handler, maxActionBodyBytes, ServeHandlerOptions{})
}

// ServeHandlerWithOptions is [ServeHandler] with a configurable request-body
// cap. It is the seam a file-routed app reaches through
// `route.FileModuleOptions.MaxActionBodyBytes` to accept uploads larger than
// the 1 MiB default.
func ServeHandlerWithOptions(w http.ResponseWriter, req *http.Request, handler Handler, opts ServeHandlerOptions) {
	maxBodyBytes := opts.MaxBodyBytes
	if maxBodyBytes <= 0 {
		maxBodyBytes = maxActionBodyBytes
	}
	serveHandler(w, req, handler, maxBodyBytes, opts)
}

func requestWithReturnTarget(req *http.Request, target string) *http.Request {
	if req == nil || target == "" {
		return req
	}
	return req.WithContext(context.WithValue(req.Context(), returnTargetContextKey{}, target))
}

func requestReturnTarget(req *http.Request) string {
	if req == nil {
		return ""
	}
	target, _ := req.Context().Value(returnTargetContextKey{}).(string)
	return target
}

func hasForbiddenTargetByte(value string) bool {
	for _, r := range value {
		if r <= 0x1f || r == 0x7f || r == '\\' {
			return true
		}
	}
	return false
}

func hasEncodedBackslash(value string) bool {
	return strings.Contains(strings.ToLower(value), "%5c")
}

func safeTargetComponent(value string) bool {
	if !utf8.ValidString(value) || hasForbiddenTargetByte(value) || hasEncodedBackslash(value) {
		return false
	}
	decoded, err := url.QueryUnescape(value)
	return err == nil && utf8.ValidString(decoded) && !hasForbiddenTargetByte(decoded) && !hasEncodedBackslash(decoded)
}

func hasEffectiveLeadingDoubleSlash(path string) bool {
	if strings.HasPrefix(path, "//") {
		return true
	}
	decoded, err := url.PathUnescape(path)
	return err == nil && strings.HasPrefix(decoded, "//")
}

func rootRelativeTarget(raw string, includeFragment bool) (string, bool) {
	if raw == "" || !utf8.ValidString(raw) || hasForbiddenTargetByte(raw) || hasEncodedBackslash(raw) {
		return "", false
	}
	target := strings.TrimSpace(raw)
	if target == "" || target != raw || !strings.HasPrefix(target, "/") || strings.HasPrefix(target, "//") {
		return "", false
	}
	parsed, err := url.Parse(target)
	if err != nil || parsed.Scheme != "" || parsed.Host != "" || parsed.Opaque != "" || parsed.User != nil {
		return "", false
	}
	if parsed.Path == "" || !strings.HasPrefix(parsed.Path, "/") {
		return "", false
	}
	if hasEffectiveLeadingDoubleSlash(parsed.Path) {
		return "", false
	}
	if !safeTargetComponent(parsed.Path) || !safeTargetComponent(parsed.RawQuery) || !safeTargetComponent(parsed.Fragment) {
		return "", false
	}
	escapedPath := parsed.EscapedPath()
	if escapedPath == "" || !strings.HasPrefix(escapedPath, "/") {
		return "", false
	}
	result := escapedPath
	if parsed.ForceQuery || parsed.RawQuery != "" {
		result += "?" + parsed.RawQuery
	}
	if includeFragment && parsed.Fragment != "" {
		result += "#" + parsed.EscapedFragment()
	}
	return result, true
}

// NormalizeReturnTarget validates and normalizes a root-relative return
// target. It preserves the target's query encoding, force-query marker,
// fragment, dot segments, and embedded escaped path separators while
// rejecting malformed, ambiguous, or cross-origin URL forms. The result is
// pure: it applies no application-route policy, fallback, or length limit.
func NormalizeReturnTarget(raw string) (string, bool) {
	return rootRelativeTarget(raw, true)
}

func normalizedReturnTarget(raw string) string {
	target, ok := NormalizeReturnTarget(raw)
	if !ok {
		return ""
	}
	return target
}

func extractReturnTarget(req *http.Request) string {
	if req == nil || req.Method != http.MethodPost {
		return ""
	}
	var raw string
	if values := req.PostForm[ReturnTargetField]; len(values) > 0 {
		raw = values[0]
	}
	delete(req.PostForm, ReturnTargetField)
	delete(req.Form, ReturnTargetField)
	if req.MultipartForm != nil {
		delete(req.MultipartForm.Value, ReturnTargetField)
	}
	return normalizedReturnTarget(raw)
}

func serveHandler(w http.ResponseWriter, req *http.Request, handler Handler, maxBodyBytes int64, opts ServeHandlerOptions) {
	if handler == nil {
		http.Error(w, "action handler required", http.StatusNotFound)
		return
	}

	req.Body = http.MaxBytesReader(w, req.Body, maxBodyBytes)
	defer req.Body.Close()

	ctx := &Context{
		Request:  req,
		FormData: make(map[string]string),
	}

	// Parse form data or JSON body
	contentType := req.Header.Get("Content-Type")
	returnTarget := ""
	if strings.HasPrefix(contentType, "application/json") {
		var payload json.RawMessage
		decoder := json.NewDecoder(req.Body)
		if err := decoder.Decode(&payload); err != nil && !errors.Is(err, io.EOF) {
			if isBodyTooLarge(err) {
				http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
				return
			}
			http.Error(w, "invalid json body", http.StatusBadRequest)
			return
		}
		ctx.Payload = payload
	} else {
		var err error
		if strings.HasPrefix(contentType, "multipart/form-data") {
			err = req.ParseMultipartForm(maxBodyBytes)
		} else {
			err = req.ParseForm()
		}
		if err != nil {
			if isBodyTooLarge(err) {
				http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
				return
			}
			http.Error(w, "invalid form body", http.StatusBadRequest)
			return
		}

		returnTarget = extractReturnTarget(req)
		formValues := req.PostForm
		if req.MultipartForm != nil && len(req.MultipartForm.Value) > 0 {
			formValues = req.MultipartForm.Value
		}
		for k, v := range formValues {
			if len(v) > 0 {
				ctx.FormData[k] = v[0]
			}
		}
	}
	if returnTarget != "" {
		req = requestWithReturnTarget(req, returnTarget)
		ctx.Request = req
	}

	if err := handler(ctx); err != nil {
		result, status := resultFromError(err)
		if result.OK {
			result = applyCommitTags(w, ctx, result, opts)
		}
		writeResponse(w, req, status, result)
		return
	}

	result, status := resultFromContext(ctx)
	if result.OK {
		result = applyCommitTags(w, ctx, result, opts)
	}
	writeResponse(w, req, status, result)
}

func applyCommitTags(w http.ResponseWriter, ctx *Context, result Result, opts ServeHandlerOptions) Result {
	merged := mergeActionTags(opts.InvalidateTags, ctx.invalidateTags, result.InvalidateTags)
	if len(merged) > 0 {
		result.InvalidateTags = merged
		if opts.Invalidator != nil {
			for _, tag := range merged {
				opts.Invalidator.RevalidateTag(tag)
			}
		}
		if w != nil {
			w.Header().Set(InvalidateTagsHeader, strings.Join(merged, ","))
		}
	}
	if opts.OnCommit != nil {
		opts.OnCommit(ctx, result)
	}
	return result
}

func mergeActionTags(groups ...[]string) []string {
	total := 0
	for _, g := range groups {
		total += len(g)
	}
	if total == 0 {
		return nil
	}
	combined := make([]string, 0, total)
	for _, g := range groups {
		combined = append(combined, g...)
	}
	return compactActionTags(combined)
}

func compactActionTags(tags []string) []string {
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

// FormValues extracts typed form values from a request.
type FormValues struct {
	values map[string]string
}

// NewFormValues creates FormValues from a map.
func NewFormValues(m map[string]string) FormValues {
	return FormValues{values: m}
}

// Get returns a form value by key.
func (f FormValues) Get(key string) string {
	return f.values[key]
}

// Has returns true if the key exists.
func (f FormValues) Has(key string) bool {
	_, ok := f.values[key]
	return ok
}

// All returns all form values.
func (f FormValues) All() map[string]string {
	cp := make(map[string]string, len(f.values))
	for k, v := range f.values {
		cp[k] = v
	}
	return cp
}

// resultFromError converts a handler error into the HTTP status and Result
// a browser receives.
//
// An error that implements resultProvider (for example, one built with
// Error or Validation) keeps full control: its own ActionResult and
// StatusCode reach the client unchanged.
//
// Every other error is fail-closed by default. GoSX logs the error through
// ErrorLogger and sends UnsafeErrorMessage instead of the error's own text,
// because that text may hold a file path, a driver message, or another
// internal detail no application meant to expose.
//
// To show your own wording for a specific error, implement SafeMessager on
// that error type, directly or through a type errors.As can reach by
// unwrapping. GoSX then sends SafeMessage() in place of UnsafeErrorMessage
// and does not log the error.
func resultFromError(err error) (Result, int) {
	var structured resultProvider
	if errors.As(err, &structured) {
		return structured.ActionResult(), structured.StatusCode()
	}

	var safe SafeMessager
	if errors.As(err, &safe) {
		return Result{
			OK:      false,
			Message: safe.SafeMessage(),
		}, http.StatusInternalServerError
	}

	if ErrorLogger != nil {
		ErrorLogger(err)
	}
	return Result{
		OK:      false,
		Message: UnsafeErrorMessage,
	}, http.StatusInternalServerError
}

func resultFromContext(ctx *Context) (Result, int) {
	if ctx == nil || ctx.result == nil {
		return Result{OK: true}, http.StatusOK
	}

	result := *ctx.result
	if result.Values == nil && len(ctx.FormData) > 0 {
		result.Values = cloneResultFormValues(ctx.FormData)
	}
	if ctx.status != 0 {
		return result, ctx.status
	}
	if !result.OK {
		if hasFieldErrors(result.FieldErrors) {
			return result, http.StatusUnprocessableEntity
		}
		return result, http.StatusBadRequest
	}
	if result.Redirect != "" {
		return result, http.StatusSeeOther
	}
	return result, http.StatusOK
}

// cloneResultFormValues copies automatically populated form values for a
// result, omitting fields that must never be persisted or flashed back to
// the browser, such as submitted passwords.
func cloneResultFormValues(values map[string]string) map[string]string {
	if len(values) == 0 {
		return cloneStrings(values)
	}
	out := make(map[string]string, len(values))
	for key, value := range values {
		if isSensitiveResultValueKey(key) {
			continue
		}
		out[key] = value
	}
	return out
}

var sensitiveKeySeparatorReplacer = strings.NewReplacer("_", "", "-", "")

func isSensitiveResultValueKey(key string) bool {
	// Normalize separator variants (private_key, PRIVATE-KEY, api_key, ...)
	// so every spelling of a sensitive name matches the same marker.
	lower := sensitiveKeySeparatorReplacer.Replace(strings.ToLower(key))
	for _, marker := range []string{"password", "passwd", "pwd", "secret", "token", "apikey", "authorization", "credential", "privatekey"} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func sanitizeResult(result Result) Result {
	result.Redirect = sanitizeExplicitRedirect(result.Redirect)
	if len(result.Values) == 0 {
		return result
	}
	values := make(map[string]string, len(result.Values))
	for key, value := range result.Values {
		if key == ReturnTargetField || isSensitiveResultValueKey(key) {
			continue
		}
		values[key] = value
	}
	result.Values = cloneStrings(values)
	return result
}

func sanitizeExplicitRedirect(raw string) string {
	if raw == "" {
		return ""
	}
	if target := normalizedReturnTarget(raw); target != "" {
		return target
	}
	return "/"
}

func writeResponse(w http.ResponseWriter, req *http.Request, status int, result Result) {
	result = sanitizeResult(result)
	if status == 0 {
		status = http.StatusOK
	}

	if shouldFlashRedirect(req) {
		if target := redirectTarget(req, result); target != "" {
			flashActionResult(req, requestActionName(req), status, result)
			http.Redirect(w, req, target, http.StatusSeeOther)
			return
		}
	}

	if shouldRedirect(req, status, result) {
		http.Redirect(w, req, redirectTarget(req, result), http.StatusSeeOther)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	result.Redirect = basepath.URL(basepath.FromRequest(req), result.Redirect)
	_ = json.NewEncoder(w).Encode(result)
}

func shouldRedirect(req *http.Request, status int, result Result) bool {
	if WantsJSON(req) {
		return false
	}
	if result.Redirect != "" {
		return true
	}
	if status >= 200 && status < 300 && req != nil && req.Method == http.MethodPost && redirectTarget(req, result) != "" {
		return true
	}
	return false
}

func shouldFlashRedirect(req *http.Request) bool {
	return !WantsJSON(req) && session.Current(req) != nil
}

func requestHost(req *http.Request) string {
	if req == nil {
		return ""
	}
	if req.Host != "" {
		return req.Host
	}
	if req.URL != nil {
		return req.URL.Host
	}
	return ""
}

func requestScheme(req *http.Request) string {
	if req == nil {
		return ""
	}
	if req.URL != nil && req.URL.Scheme != "" {
		return strings.ToLower(req.URL.Scheme)
	}
	if req.TLS != nil {
		return "https"
	}
	return ""
}

func sanitizedReferer(req *http.Request) string {
	if req == nil {
		return ""
	}
	raw := req.Header.Get("Referer")
	trimmed := strings.TrimSpace(raw)
	if raw == "" || trimmed != raw || hasForbiddenTargetByte(raw) || hasEncodedBackslash(raw) {
		return ""
	}
	referer, err := url.Parse(trimmed)
	if err != nil || referer.User != nil || referer.Opaque != "" {
		return ""
	}
	if referer.IsAbs() || referer.Host != "" {
		if referer.Scheme == "" || referer.Host == "" || !strings.EqualFold(referer.Host, requestHost(req)) {
			return ""
		}
		if scheme := requestScheme(req); scheme != "" && !strings.EqualFold(referer.Scheme, scheme) {
			return ""
		}
	} else if referer.Scheme != "" {
		return ""
	}
	if referer.Path == "" || !strings.HasPrefix(referer.Path, "/") || strings.HasPrefix(referer.Path, "//") {
		return ""
	}
	if !safeTargetComponent(referer.Path) || !safeTargetComponent(referer.RawQuery) || !safeTargetComponent(referer.Fragment) {
		return ""
	}
	escapedPath := referer.EscapedPath()
	if escapedPath == "" || !strings.HasPrefix(escapedPath, "/") {
		return ""
	}
	// A browser Referer is already public. Convert it to an internal path
	// before the response writer applies the app's mount to the redirect.
	if prefix := basepath.FromRequest(req); prefix != "" {
		if escapedPath == prefix {
			escapedPath = "/"
		} else if strings.HasPrefix(escapedPath, prefix+"/") {
			escapedPath = strings.TrimPrefix(escapedPath, prefix)
		} else {
			return ""
		}
	}
	target := escapedPath
	if referer.ForceQuery || referer.RawQuery != "" {
		target += "?" + referer.RawQuery
	}
	return target
}

func redirectTarget(req *http.Request, result Result) string {
	if result.Redirect != "" {
		return sanitizeExplicitRedirect(result.Redirect)
	}
	if req == nil {
		return ""
	}
	if target := requestReturnTarget(req); target != "" {
		return target
	}
	if target := sanitizedReferer(req); target != "" {
		return target
	}
	if actionTarget := stripActionPath(req.URL.Path); actionTarget != "" {
		return actionTarget
	}
	return ""
}

func redirectBackTarget(req *http.Request, fallback string) string {
	if target := normalizedReturnTarget(requestReturnTarget(req)); target != "" {
		return target
	}
	if target := normalizedReturnTarget(fallback); target != "" {
		return target
	}
	return "/"
}

// WantsJSON reports whether req negotiated GoSX's managed-action JSON
// response contract. Applications that branch around progressive enhancement
// should use this function instead of duplicating Accept, Content-Type, or
// X-Requested-With parsing. A nil request is treated as managed.
func WantsJSON(req *http.Request) bool {
	if req == nil {
		return true
	}
	contentType := req.Header.Get("Content-Type")
	accept := req.Header.Get("Accept")
	return strings.HasPrefix(contentType, "application/json") ||
		strings.Contains(accept, "application/json") ||
		req.Header.Get("X-Requested-With") == "XMLHttpRequest"
}

func hasFieldErrors(fieldErrors map[string]string) bool {
	return len(fieldErrors) > 0
}

func cloneStrings(src map[string]string) map[string]string {
	if len(src) == 0 {
		return nil
	}
	dst := make(map[string]string, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

// State returns the flashed action state for the given action name.
func State(req *http.Request, name string) (View, bool) {
	states := States(req)
	view, ok := states[name]
	return view, ok
}

// States returns all flashed action states for the current request.
func States(req *http.Request) map[string]View {
	values := session.FlashValues(req)
	rawViews, ok := values[actionFlashKey]
	if !ok || len(rawViews) == 0 {
		return map[string]View{}
	}

	states := make(map[string]View, len(rawViews))
	for _, raw := range rawViews {
		var view View
		data, err := json.Marshal(raw)
		if err != nil {
			continue
		}
		if err := json.Unmarshal(data, &view); err != nil || view.Name == "" {
			continue
		}
		states[view.Name] = view
	}
	return states
}

func flashActionResult(req *http.Request, name string, status int, result Result) {
	if name == "" || req == nil {
		return
	}
	session.AddFlash(req, actionFlashKey, View{
		Name:   name,
		Status: status,
		Result: result,
	})
}

func requestActionName(req *http.Request) string {
	if req == nil {
		return ""
	}
	for _, key := range []string{"__gosx_action", "name"} {
		if value := req.PathValue(key); value != "" {
			return value
		}
	}
	path := strings.Trim(req.URL.Path, "/")
	if path == "" {
		return ""
	}
	parts := strings.Split(path, "/")
	return parts[len(parts)-1]
}

func stripActionPath(path string) string {
	if path == "" {
		return ""
	}
	switch {
	case strings.Contains(path, "/__actions/"):
		base := path[:strings.Index(path, "/__actions/")]
		if base == "" {
			return "/"
		}
		return base
	default:
		return ""
	}
}

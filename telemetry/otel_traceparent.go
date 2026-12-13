package telemetry

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	// HeaderTraceparent is the W3C Trace Context traceparent header name.
	HeaderTraceparent = "traceparent"
	// HeaderTracestate is the W3C Trace Context tracestate header name.
	HeaderTracestate = "tracestate"

	// TraceVersion00 is the supported W3C Trace Context version.
	TraceVersion00 byte = 0x00
	// TraceFlagSampled indicates the trace is sampled (bit 0 of trace-flags).
	TraceFlagSampled TraceFlags = 0x01

	maxTracestateEntries = 32
)

var (
	// ErrInvalidTraceparent indicates a malformed W3C traceparent header.
	ErrInvalidTraceparent = errors.New("telemetry: invalid W3C traceparent")
	// ErrInvalidTracestate indicates a malformed W3C tracestate header.
	ErrInvalidTracestate = errors.New("telemetry: invalid W3C tracestate")
)

// TraceID is a 16-byte W3C trace identifier.
type TraceID [16]byte

// String returns the 32-character lowercase hex representation.
func (id TraceID) String() string {
	return hex.EncodeToString(id[:])
}

// IsValid reports whether id is non-zero.
func (id TraceID) IsValid() bool {
	for _, b := range id {
		if b != 0 {
			return true
		}
	}
	return false
}

// SpanID is an 8-byte W3C span identifier.
type SpanID [8]byte

// String returns the 16-character lowercase hex representation.
func (id SpanID) String() string {
	return hex.EncodeToString(id[:])
}

// IsValid reports whether id is non-zero.
func (id SpanID) IsValid() bool {
	for _, b := range id {
		if b != 0 {
			return true
		}
	}
	return false
}

// TraceFlags holds the 8-bit W3C trace-flags field.
type TraceFlags byte

// IsSampled reports whether the sampled flag is set.
func (f TraceFlags) IsSampled() bool {
	return f&TraceFlagSampled != 0
}

// TraceStateEntry is a single vendor key/value pair in a W3C tracestate header.
type TraceStateEntry struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// TraceState holds an ordered list of W3C tracestate entries (newest first).
type TraceState struct {
	entries []TraceStateEntry
}

// Entries returns a copy of the tracestate entries in W3C precedence order.
func (ts TraceState) Entries() []TraceStateEntry {
	out := make([]TraceStateEntry, len(ts.entries))
	copy(out, ts.entries)
	return out
}

// Len returns the number of entries in ts.
func (ts TraceState) Len() int {
	return len(ts.entries)
}

// Get looks up key in ts.
func (ts TraceState) Get(key string) (string, bool) {
	for _, e := range ts.entries {
		if e.Key == key {
			return e.Value, true
		}
	}
	return "", false
}

// Set returns a new TraceState with key=value inserted at the front (replacing
// any existing entry for key) per W3C Trace Context precedence rules.
func (ts TraceState) Set(key, value string) (TraceState, error) {
	if !isValidTracestateKey(key) || !isValidTracestateValue(value) {
		return TraceState{}, fmt.Errorf("%w: invalid entry %q=%q", ErrInvalidTracestate, key, value)
	}
	next := make([]TraceStateEntry, 0, len(ts.entries)+1)
	next = append(next, TraceStateEntry{Key: key, Value: value})
	for _, e := range ts.entries {
		if e.Key == key {
			continue
		}
		if len(next) >= maxTracestateEntries {
			break
		}
		next = append(next, e)
	}
	return TraceState{entries: next}, nil
}

// Delete returns a new TraceState without key.
func (ts TraceState) Delete(key string) TraceState {
	next := make([]TraceStateEntry, 0, len(ts.entries))
	for _, e := range ts.entries {
		if e.Key != key {
			next = append(next, e)
		}
	}
	return TraceState{entries: next}
}

// String formats ts as a W3C tracestate header value.
func (ts TraceState) String() string {
	if len(ts.entries) == 0 {
		return ""
	}
	var b strings.Builder
	for i, e := range ts.entries {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(e.Key)
		b.WriteByte('=')
		b.WriteString(e.Value)
	}
	return b.String()
}

// TraceContext holds a propagated W3C traceparent and tracestate context.
type TraceContext struct {
	Version    byte
	TraceID    TraceID
	ParentID   SpanID
	TraceFlags TraceFlags
	TraceState TraceState
	Remote     bool
}

// IsValid reports whether tc carries a valid non-zero TraceID and ParentID.
func (tc TraceContext) IsValid() bool {
	return tc.Version != 0xff && tc.TraceID.IsValid() && tc.ParentID.IsValid()
}

// Traceparent formats tc as a W3C traceparent header string.
func (tc TraceContext) Traceparent() string {
	return FormatTraceparent(tc)
}

// FormatTraceparent formats tc as `<version>-<trace-id>-<parent-id>-<trace-flags>`.
func FormatTraceparent(tc TraceContext) string {
	return fmt.Sprintf("%02x-%s-%s-%02x", tc.Version, tc.TraceID.String(), tc.ParentID.String(), byte(tc.TraceFlags))
}

// ParseTraceparent parses and validates a W3C traceparent header value.
func ParseTraceparent(header string) (TraceContext, error) {
	trimmed := strings.TrimSpace(header)
	parts := strings.Split(trimmed, "-")
	if len(parts) < 4 {
		return TraceContext{}, fmt.Errorf("%w: expected 4 dash-separated fields", ErrInvalidTraceparent)
	}

	verBytes, err := decodeLowerHexExact(parts[0], 1)
	if err != nil {
		return TraceContext{}, fmt.Errorf("%w: version: %v", ErrInvalidTraceparent, err)
	}
	version := verBytes[0]
	if version == 0xff {
		return TraceContext{}, fmt.Errorf("%w: forbidden version ff", ErrInvalidTraceparent)
	}
	if version == TraceVersion00 && len(parts) != 4 {
		return TraceContext{}, fmt.Errorf("%w: version 00 requires exactly 4 fields", ErrInvalidTraceparent)
	}

	traceBytes, err := decodeLowerHexExact(parts[1], 16)
	if err != nil {
		return TraceContext{}, fmt.Errorf("%w: trace-id: %v", ErrInvalidTraceparent, err)
	}
	var traceID TraceID
	copy(traceID[:], traceBytes)
	if !traceID.IsValid() {
		return TraceContext{}, fmt.Errorf("%w: trace-id must not be all zeros", ErrInvalidTraceparent)
	}

	parentBytes, err := decodeLowerHexExact(parts[2], 8)
	if err != nil {
		return TraceContext{}, fmt.Errorf("%w: parent-id: %v", ErrInvalidTraceparent, err)
	}
	var parentID SpanID
	copy(parentID[:], parentBytes)
	if !parentID.IsValid() {
		return TraceContext{}, fmt.Errorf("%w: parent-id must not be all zeros", ErrInvalidTraceparent)
	}

	flagBytes, err := decodeLowerHexExact(parts[3], 1)
	if err != nil {
		return TraceContext{}, fmt.Errorf("%w: trace-flags: %v", ErrInvalidTraceparent, err)
	}

	return TraceContext{
		Version:    version,
		TraceID:    traceID,
		ParentID:   parentID,
		TraceFlags: TraceFlags(flagBytes[0]),
		Remote:     true,
	}, nil
}

func decodeLowerHexExact(s string, byteLen int) ([]byte, error) {
	if len(s) != byteLen*2 {
		return nil, fmt.Errorf("expected %d hex chars, got %d", byteLen*2, len(s))
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return nil, fmt.Errorf("non-lowercase-hex char %q", c)
		}
	}
	return hex.DecodeString(s)
}

// ParseTracestate parses a single W3C tracestate header value.
func ParseTracestate(header string) (TraceState, error) {
	return ParseTracestateValues([]string{header})
}

// ParseTracestateValues parses one or more W3C tracestate header values in
// header-list order.
func ParseTracestateValues(headers []string) (TraceState, error) {
	seen := make(map[string]struct{})
	var entries []TraceStateEntry
	for _, hdr := range headers {
		for _, member := range strings.Split(hdr, ",") {
			m := strings.TrimSpace(member)
			if m == "" {
				continue
			}
			eq := strings.IndexByte(m, '=')
			if eq <= 0 {
				return TraceState{}, fmt.Errorf("%w: member %q missing '='", ErrInvalidTracestate, m)
			}
			key := m[:eq]
			val := m[eq+1:]
			if !isValidTracestateKey(key) || !isValidTracestateValue(val) {
				return TraceState{}, fmt.Errorf("%w: invalid member %q", ErrInvalidTracestate, m)
			}
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			entries = append(entries, TraceStateEntry{Key: key, Value: val})
			if len(entries) > maxTracestateEntries {
				return TraceState{}, fmt.Errorf("%w: exceeds %d entries", ErrInvalidTracestate, maxTracestateEntries)
			}
		}
	}
	return TraceState{entries: entries}, nil
}

func isValidTracestateKey(key string) bool {
	if key == "" || len(key) > 256 {
		return false
	}
	at := strings.IndexByte(key, '@')
	if at >= 0 {
		if strings.IndexByte(key[at+1:], '@') >= 0 {
			return false
		}
		tenant := key[:at]
		vendor := key[at+1:]
		if len(tenant) == 0 || len(tenant) > 241 || len(vendor) == 0 || len(vendor) > 14 {
			return false
		}
		if !isLowerAlnum(tenant[0]) || !isLowerAlpha(vendor[0]) {
			return false
		}
		return allValidKeyChars(tenant) && allValidKeyChars(vendor)
	}
	if !isLowerAlpha(key[0]) {
		return false
	}
	return allValidKeyChars(key)
}

func allValidKeyChars(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if isLowerAlnum(c) || c == '_' || c == '-' || c == '*' || c == '/' {
			continue
		}
		return false
	}
	return true
}

func isLowerAlpha(c byte) bool { return c >= 'a' && c <= 'z' }
func isLowerAlnum(c byte) bool { return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') }

func isValidTracestateValue(val string) bool {
	if val == "" || len(val) > 256 {
		return false
	}
	if val[len(val)-1] == ' ' {
		return false
	}
	for i := 0; i < len(val); i++ {
		c := val[i]
		if c < 0x20 || c > 0x7e || c == ',' || c == '=' {
			return false
		}
	}
	return true
}

// NewRootTraceContext creates a fresh root W3C TraceContext using crypto/rand.
func NewRootTraceContext(sampled bool) (TraceContext, error) {
	return newRootTraceContextFromReader(rand.Reader, sampled)
}

func newRootTraceContextFromReader(r io.Reader, sampled bool) (TraceContext, error) {
	var traceID TraceID
	var spanID SpanID
	if err := readNonZeroID(r, traceID[:]); err != nil {
		return TraceContext{}, err
	}
	if err := readNonZeroID(r, spanID[:]); err != nil {
		return TraceContext{}, err
	}
	var flags TraceFlags
	if sampled {
		flags = TraceFlagSampled
	}
	return TraceContext{
		Version:    TraceVersion00,
		TraceID:    traceID,
		ParentID:   spanID,
		TraceFlags: flags,
	}, nil
}

// NewChildSpan derives a child TraceContext sharing tc.TraceID and tc.TraceState
// with a newly generated SpanID, returning (childContext, oldParentSpanID, err).
func (tc TraceContext) NewChildSpan() (TraceContext, SpanID, error) {
	return tc.newChildSpanFromReader(rand.Reader)
}

func (tc TraceContext) newChildSpanFromReader(r io.Reader) (TraceContext, SpanID, error) {
	if !tc.IsValid() {
		return TraceContext{}, SpanID{}, ErrInvalidTraceparent
	}
	var childID SpanID
	if err := readNonZeroID(r, childID[:]); err != nil {
		return TraceContext{}, SpanID{}, err
	}
	prevParent := tc.ParentID
	child := tc
	child.ParentID = childID
	child.Remote = false
	return child, prevParent, nil
}

func readNonZeroID(r io.Reader, dst []byte) error {
	if r == nil {
		r = rand.Reader
	}
	for attempt := 0; attempt < 4; attempt++ {
		if _, err := io.ReadFull(r, dst); err != nil {
			return err
		}
		for _, b := range dst {
			if b != 0 {
				return nil
			}
		}
	}
	return errors.New("telemetry: entropy produced all-zero trace/span ID")
}

type traceContextKey struct{}

// ContextWithTrace attaches tc to ctx.
func ContextWithTrace(ctx context.Context, tc TraceContext) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, traceContextKey{}, tc)
}

// TraceFromContext retrieves a TraceContext from ctx if present and valid.
func TraceFromContext(ctx context.Context) (TraceContext, bool) {
	if ctx == nil {
		return TraceContext{}, false
	}
	tc, ok := ctx.Value(traceContextKey{}).(TraceContext)
	if !ok || !tc.IsValid() {
		return TraceContext{}, false
	}
	return tc, true
}

// ExtractHTTPTrace extracts W3C traceparent & tracestate headers from r.
func ExtractHTTPTrace(r *http.Request) (TraceContext, bool) {
	if r == nil {
		return TraceContext{}, false
	}
	return ExtractHeaderTrace(r.Header)
}

// ExtractHeaderTrace extracts W3C traceparent & tracestate from HTTP headers.
func ExtractHeaderTrace(h http.Header) (TraceContext, bool) {
	if h == nil {
		return TraceContext{}, false
	}
	tp := h.Get(HeaderTraceparent)
	if strings.TrimSpace(tp) == "" {
		return TraceContext{}, false
	}
	tc, err := ParseTraceparent(tp)
	if err != nil {
		return TraceContext{}, false
	}
	if vals := h.Values(HeaderTracestate); len(vals) > 0 {
		if ts, err := ParseTracestateValues(vals); err == nil {
			tc.TraceState = ts
		}
	}
	return tc, true
}

// InjectHTTPTrace writes W3C traceparent and tracestate headers onto h.
func InjectHTTPTrace(h http.Header, tc TraceContext) {
	if h == nil || !tc.IsValid() {
		return
	}
	h.Set(HeaderTraceparent, FormatTraceparent(tc))
	if ts := tc.TraceState.String(); ts != "" {
		h.Set(HeaderTracestate, ts)
	}
}

// HTMLTraceMetaTags renders HTML <meta> tags carrying traceparent and
// tracestate for SSR document bootstrapping into client WASM/Scene3D runtimes.
func HTMLTraceMetaTags(tc TraceContext) string {
	if !tc.IsValid() {
		return ""
	}
	var b strings.Builder
	b.WriteString(`<meta name="traceparent" content="`)
	b.WriteString(html.EscapeString(FormatTraceparent(tc)))
	b.WriteString(`">`)
	if ts := tc.TraceState.String(); ts != "" {
		b.WriteString(`<meta name="tracestate" content="`)
		b.WriteString(html.EscapeString(ts))
		b.WriteString(`">`)
	}
	return b.String()
}

// OTelSpanKind follows the OpenTelemetry OTLP SpanKind enum.
type OTelSpanKind int

const (
	OTelSpanKindUnspecified OTelSpanKind = 0
	OTelSpanKindInternal    OTelSpanKind = 1
	OTelSpanKindServer      OTelSpanKind = 2
	OTelSpanKindClient      OTelSpanKind = 3
	OTelSpanKindProducer    OTelSpanKind = 4
	OTelSpanKindConsumer    OTelSpanKind = 5
)

// OTelStatusCode follows the OpenTelemetry OTLP StatusCode enum.
type OTelStatusCode int

const (
	OTelStatusUnset OTelStatusCode = 0
	OTelStatusOK    OTelStatusCode = 1
	OTelStatusError OTelStatusCode = 2
)

// OTelAnyValue represents an OTLP JSON attribute value.
type OTelAnyValue struct {
	StringValue *string  `json:"stringValue,omitempty"`
	BoolValue   *bool    `json:"boolValue,omitempty"`
	IntValue    *string  `json:"intValue,omitempty"`
	DoubleValue *float64 `json:"doubleValue,omitempty"`
}

// OTelKeyValue is an OTLP JSON span or resource attribute.
type OTelKeyValue struct {
	Key   string       `json:"key"`
	Value OTelAnyValue `json:"value"`
}

// OTelStatus is the OTLP JSON status of a span.
type OTelStatus struct {
	Code    OTelStatusCode `json:"code"`
	Message string         `json:"message,omitempty"`
}

// OTelSpan represents an OpenTelemetry OTLP JSON span.
type OTelSpan struct {
	TraceID           string         `json:"traceId"`
	SpanID            string         `json:"spanId"`
	ParentSpanID      string         `json:"parentSpanId,omitempty"`
	TraceState        string         `json:"traceState,omitempty"`
	Name              string         `json:"name"`
	Kind              OTelSpanKind   `json:"kind"`
	StartTimeUnixNano uint64         `json:"startTimeUnixNano,string"`
	EndTimeUnixNano   uint64         `json:"endTimeUnixNano,string"`
	Attributes        []OTelKeyValue `json:"attributes,omitempty"`
	Status            OTelStatus     `json:"status"`
}

// OTelScope describes the instrumentation scope for OTLP export.
type OTelScope struct {
	Name    string `json:"name"`
	Version string `json:"version,omitempty"`
}

// OTelScopeSpans groups spans emitted by one instrumentation scope.
type OTelScopeSpans struct {
	Scope OTelScope  `json:"scope"`
	Spans []OTelSpan `json:"spans"`
}

// OTelResource describes the resource emitting OTel spans.
type OTelResource struct {
	Attributes []OTelKeyValue `json:"attributes,omitempty"`
}

// OTelResourceSpans is one resource batch in OTLP ExportTraceServiceRequest.
type OTelResourceSpans struct {
	Resource   OTelResource     `json:"resource"`
	ScopeSpans []OTelScopeSpans `json:"scopeSpans"`
}

// OTelExportTraceServiceRequest is the standard OTLP/JSON export envelope.
type OTelExportTraceServiceRequest struct {
	ResourceSpans []OTelResourceSpans `json:"resourceSpans"`
}

// StringAttr builds an OTelKeyValue holding a string attribute.
func StringAttr(key, value string) OTelKeyValue {
	return OTelKeyValue{Key: key, Value: OTelAnyValue{StringValue: &value}}
}

// BoolAttr builds an OTelKeyValue holding a bool attribute.
func BoolAttr(key string, value bool) OTelKeyValue {
	return OTelKeyValue{Key: key, Value: OTelAnyValue{BoolValue: &value}}
}

// IntAttr builds an OTelKeyValue holding an integer attribute (OTLP string-encoded int64).
func IntAttr(key string, value int64) OTelKeyValue {
	s := fmt.Sprintf("%d", value)
	return OTelKeyValue{Key: key, Value: OTelAnyValue{IntValue: &s}}
}

// FloatAttr builds an OTelKeyValue holding a double attribute.
func FloatAttr(key string, value float64) OTelKeyValue {
	return OTelKeyValue{Key: key, Value: OTelAnyValue{DoubleValue: &value}}
}

// SpanExporter receives completed OTel spans.
type SpanExporter interface {
	ExportSpans(ctx context.Context, spans []OTelSpan) error
}

// InMemorySpanRecorder is a thread-safe SpanExporter for tests and local
// inspection.
type InMemorySpanRecorder struct {
	mu    sync.Mutex
	spans []OTelSpan
}

// ExportSpans appends spans to the in-memory recorder.
// cloneOTelSpan deep-copies a span, including attribute pointer values, so
// recorder storage never aliases caller- or snapshot-owned memory.
func cloneOTelSpan(sp OTelSpan) OTelSpan {
	clone := sp
	if len(sp.Attributes) > 0 {
		clone.Attributes = make([]OTelKeyValue, len(sp.Attributes))
		for i, attr := range sp.Attributes {
			copied := attr
			if attr.Value.StringValue != nil {
				v := *attr.Value.StringValue
				copied.Value.StringValue = &v
			}
			if attr.Value.BoolValue != nil {
				v := *attr.Value.BoolValue
				copied.Value.BoolValue = &v
			}
			if attr.Value.IntValue != nil {
				v := *attr.Value.IntValue
				copied.Value.IntValue = &v
			}
			if attr.Value.DoubleValue != nil {
				v := *attr.Value.DoubleValue
				copied.Value.DoubleValue = &v
			}
			clone.Attributes[i] = copied
		}
	}
	return clone
}

func (r *InMemorySpanRecorder) ExportSpans(_ context.Context, spans []OTelSpan) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, sp := range spans {
		r.spans = append(r.spans, cloneOTelSpan(sp))
	}
	return nil
}

// Spans returns a snapshot of all recorded spans.
func (r *InMemorySpanRecorder) Spans() []OTelSpan {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]OTelSpan, len(r.spans))
	for i, sp := range r.spans {
		out[i] = cloneOTelSpan(sp)
	}
	return out
}

// Reset clears all recorded spans.
func (r *InMemorySpanRecorder) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.spans = nil
}

// OTLPJSON serializes all recorded spans in OTLP/JSON format.
func (r *InMemorySpanRecorder) OTLPJSON(serviceName string) ([]byte, error) {
	return FormatOTLPSpansJSON(serviceName, r.Spans())
}

// FormatOTLPSpansJSON formats spans into a standard OTLP/JSON
// ExportTraceServiceRequest payload.
func FormatOTLPSpansJSON(serviceName string, spans []OTelSpan) ([]byte, error) {
	if strings.TrimSpace(serviceName) == "" {
		serviceName = "gosx"
	}
	payload := OTelExportTraceServiceRequest{
		ResourceSpans: []OTelResourceSpans{{
			Resource: OTelResource{
				Attributes: []OTelKeyValue{
					StringAttr("service.name", serviceName),
				},
			},
			ScopeSpans: []OTelScopeSpans{{
				Scope: OTelScope{
					Name:    "m31labs.dev/gosx/telemetry",
					Version: "1.0.0",
				},
				Spans: append([]OTelSpan(nil), spans...),
			}},
		}},
	}
	return json.Marshal(payload)
}

// ParseOTLPSpansJSON decodes an OTLP/JSON ExportTraceServiceRequest payload.
func ParseOTLPSpansJSON(data []byte) (OTelExportTraceServiceRequest, error) {
	var req OTelExportTraceServiceRequest
	if err := json.Unmarshal(data, &req); err != nil {
		return OTelExportTraceServiceRequest{}, fmt.Errorf("telemetry: decode OTLP spans: %w", err)
	}
	return req, nil
}

type statusCaptureWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (w *statusCaptureWriter) WriteHeader(code int) {
	// Informational responses do not commit the final status.
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		w.ResponseWriter.WriteHeader(code)
		return
	}
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusCaptureWriter) Write(b []byte) (int, error) {
	if !w.wroteHeader {
		w.wroteHeader = true
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

// Flush forwards to the underlying writer so streaming handlers work, and
// commits the implicit 200 like Write does.
func (w *statusCaptureWriter) Flush() {
	if !w.wroteHeader {
		w.wroteHeader = true
		w.status = http.StatusOK
	}
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Hijack forwards to the underlying writer so WebSocket upgrades (which
// assert http.Hijacker directly) work through TraceMiddleware.
func (w *statusCaptureWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("telemetry: underlying ResponseWriter does not support hijacking")
	}
	return hj.Hijack()
}

// Unwrap exposes the underlying writer to http.ResponseController.
func (w *statusCaptureWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

// TraceMiddleware extracts incoming W3C traceparent & tracestate headers (or
// creates a root trace), propagates the active child TraceContext through
// r.Context() and response headers, and exports an SSR HTTP server span.
func TraceMiddleware(serviceName string, exporter SpanExporter) func(http.Handler) http.Handler {
	if strings.TrimSpace(serviceName) == "" {
		serviceName = "gosx-ssr"
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			incoming, ok := ExtractHTTPTrace(r)
			var childTC TraceContext
			var parentSpanID string
			if ok {
				var err error
				var prev SpanID
				childTC, prev, err = incoming.NewChildSpan()
				if err == nil {
					parentSpanID = prev.String()
				}
			}
			if !childTC.IsValid() {
				root, err := NewRootTraceContext(true)
				if err == nil {
					childTC = root
				}
			}

			InjectHTTPTrace(w.Header(), childTC)
			ctx := ContextWithTrace(r.Context(), childTC)
			cw := &statusCaptureWriter{ResponseWriter: w, status: http.StatusOK}
			if next != nil {
				next.ServeHTTP(cw, r.WithContext(ctx))
			}

			if exporter != nil && childTC.IsValid() {
				end := time.Now()
				status := OTelStatusOK
				if cw.status >= 500 {
					status = OTelStatusError
				}
				span := OTelSpan{
					TraceID:           childTC.TraceID.String(),
					SpanID:            childTC.ParentID.String(),
					ParentSpanID:      parentSpanID,
					TraceState:        childTC.TraceState.String(),
					Name:              "HTTP " + r.Method + " " + r.URL.Path,
					Kind:              OTelSpanKindServer,
					StartTimeUnixNano: uint64(start.UnixNano()),
					EndTimeUnixNano:   uint64(end.UnixNano()),
					Attributes: []OTelKeyValue{
						StringAttr("service.name", serviceName),
						StringAttr("http.request.method", r.Method),
						StringAttr("url.path", r.URL.Path),
						IntAttr("http.response.status_code", int64(cw.status)),
					},
					Status: OTelStatus{Code: status},
				}
				_ = exporter.ExportSpans(ctx, []OTelSpan{span})
			}
		})
	}
}

// WASMBridgeTraceMetadata carries W3C traceparent & tracestate across the
// SSR-to-WASM runtime boundary into client-side islands and Scene3D surfaces.
type WASMBridgeTraceMetadata struct {
	Traceparent  string            `json:"traceparent"`
	Tracestate   string            `json:"tracestate,omitempty"`
	TraceID      string            `json:"traceId"`
	ParentSpanID string            `json:"parentSpanId"`
	Sampled      bool              `json:"sampled"`
	SurfaceID    string            `json:"surfaceId,omitempty"`
	Route        string            `json:"route,omitempty"`
	Attributes   map[string]string `json:"attributes,omitempty"`
}

// NewWASMBridgeMetadata derives a child bridge span from ctx's TraceContext
// (creating a new sampled root if none exists) and produces metadata suitable
// for JSON/DOM transport to the WASM island or Scene3D bridge.
func NewWASMBridgeMetadata(ctx context.Context, surfaceID, route string) (WASMBridgeTraceMetadata, TraceContext, error) {
	parent, ok := TraceFromContext(ctx)
	if !ok {
		var err error
		parent, err = NewRootTraceContext(true)
		if err != nil {
			return WASMBridgeTraceMetadata{}, TraceContext{}, err
		}
	}
	bridgeTC, _, err := parent.NewChildSpan()
	if err != nil {
		return WASMBridgeTraceMetadata{}, TraceContext{}, err
	}
	meta := WASMBridgeTraceMetadata{
		Traceparent:  FormatTraceparent(bridgeTC),
		Tracestate:   bridgeTC.TraceState.String(),
		TraceID:      bridgeTC.TraceID.String(),
		ParentSpanID: bridgeTC.ParentID.String(),
		Sampled:      bridgeTC.TraceFlags.IsSampled(),
		SurfaceID:    surfaceID,
		Route:        route,
	}
	return meta, bridgeTC, nil
}

// EncodeWASMBridgeMetadata serializes WASMBridgeTraceMetadata to JSON for
// embedding in SSR hydration scripts or bridge payloads.
func EncodeWASMBridgeMetadata(ctx context.Context, surfaceID, route string) ([]byte, error) {
	meta, _, err := NewWASMBridgeMetadata(ctx, surfaceID, route)
	if err != nil {
		return nil, err
	}
	return json.Marshal(meta)
}

// DecodeWASMBridgeMetadata decodes JSON bridge metadata and reconstructs a
// validated W3C TraceContext preserving traceparent and tracestate.
func DecodeWASMBridgeMetadata(raw []byte) (TraceContext, WASMBridgeTraceMetadata, error) {
	var meta WASMBridgeTraceMetadata
	if err := json.Unmarshal(raw, &meta); err != nil {
		return TraceContext{}, WASMBridgeTraceMetadata{}, fmt.Errorf("telemetry: decode WASM bridge metadata: %w", err)
	}
	tc, err := ParseTraceparent(meta.Traceparent)
	if err != nil {
		return TraceContext{}, WASMBridgeTraceMetadata{}, err
	}
	if strings.TrimSpace(meta.Tracestate) != "" {
		ts, err := ParseTracestate(meta.Tracestate)
		if err != nil {
			return TraceContext{}, WASMBridgeTraceMetadata{}, err
		}
		tc.TraceState = ts
	}
	return tc, meta, nil
}

// ContextFromWASMBridgeMetadata decodes raw WASM bridge metadata and attaches
// the restored TraceContext onto ctx.
func ContextFromWASMBridgeMetadata(ctx context.Context, raw []byte) (context.Context, WASMBridgeTraceMetadata, error) {
	tc, meta, err := DecodeWASMBridgeMetadata(raw)
	if err != nil {
		return ctx, WASMBridgeTraceMetadata{}, err
	}
	return ContextWithTrace(ctx, tc), meta, nil
}

// GPUFramePassTiming describes a single Scene3D GPU render or compute pass
// timing sample (for example shadow, skin, cluster, main, or post).
type GPUFramePassTiming struct {
	Name       string  `json:"name"`
	Kind       string  `json:"kind,omitempty"` // "render" | "compute" | "shadow" | "post"
	OffsetMS   float64 `json:"offsetMs"`
	DurationMS float64 `json:"durationMs"`
	DrawCalls  int     `json:"drawCalls,omitempty"`
	Source     string  `json:"source,omitempty"`
}

// GPUFrameTrace describes one Scene3D rendered frame and its GPU pass timings.
type GPUFrameTrace struct {
	SurfaceID   string               `json:"surfaceId"`
	Renderer    string               `json:"renderer"` // "webgpu" | "webgl2"
	FrameSeq    uint64               `json:"frameSeq"`
	FrameStart  time.Time            `json:"frameStart"`
	TotalGPUMS  float64              `json:"totalGpuMs"`
	CPUSubmitMS float64              `json:"cpuSubmitMs"`
	Passes      []GPUFramePassTiming `json:"passes"`
}

// RecordScene3DGPUFrame builds a parent `scene3d.frame` OTel span linked to
// ctx's TraceContext (e.g. from WASM bridge metadata) plus child spans for each
// GPU pass in frame, exporting them to exporter if non-nil.
func RecordScene3DGPUFrame(ctx context.Context, frame GPUFrameTrace, exporter SpanExporter) ([]OTelSpan, TraceContext, error) {
	parent, ok := TraceFromContext(ctx)
	if !ok {
		var err error
		parent, err = NewRootTraceContext(true)
		if err != nil {
			return nil, TraceContext{}, err
		}
	}
	frameTC, grandParentID, err := parent.NewChildSpan()
	if err != nil {
		return nil, TraceContext{}, err
	}

	frameStart := frame.FrameStart
	if frameStart.IsZero() {
		frameStart = time.Now()
	}
	totalMS := frame.TotalGPUMS
	if totalMS <= 0 {
		for _, p := range frame.Passes {
			end := p.OffsetMS + p.DurationMS
			if end > totalMS {
				totalMS = end
			}
		}
	}
	if totalMS < 0 {
		totalMS = 0
	}
	frameEnd := frameStart.Add(time.Duration(totalMS * float64(time.Millisecond)))

	spans := make([]OTelSpan, 0, 1+len(frame.Passes))
	frameSpan := OTelSpan{
		TraceID:           frameTC.TraceID.String(),
		SpanID:            frameTC.ParentID.String(),
		ParentSpanID:      grandParentID.String(),
		TraceState:        frameTC.TraceState.String(),
		Name:              "scene3d.frame",
		Kind:              OTelSpanKindInternal,
		StartTimeUnixNano: uint64(frameStart.UnixNano()),
		EndTimeUnixNano:   uint64(frameEnd.UnixNano()),
		Attributes: []OTelKeyValue{
			StringAttr("scene3d.surface_id", frame.SurfaceID),
			StringAttr("scene3d.renderer", frame.Renderer),
			IntAttr("scene3d.frame_seq", int64(frame.FrameSeq)),
			FloatAttr("scene3d.gpu_ms", totalMS),
			FloatAttr("scene3d.cpu_submit_ms", frame.CPUSubmitMS),
			IntAttr("scene3d.pass_count", int64(len(frame.Passes))),
		},
		Status: OTelStatus{Code: OTelStatusOK},
	}
	spans = append(spans, frameSpan)

	for _, pass := range frame.Passes {
		passTC, _, err := frameTC.NewChildSpan()
		if err != nil {
			return nil, TraceContext{}, err
		}
		offsetMS := pass.OffsetMS
		if offsetMS < 0 {
			offsetMS = 0
		}
		durMS := pass.DurationMS
		if durMS < 0 {
			durMS = 0
		}
		pStart := frameStart.Add(time.Duration(offsetMS * float64(time.Millisecond)))
		pEnd := pStart.Add(time.Duration(durMS * float64(time.Millisecond)))

		passKind := pass.Kind
		if passKind == "" {
			passKind = "render"
		}
		attrs := []OTelKeyValue{
			StringAttr("scene3d.surface_id", frame.SurfaceID),
			StringAttr("gpu.pass.name", pass.Name),
			StringAttr("gpu.pass.kind", passKind),
			FloatAttr("gpu.pass.offset_ms", offsetMS),
			FloatAttr("gpu.pass.duration_ms", durMS),
			IntAttr("gpu.draw_calls", int64(pass.DrawCalls)),
		}
		if pass.Source != "" {
			attrs = append(attrs, StringAttr("gpu.pass.source", pass.Source))
		}

		spans = append(spans, OTelSpan{
			TraceID:           passTC.TraceID.String(),
			SpanID:            passTC.ParentID.String(),
			ParentSpanID:      frameSpan.SpanID,
			TraceState:        passTC.TraceState.String(),
			Name:              "scene3d.gpu.pass." + pass.Name,
			Kind:              OTelSpanKindInternal,
			StartTimeUnixNano: uint64(pStart.UnixNano()),
			EndTimeUnixNano:   uint64(pEnd.UnixNano()),
			Attributes:        attrs,
			Status:            OTelStatus{Code: OTelStatusOK},
		})
	}

	if exporter != nil {
		if err := exporter.ExportSpans(ctx, spans); err != nil {
			return nil, TraceContext{}, err
		}
	}
	return spans, frameTC, nil
}

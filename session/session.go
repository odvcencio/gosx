package session

import (
	"bufio"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"m31labs.dev/gosx/internal/httpcache"
)

type contextKey string

const (
	storeContextKey  contextKey = "gosx.session.store"
	defaultFlashKey             = "__gosx_flash"
	defaultCSRFKey              = "__gosx_csrf"
	defaultCSRFField            = "csrf_token"
	hostCookiePrefix            = "__Host-"

	// HKDF info strings for the v3 cookie format. Encryption and signing
	// use separate derived keys so a leak or misuse of one does not
	// compromise the other.
	sessionV3EncryptionHKDFInfo = "gosx/session/v3/aes-256-gcm"
	sessionV3SigningHKDFInfo    = "gosx/session/v3/hmac-sha256"
)

const (
	// DefaultMaxAge is the session lifetime that New applies when
	// Options.MaxAge is zero. The manager stamps every cookie with the
	// issuance time and rejects a cookie that is older than this limit.
	DefaultMaxAge = 30 * 24 * time.Hour

	// DefaultLegacyCookieGrace is the window in which the manager still
	// accepts a cookie that carries no issuance timestamp. The window starts
	// when the process creates the manager.
	DefaultLegacyCookieGrace = 30 * 24 * time.Hour

	// MaxCookieSize is the per-cookie byte budget from RFC 6265. Browsers may
	// drop a larger cookie without a report, so the manager refuses to write
	// one.
	MaxCookieSize = 4096

	// clockSkewTolerance accepts a cookie stamped a short time in the future.
	// Two servers behind one load balancer can disagree by a few minutes.
	clockSkewTolerance = 5 * time.Minute
)

var (
	// ErrSessionExpired reports a cookie that is older than the configured
	// max age. The manager drops the session and starts an empty one.
	ErrSessionExpired = errors.New("session cookie expired")

	// ErrSessionTimestampInFuture reports a cookie stamped further ahead than
	// the clock skew tolerance allows.
	ErrSessionTimestampInFuture = errors.New("session cookie issued in the future")

	// ErrSessionTooLarge reports a session that exceeds MaxCookieSize. The
	// manager refuses to write the cookie instead of losing the write later.
	ErrSessionTooLarge = errors.New("session cookie exceeds the browser size limit")
)

// Options configures a cookie-backed session manager.
type Options struct {
	CookieName string
	Path       string
	Domain     string

	// MaxAge limits both the browser cookie lifetime and the server-side
	// session lifetime. New applies DefaultMaxAge when MaxAge is zero.
	MaxAge time.Duration

	// Secure marks the cookie Secure, so a browser sends it over HTTPS only.
	// New sets Secure to true unless AllowInsecure is true.
	Secure bool

	// AllowInsecure clears the Secure flag for local HTTP development. Set it
	// only when you serve plain HTTP on purpose.
	AllowInsecure bool

	// Partitioned enables CHIPS storage scoped to the top-level site. It requires
	// SameSite=None and Secure, including when the session is deleted.
	Partitioned bool

	HTTPOnly        bool
	SameSite        http.SameSite
	Encrypt         bool
	PreviousSecrets []string

	// LegacyCookieGrace sets how long the manager accepts a cookie that
	// carries no issuance timestamp. New applies DefaultLegacyCookieGrace
	// when the value is zero. Give a negative value to reject every
	// timestamp-free cookie at once.
	LegacyCookieGrace time.Duration

	// OnError receives cookie write failures, such as an oversized session.
	// The manager logs the failure when OnError is nil.
	OnError func(error)

	// MaxCSRFBodyBytes bounds form bodies read to find a CSRF field. The
	// default is 1 MiB. Set this to the action upload limit for larger native
	// multipart forms. A header token avoids this read; downstream action
	// limits still apply because Protect restores the unparsed body.
	MaxCSRFBodyBytes int64

	// TrustedOrigins permits explicitly trusted browser origins in Protect.
	// Values must be absolute HTTP(S) origins without a path.
	TrustedOrigins []string

	// AllowedHosts restricts the request hosts accepted by Protect. When empty,
	// Protect compares Origin with the direct request's host and scheme.
	AllowedHosts []string

	// ForwardedTrust reads forwarded headers only from listed proxies and only
	// for AllowedHosts. Proxies must replace client-supplied forwarded headers.
	ForwardedTrust ForwardedTrust
}

// Manager loads and persists signed cookie sessions.
type Manager struct {
	secret          []byte
	previousSecrets [][]byte
	v3Keys          []sessionV3Keys // immutable key material derived once for current and previous secrets
	opts            Options
	now             func() time.Time
	startedAt       time.Time
	origin          *originPolicy
}

type sessionV3Keys struct {
	encryption []byte
	signing    []byte
}

type sessionEnvelope struct {
	Values  map[string]any   `json:"values,omitempty"`
	Flashes map[string][]any `json:"flashes,omitempty"`

	// IssuedAt is the Unix millisecond at which the manager signed the
	// envelope. The value sits inside the signed and encrypted payload, so a
	// client cannot change it. decodeCookie compares it against
	// Options.MaxAge. Zero marks a cookie from a release that did not stamp
	// the envelope.
	IssuedAt int64 `json:"iat_ms,omitempty"`
}

// Store holds request-scoped session state.
type Store struct {
	manager         *Manager
	values          map[string]any
	incomingFlashes map[string][]any
	outgoingFlashes map[string][]any
	dirty           bool
	destroyed       bool
	writeErr        error
	existing        bool
	cookiePresent   bool
	// accessed records that the handler read or wrote session state, so the
	// response can depend on the visitor's session. Only such responses get
	// Vary: Cookie and private caching; a handler that never touches the
	// session (static and runtime assets) keeps its own cache headers.
	accessed          bool
	responseCSRFToken string
	csrfRotated       bool
}

// New creates a new cookie-backed session manager.
func New(secret string, opts Options) (*Manager, error) {
	if len(secret) < 16 {
		return nil, fmt.Errorf("session secret must be at least 16 bytes")
	}
	if opts.CookieName == "" {
		opts.CookieName = "gosx_session"
	}
	if opts.Path == "" {
		opts.Path = "/"
	}
	if opts.MaxCSRFBodyBytes <= 0 {
		opts.MaxCSRFBodyBytes = 1 << 20
	}
	if opts.MaxAge == 0 {
		opts.MaxAge = DefaultMaxAge
	}
	if opts.MaxAge < 0 {
		return nil, fmt.Errorf("session max age must not be negative")
	}
	if opts.LegacyCookieGrace == 0 {
		opts.LegacyCookieGrace = DefaultLegacyCookieGrace
	}
	// Default to a Secure cookie. A session cookie sent over plain HTTP is
	// readable by any network attacker, so the safe value must be the
	// default. Set AllowInsecure for local HTTP development.
	if !opts.Secure && !opts.AllowInsecure {
		opts.Secure = true
	}
	if opts.HTTPOnly == false {
		opts.HTTPOnly = true
	}
	if opts.SameSite == 0 {
		opts.SameSite = http.SameSiteLaxMode
	}
	if opts.SameSite == http.SameSiteNoneMode && !opts.Secure {
		return nil, fmt.Errorf("session: SameSite=None requires Secure")
	}
	if opts.Partitioned && (!opts.Secure || opts.SameSite != http.SameSiteNoneMode) {
		return nil, fmt.Errorf("session: partitioned cookies require SameSite=None and Secure")
	}
	if err := validateHostPrefix(opts); err != nil {
		return nil, err
	}
	origin, err := newOriginPolicy(opts)
	if err != nil {
		return nil, err
	}
	secretBytes := []byte(secret)
	previousSecrets := normalizePreviousSecrets(opts.PreviousSecrets)
	v3Keys := make([]sessionV3Keys, 1+len(previousSecrets))
	for i := range v3Keys {
		keySecret := secretBytes
		if i > 0 {
			keySecret = previousSecrets[i-1]
		}
		keys, err := deriveSessionV3Keys(keySecret)
		if err != nil {
			return nil, err
		}
		v3Keys[i] = keys
	}
	return &Manager{
		secret:          secretBytes,
		previousSecrets: previousSecrets,
		v3Keys:          v3Keys,
		opts:            opts,
		now:             time.Now,
		startedAt:       time.Now(),
		origin:          origin,
	}, nil
}

// validateHostPrefix enforces the browser rules for the __Host- cookie name
// prefix. A browser rejects such a cookie unless it is Secure, has the path
// "/", and carries no Domain attribute.
func validateHostPrefix(opts Options) error {
	if !strings.HasPrefix(opts.CookieName, hostCookiePrefix) {
		return nil
	}
	if !opts.Secure {
		return fmt.Errorf("%s cookie name requires a secure cookie", hostCookiePrefix)
	}
	if opts.Domain != "" {
		return fmt.Errorf("%s cookie name must not set a domain", hostCookiePrefix)
	}
	if opts.Path != "/" {
		return fmt.Errorf("%s cookie name requires the path /", hostCookiePrefix)
	}
	return nil
}

// MustNew creates a new session manager.
//
// Deprecated: use New and handle the returned error. MustNew returns nil when
// configuration is invalid.
func MustNew(secret string, opts Options) *Manager {
	manager, err := New(secret, opts)
	if err != nil {
		return nil
	}
	return manager
}

// Middleware loads the session store and persists changes back to the cookie.
func (m *Manager) Middleware(next http.Handler) http.Handler {
	if next == nil {
		next = http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	}
	if m == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "session manager is not configured", http.StatusInternalServerError)
		})
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		store := m.load(r)
		ctx := context.WithValue(r.Context(), storeContextKey, store)
		request, cachePolicy := httpcache.WithPolicy(r.WithContext(ctx))
		writer := &responseWriter{
			ResponseWriter: w,
			store:          store,
			cachePolicy:    cachePolicy,
			status:         http.StatusOK,
		}
		next.ServeHTTP(writer, request)
		writer.commitCookie()
	})
}

// Protect checks browser origins on unsafe requests and also requires a token
// whenever a session exists. Anonymous browser forms can submit without first
// creating a cookie. Clients with neither Sec-Fetch-Site nor Origin must still
// supply a session token. Origin checks never replace an existing session's
// token check, and a valid token never overrides a rejected browser origin.
func (m *Manager) Protect(next http.Handler) http.Handler {
	if next == nil {
		next = http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	}
	if m == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "session manager is not configured", http.StatusInternalServerError)
		})
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !csrfProtectedMethod(r.Method) {
			next.ServeHTTP(w, r)
			return
		}
		store := m.Get(r)
		if store == nil {
			http.Error(w, "session middleware required before csrf protection", http.StatusInternalServerError)
			return
		}
		browserOrigin, err := m.origin.check(r)
		if err != nil {
			writeCSRFFailure(w, r)
			return
		}
		if browserOrigin && !store.existing && !store.dirty {
			next.ServeHTTP(w, r)
			return
		}
		expected := store.String(defaultCSRFKey)
		actual := r.Header.Get("X-CSRF-Token")
		if expected == "" {
			writeCSRFFailure(w, r)
			return
		}
		if actual == "" && !requestWantsJSON(r) {
			contentType, params, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if contentType == "application/x-www-form-urlencoded" || contentType == "multipart/form-data" {
				if r.PostForm != nil && (contentType != "multipart/form-data" || r.MultipartForm != nil) {
					// An upstream form handler has already consumed the body.
					// Use its parsed fields instead of rereading an empty stream.
					actual = r.PostForm.Get(defaultCSRFField)
				} else {
					body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, m.opts.MaxCSRFBodyBytes))
					if err != nil {
						http.Error(w, "request body too large or unreadable", http.StatusRequestEntityTooLarge)
						return
					}
					r.Body = io.NopCloser(bytes.NewReader(body))
					if contentType == "multipart/form-data" {
						actual = multipartCSRFToken(body, params["boundary"])
					} else if form, err := url.ParseQuery(string(body)); err == nil {
						actual = form.Get(defaultCSRFField)
					}
				}
			}
		}
		if !constantTimeSessionStringEqual(expected, unmaskCSRFToken(actual)) {
			writeCSRFFailure(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Read only the CSRF field, without populating Request.MultipartForm or
// bypassing the action's own parser and body limit.
func multipartCSRFToken(body []byte, boundary string) string {
	reader := multipart.NewReader(bytes.NewReader(body), boundary)
	for {
		part, err := reader.NextPart()
		if err != nil {
			return ""
		}
		if part.FormName() == defaultCSRFField && part.FileName() == "" {
			token, err := io.ReadAll(io.LimitReader(part, 256))
			if err == nil {
				return string(token)
			}
			return ""
		}
		part.Close()
	}
}

// Get returns the request-scoped store for the manager.
func (m *Manager) Get(r *http.Request) *Store {
	if m == nil {
		return nil
	}
	store := Current(r)
	if store == nil || store.manager != m {
		return nil
	}
	return store
}

// Token returns a CSRF token only when the request already has session state.
// Reading it on an anonymous request returns empty without creating a cookie.
func (m *Manager) Token(r *http.Request) string {
	store := m.Get(r)
	if store == nil {
		return ""
	}
	return store.responseToken()
}

// Current returns the request-scoped session store loaded by Middleware.
// Calling it marks the response as session-dependent (Vary: Cookie, and
// private caching when the visitor has a session). Framework handlers serving
// explicitly classified immutable assets can ignore reads, but never writes.
func Current(r *http.Request) *Store {
	store := currentStore(r)
	if store != nil {
		store.accessed = true
	}
	return store
}

func currentStore(r *http.Request) *Store {
	if r == nil {
		return nil
	}
	store, _ := r.Context().Value(storeContextKey).(*Store)
	return store
}

// HasState reports whether the response can depend on a visitor's session.
// Invalid cookies also bypass shared HTML so stale or forged cookies cannot
// select a public representation while middleware handles their replacement.
func HasState(r *http.Request) bool {
	store := Current(r)
	return store != nil && (store.cookiePresent || store.dirty || store.existing)
}

func addCookieVary(headers http.Header) {
	for _, value := range headers.Values("Vary") {
		for _, field := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(field), "Cookie") || strings.TrimSpace(field) == "*" {
				return
			}
		}
	}
	headers.Add("Vary", "Cookie")
}

// Token returns the current session's CSRF token. An anonymous read returns
// empty; writing session data first enables the token on the same request.
func Token(r *http.Request) string {
	store := Current(r)
	if store == nil {
		return ""
	}
	return store.responseToken()
}

// Values returns a shallow copy of the current session values.
func Values(r *http.Request) map[string]any {
	store := Current(r)
	if store == nil {
		return map[string]any{}
	}
	return store.Values()
}

// FlashValues returns the flashes loaded for the current request.
func FlashValues(r *http.Request) map[string][]any {
	store := Current(r)
	if store == nil {
		return map[string][]any{}
	}
	return store.AllFlashes()
}

// AddFlash appends a flash value that will be available on the next request.
func AddFlash(r *http.Request, key string, value any) bool {
	store := Current(r)
	if store == nil {
		return false
	}
	store.AddFlash(key, value)
	return true
}

// Destroy marks the current request session for deletion.
func Destroy(r *http.Request) {
	store := Current(r)
	if store == nil {
		return
	}
	store.Destroy()
}

// Value returns a session value by key.
func (s *Store) Value(key string) any {
	if s == nil {
		return nil
	}
	return s.values[key]
}

// String returns a string session value by key.
func (s *Store) String(key string) string {
	if s == nil {
		return ""
	}
	value, _ := s.values[key].(string)
	return value
}

// Decode unmarshals a stored session value into dst.
//
// It reports whether dst was populated. False covers every failure without
// separating them: a nil store, a nil dst, a key that was never set, a value
// that will not marshal, and a value whose shape does not fit dst. A caller
// that needs to tell "absent" from "present but wrong shape" must ask through
// another method first; this one collapses both to false.
//
// The round trip goes through JSON, so dst receives what json.Unmarshal would
// produce and not the stored Go value. A value stored as a struct and decoded
// into a map arrives as a map, and unexported fields do not survive.
//
// On a shape mismatch dst may already hold partially decoded fields, because
// json.Unmarshal writes as it goes. Treat dst as undefined when this returns
// false.
func (s *Store) Decode(key string, dst any) bool {
	if s == nil || dst == nil {
		return false
	}
	value, ok := s.values[key]
	if !ok {
		return false
	}
	data, err := json.Marshal(value)
	if err != nil {
		return false
	}
	return json.Unmarshal(data, dst) == nil
}

// Set stores a session value.
func (s *Store) Set(key string, value any) {
	if s == nil {
		return
	}
	s.destroyed = false
	if s.values == nil {
		s.values = make(map[string]any)
	}
	s.values[key] = value
	s.dirty = true
}

// Delete removes a session value.
func (s *Store) Delete(key string) {
	if s == nil {
		return
	}
	if s.values == nil {
		s.values = make(map[string]any)
	}
	delete(s.values, key)
	s.dirty = true
}

// Values returns a shallow copy of the store values.
func (s *Store) Values() map[string]any {
	if s == nil || len(s.values) == 0 {
		return map[string]any{}
	}
	out := make(map[string]any, len(s.values))
	for key, value := range s.values {
		out[key] = value
	}
	return out
}

// AddFlash appends a flash value for the next request.
func (s *Store) AddFlash(key string, value any) {
	if s == nil {
		return
	}
	s.destroyed = false
	if key == "" {
		key = defaultFlashKey
	}
	if s.outgoingFlashes == nil {
		s.outgoingFlashes = make(map[string][]any)
	}
	s.outgoingFlashes[key] = append(s.outgoingFlashes[key], value)
	s.dirty = true
}

// Flashes returns the flash values loaded for this request.
func (s *Store) Flashes(key string) []any {
	if s == nil {
		return nil
	}
	values := s.incomingFlashes[key]
	if len(values) == 0 {
		return nil
	}
	out := make([]any, len(values))
	copy(out, values)
	return out
}

// AllFlashes returns all flash values loaded for this request.
func (s *Store) AllFlashes() map[string][]any {
	if s == nil || len(s.incomingFlashes) == 0 {
		return map[string][]any{}
	}
	out := make(map[string][]any, len(s.incomingFlashes))
	for key, values := range s.incomingFlashes {
		cp := make([]any, len(values))
		copy(cp, values)
		out[key] = cp
	}
	return out
}

// Renew clears prior session state and rotates the CSRF token at an
// authentication boundary. Cookie sessions require an application-managed
// server-side session version when previously issued cookies must be revoked.
func (s *Store) Renew() {
	if s == nil {
		return
	}
	s.Destroy()
	s.destroyed = false
	s.ensureCSRFToken()
}

// Destroy deletes the current session cookie.
func (s *Store) Destroy() {
	if s == nil {
		return
	}
	s.values = map[string]any{}
	s.incomingFlashes = map[string][]any{}
	s.outgoingFlashes = map[string][]any{}
	s.dirty = true
	s.destroyed = true
	s.responseCSRFToken = ""
	s.csrfRotated = true
}

// Mask the stored token with a fresh random pad for each response. The prefix
// distinguishes masked tokens from legacy raw tokens during rolling upgrades.
func (s *Store) responseToken() string {
	token := s.ensureCSRFToken()
	if token == "" {
		return ""
	}
	if s.responseCSRFToken == "" {
		s.responseCSRFToken = maskCSRFToken(token)
	}
	return s.responseCSRFToken
}

func maskCSRFToken(token string) string {
	pad := make([]byte, len(token))
	if _, err := rand.Read(pad); err != nil {
		panic("session: crypto/rand failed")
	}
	masked := make([]byte, len(token)*2)
	copy(masked, pad)
	for i := range token {
		masked[len(token)+i] = pad[i] ^ token[i]
	}
	return "masked:" + base64.RawURLEncoding.EncodeToString(masked)
}

func unmaskCSRFToken(token string) string {
	if !strings.HasPrefix(token, "masked:") {
		return token
	}
	rawSize := base64.RawURLEncoding.EncodedLen(32)
	if len(token) != len("masked:")+base64.RawURLEncoding.EncodedLen(rawSize*2) {
		return ""
	}
	masked, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(token, "masked:"))
	if err != nil || len(masked) != rawSize*2 {
		return ""
	}
	n := len(masked) / 2
	for i := 0; i < n; i++ {
		masked[i] ^= masked[n+i]
	}
	return string(masked[:n])
}

func (s *Store) ensureCSRFToken() string {
	if s == nil || s.destroyed || (!s.existing && !s.dirty) {
		return ""
	}
	if token, ok := s.values[defaultCSRFKey].(string); ok && token != "" {
		return token
	}
	token := randomToken(32)
	s.Set(defaultCSRFKey, token)
	return token
}

func (m *Manager) load(r *http.Request) *Store {
	store := &Store{
		manager: m,
	}

	if r == nil {
		return store
	}
	cookie, err := r.Cookie(m.opts.CookieName)
	if err != nil {
		return store
	}
	store.cookiePresent = true
	if cookie.Value == "" {
		return store
	}

	envelope, refresh, err := m.decodeCookie(cookie.Value)
	if err != nil {
		return store
	}
	store.existing = true
	store.values = envelope.Values
	store.incomingFlashes = envelope.Flashes
	if len(store.incomingFlashes) > 0 {
		store.dirty = true
	}
	if refresh {
		store.dirty = true
	}
	return store
}

func (m *Manager) clock() time.Time {
	if m == nil || m.now == nil {
		return time.Now()
	}
	return m.now()
}

func (m *Manager) encode(store *Store) (string, error) {
	envelope := sessionEnvelope{
		Values:   store.values,
		Flashes:  store.outgoingFlashes,
		IssuedAt: m.clock().UnixMilli(),
	}
	payload, err := json.Marshal(envelope)
	if err != nil {
		return "", err
	}
	if m.opts.Encrypt {
		encrypted, err := encryptSessionPayloadV3WithKey(m.v3Keys[0].encryption, m.opts.CookieName, payload)
		if err != nil {
			return "", err
		}
		body := base64.RawURLEncoding.EncodeToString(encrypted)
		signature := sessionSignature(m.v3Keys[0].signing, []byte("v3."+body))
		return "v3." + body + "." + base64.RawURLEncoding.EncodeToString(signature), nil
	}
	body := base64.RawURLEncoding.EncodeToString(payload)
	signature := sessionSignature(m.secret, payload)
	return body + "." + base64.RawURLEncoding.EncodeToString(signature), nil
}

func (m *Manager) decode(value string) (sessionEnvelope, error) {
	envelope, _, err := m.decodeCookie(value)
	return envelope, err
}

func (m *Manager) decodeCookie(value string) (sessionEnvelope, bool, error) {
	parts := strings.Split(value, ".")
	var (
		envelope sessionEnvelope
		refresh  bool
		err      error
	)
	switch {
	case len(parts) == 2:
		envelope, refresh, err = m.decodeLegacyCookie(parts[0], parts[1])
	case len(parts) == 3 && parts[0] == "v2":
		envelope, refresh, err = m.decodeEncryptedCookie(parts[1], parts[2])
	case len(parts) == 3 && parts[0] == "v3":
		envelope, refresh, err = m.decodeEncryptedV3Cookie(parts[1], parts[2])
	default:
		return sessionEnvelope{}, false, fmt.Errorf("invalid session cookie format")
	}
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	// All cookie formats carry the issuance timestamp in the signed payload,
	// so one age check covers the legacy 2-part cookie, the v2 cookie and
	// the v3 cookie.
	ageRefresh, err := m.checkEnvelopeAge(envelope)
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	return envelope, refresh || ageRefresh, nil
}

// checkEnvelopeAge enforces the server-side session lifetime. It reports
// whether the caller must write a fresh cookie.
//
// A cookie without a timestamp comes from a GoSX release that did not stamp
// the envelope. The manager accepts such a cookie inside
// Options.LegacyCookieGrace and re-issues it with a timestamp, so an upgrade
// does not sign every user out. Trade-off: a captured timestamp-free cookie
// still replays inside that window, and the window restarts with the process.
// Set Options.LegacyCookieGrace to a negative value after the rollout to
// reject every timestamp-free cookie.
func (m *Manager) checkEnvelopeAge(envelope sessionEnvelope) (bool, error) {
	now := m.clock()
	maxAge := m.opts.MaxAge
	if maxAge <= 0 {
		maxAge = DefaultMaxAge
	}
	if envelope.IssuedAt == 0 {
		grace := m.opts.LegacyCookieGrace
		if grace < 0 {
			return false, ErrSessionExpired
		}
		if now.After(m.startedAt.Add(grace)) {
			return false, ErrSessionExpired
		}
		return true, nil
	}
	issuedAt := time.UnixMilli(envelope.IssuedAt)
	if issuedAt.After(now.Add(clockSkewTolerance)) {
		return false, ErrSessionTimestampInFuture
	}
	age := now.Sub(issuedAt)
	if age > maxAge {
		return false, ErrSessionExpired
	}
	// Renew an active session once it passes half of its lifetime. An idle
	// session still expires at max age.
	if age > maxAge/2 {
		return true, nil
	}
	return false, nil
}

func (m *Manager) decodeLegacyCookie(payloadPart, signaturePart string) (sessionEnvelope, bool, error) {
	payload, err := base64.RawURLEncoding.DecodeString(payloadPart)
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	signature, err := base64.RawURLEncoding.DecodeString(signaturePart)
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	keyIndex, ok := m.matchingSecret(payload, signature)
	if !ok {
		return sessionEnvelope{}, false, fmt.Errorf("invalid session signature")
	}
	envelope, err := decodeSessionEnvelope(payload)
	return envelope, keyIndex != 0 || m.opts.Encrypt, err
}

// decodeEncryptedCookie opens a legacy v2 cookie (SHA-256(secret)
// AES-GCM key, nil AAD, HMAC with the raw secret over "v2."+body).
func (m *Manager) decodeEncryptedCookie(bodyPart, signaturePart string) (sessionEnvelope, bool, error) {
	ciphertext, err := base64.RawURLEncoding.DecodeString(bodyPart)
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	signature, err := base64.RawURLEncoding.DecodeString(signaturePart)
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	signed := []byte("v2." + bodyPart)
	keyIndex, ok := m.matchingSecret(signed, signature)
	if !ok {
		return sessionEnvelope{}, false, fmt.Errorf("invalid session signature")
	}
	payload, err := decryptSessionPayload(m.secretAt(keyIndex), ciphertext)
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	envelope, err := decodeSessionEnvelope(payload)
	// v2 is a previous wire format: rewrite it as v3 when this manager
	// encrypts, mirroring how a legacy cookie is upgraded.
	return envelope, keyIndex != 0 || m.opts.Encrypt, err
}

// decodeEncryptedV3Cookie opens a v3 cookie: HMAC-SHA256 with the
// HKDF-derived signing key over "v3."+body, then AES-256-GCM with the
// HKDF-derived encryption key and []byte(cookieName+":v3") as AAD.
func (m *Manager) decodeEncryptedV3Cookie(bodyPart, signaturePart string) (sessionEnvelope, bool, error) {
	ciphertext, err := base64.RawURLEncoding.DecodeString(bodyPart)
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	signature, err := base64.RawURLEncoding.DecodeString(signaturePart)
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	signed := []byte("v3." + bodyPart)
	keyIndex, ok := m.matchingV3Secret(signed, signature)
	if !ok {
		return sessionEnvelope{}, false, fmt.Errorf("invalid session signature")
	}
	payload, err := decryptSessionPayloadV3WithKey(m.v3Keys[keyIndex].encryption, m.opts.CookieName, ciphertext)
	if err != nil {
		return sessionEnvelope{}, false, err
	}
	envelope, err := decodeSessionEnvelope(payload)
	return envelope, keyIndex != 0, err
}

func decodeSessionEnvelope(payload []byte) (sessionEnvelope, error) {
	var envelope sessionEnvelope
	if err := json.Unmarshal(payload, &envelope); err != nil {
		return sessionEnvelope{}, err
	}
	return envelope, nil
}

func (m *Manager) matchingSecret(message []byte, signature []byte) (int, bool) {
	for i := 0; i < 1+len(m.previousSecrets); i++ {
		if subtle.ConstantTimeCompare(sessionSignature(m.secretAt(i), message), signature) == 1 {
			return i, true
		}
	}
	return 0, false
}

// matchingV3Secret reports which secret (current first, then
// PreviousSecrets in order) produced a v3 signature, using the cached signing
// key for each candidate.
func (m *Manager) matchingV3Secret(message []byte, signature []byte) (int, bool) {
	for i := range m.v3Keys {
		if subtle.ConstantTimeCompare(sessionSignature(m.v3Keys[i].signing, message), signature) == 1 {
			return i, true
		}
	}
	return 0, false
}

func (m *Manager) secretAt(index int) []byte {
	if index == 0 {
		return m.secret
	}
	return m.previousSecrets[index-1]
}

func sessionSignature(secret []byte, message []byte) []byte {
	mac := hmac.New(sha256.New, secret)
	mac.Write(message)
	return mac.Sum(nil)
}

func constantTimeSessionStringEqual(a, b string) bool {
	aHash := sha256.Sum256([]byte(a))
	bHash := sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(aHash[:], bHash[:]) == 1 && len(a) == len(b)
}

func encryptSessionPayload(secret []byte, payload []byte) ([]byte, error) {
	block, err := aes.NewCipher(sessionEncryptionKey(secret))
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(nonce)+len(payload)+aead.Overhead())
	out = append(out, nonce...)
	out = aead.Seal(out, nonce, payload, nil)
	return out, nil
}

func decryptSessionPayload(secret []byte, ciphertext []byte) ([]byte, error) {
	block, err := aes.NewCipher(sessionEncryptionKey(secret))
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(ciphertext) < aead.NonceSize() {
		return nil, fmt.Errorf("encrypted session payload is too short")
	}
	nonce := ciphertext[:aead.NonceSize()]
	body := ciphertext[aead.NonceSize():]
	return aead.Open(nil, nonce, body, nil)
}

func sessionEncryptionKey(secret []byte) []byte {
	sum := sha256.Sum256(secret)
	return sum[:]
}

// deriveSessionV3EncryptionKey derives the 32-byte AES-256-GCM key for
// the v3 format via HKDF-SHA256 with info "gosx/session/v3/aes-256-gcm".
func deriveSessionV3EncryptionKey(secret []byte) ([]byte, error) {
	return hkdf.Key(sha256.New, secret, nil, sessionV3EncryptionHKDFInfo, 32)
}

// deriveSessionV3SigningKey derives the 32-byte HMAC-SHA256 key for the
// v3 format via HKDF-SHA256 with info "gosx/session/v3/hmac-sha256".
func deriveSessionV3SigningKey(secret []byte) ([]byte, error) {
	return hkdf.Key(sha256.New, secret, nil, sessionV3SigningHKDFInfo, 32)
}

func deriveSessionV3Keys(secret []byte) (sessionV3Keys, error) {
	encryption, err := deriveSessionV3EncryptionKey(secret)
	if err != nil {
		return sessionV3Keys{}, err
	}
	signing, err := deriveSessionV3SigningKey(secret)
	if err != nil {
		return sessionV3Keys{}, err
	}
	return sessionV3Keys{encryption: encryption, signing: signing}, nil
}

// encryptSessionPayloadV3 seals payload with the HKDF-derived AES-256-GCM
// key, binding []byte(cookieName+":v3") as AAD. The returned bytes are
// nonce || sealed payload, matching the v2 layout.
func encryptSessionPayloadV3(secret []byte, cookieName string, payload []byte) ([]byte, error) {
	encryptionKey, err := deriveSessionV3EncryptionKey(secret)
	if err != nil {
		return nil, err
	}
	return encryptSessionPayloadV3WithKey(encryptionKey, cookieName, payload)
}

func encryptSessionPayloadV3WithKey(encryptionKey []byte, cookieName string, payload []byte) ([]byte, error) {
	block, err := aes.NewCipher(encryptionKey)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(nonce)+len(payload)+aead.Overhead())
	out = append(out, nonce...)
	out = aead.Seal(out, nonce, payload, []byte(cookieName+":v3"))
	return out, nil
}

// decryptSessionPayloadV3 opens a payload sealed by
// encryptSessionPayloadV3, requiring the same cookie-name AAD.
func decryptSessionPayloadV3(secret []byte, cookieName string, ciphertext []byte) ([]byte, error) {
	encryptionKey, err := deriveSessionV3EncryptionKey(secret)
	if err != nil {
		return nil, err
	}
	return decryptSessionPayloadV3WithKey(encryptionKey, cookieName, ciphertext)
}

func decryptSessionPayloadV3WithKey(encryptionKey []byte, cookieName string, ciphertext []byte) ([]byte, error) {
	block, err := aes.NewCipher(encryptionKey)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(ciphertext) < aead.NonceSize() {
		return nil, fmt.Errorf("encrypted session payload is too short")
	}
	nonce := ciphertext[:aead.NonceSize()]
	body := ciphertext[aead.NonceSize():]
	return aead.Open(nil, nonce, body, []byte(cookieName+":v3"))
}

func normalizePreviousSecrets(values []string) [][]byte {
	if len(values) == 0 {
		return nil
	}
	out := make([][]byte, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if len(value) < 16 {
			continue
		}
		secret := []byte(value)
		if len(out) == 0 || !bytes.Equal(out[len(out)-1], secret) {
			out = append(out, secret)
		}
	}
	return out
}

func (m *Manager) writeCookie(w http.ResponseWriter, store *Store) error {
	if w == nil || store == nil {
		return nil
	}
	if store.destroyed || sessionEmpty(store) {
		http.SetCookie(w, &http.Cookie{
			Name:        m.opts.CookieName,
			Value:       "",
			Path:        m.opts.Path,
			Domain:      m.opts.Domain,
			MaxAge:      -1,
			Expires:     time.Unix(0, 0),
			Secure:      m.opts.Secure,
			HttpOnly:    m.opts.HTTPOnly,
			SameSite:    m.opts.SameSite,
			Partitioned: m.opts.Partitioned,
		})
		return nil
	}
	// Every persisted session carries a token, including a session first
	// created by an anonymous form's flash or validation state.
	store.ensureCSRFToken()
	encoded, err := m.encode(store)
	if err != nil {
		return err
	}
	cookie := &http.Cookie{
		Name:        m.opts.CookieName,
		Value:       encoded,
		Path:        m.opts.Path,
		Domain:      m.opts.Domain,
		MaxAge:      int(m.opts.MaxAge / time.Second),
		Expires:     m.clock().Add(m.opts.MaxAge),
		Secure:      m.opts.Secure,
		HttpOnly:    m.opts.HTTPOnly,
		SameSite:    m.opts.SameSite,
		Partitioned: m.opts.Partitioned,
	}
	// Report an oversized cookie. A browser drops a cookie above the RFC 6265
	// budget without any signal, so the session would vanish at random.
	if size := len(cookie.String()); size > MaxCookieSize {
		return fmt.Errorf("%w: %d of %d bytes", ErrSessionTooLarge, size, MaxCookieSize)
	}
	http.SetCookie(w, cookie)
	return nil
}

func (m *Manager) reportError(err error) {
	if m == nil || err == nil {
		return
	}
	if m.opts.OnError != nil {
		m.opts.OnError(err)
		return
	}
	log.Printf("[gosx] session: %v", err)
}

// Err returns the last cookie write failure for this request, such as an
// oversized session. It returns nil when the write succeeded.
func (s *Store) Err() error {
	if s == nil {
		return nil
	}
	return s.writeErr
}

func sessionEmpty(store *Store) bool {
	if store == nil {
		return true
	}
	return len(store.values) == 0 && len(store.outgoingFlashes) == 0
}

type responseWriter struct {
	http.ResponseWriter
	store       *Store
	cachePolicy *httpcache.Policy
	status      int
	committed   bool
}

func (w *responseWriter) WriteHeader(status int) {
	if status >= 100 && status < 200 && status != http.StatusSwitchingProtocols {
		w.ResponseWriter.WriteHeader(status)
		return
	}
	if !w.committed {
		w.status = status
	}
	w.commitCookie()
	w.ResponseWriter.WriteHeader(status)
}

func (w *responseWriter) Write(data []byte) (int, error) {
	if !w.committed {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(data)
}

func (w *responseWriter) Flush() {
	if flusher, ok := w.ResponseWriter.(http.Flusher); ok {
		if !w.committed {
			w.WriteHeader(http.StatusOK)
		}
		flusher.Flush()
	}
}

func (w *responseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("response writer does not support hijacking")
	}
	return hijacker.Hijack()
}

func (w *responseWriter) Push(target string, opts *http.PushOptions) error {
	if pusher, ok := w.ResponseWriter.(http.Pusher); ok {
		return pusher.Push(target, opts)
	}
	return http.ErrNotSupported
}

func (w *responseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *responseWriter) commitCookie() {
	if w.committed {
		return
	}
	w.committed = true
	// Classification comes from the handler that resolved immutable bytes,
	// never from the URL or a public cache header. Reads in global middleware
	// do not personalize these bytes; writes and unsafe final headers still do.
	dirty := w.store != nil && w.store.dirty
	publicAsset := !dirty && w.cachePolicy.AllowsImmutable(w.Header(), w.status)
	private := dirty || len(w.Header().Values("Set-Cookie")) > 0 ||
		(w.cachePolicy.IsImmutableAsset() && !publicAsset)
	if publicAsset {
		w.Header().Set("Cache-Control", httpcache.Immutable)
	} else if w.store != nil && (w.store.accessed || dirty) {
		addCookieVary(w.Header())
		private = private || w.store.cookiePresent
	}
	if private {
		w.Header().Set("Cache-Control", httpcache.Private)
	}
	if w.store == nil || !w.store.dirty {
		return
	}
	if err := w.store.manager.writeCookie(w.ResponseWriter, w.store); err != nil {
		w.store.writeErr = err
		w.store.manager.reportError(err)
	} else if w.store.csrfRotated {
		// Enhanced actions can continue after authentication changes without
		// retaining a token from the previous cookie session.
		w.Header().Set("X-CSRF-Token", w.store.responseToken())
	}
	w.store.dirty = false
}

func csrfProtectedMethod(method string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	default:
		return true
	}
}

func requestWantsJSON(r *http.Request) bool {
	if r == nil {
		return false
	}
	accept := r.Header.Get("Accept")
	contentType := r.Header.Get("Content-Type")
	return strings.Contains(accept, "application/json") || strings.HasPrefix(contentType, "application/json")
}

func writeCSRFFailure(w http.ResponseWriter, r *http.Request) {
	if requestWantsJSON(r) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": "invalid csrf token",
		})
		return
	}
	http.Error(w, "invalid csrf token", http.StatusForbidden)
}

func randomToken(size int) string {
	buf := make([]byte, size)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		panic(fmt.Sprintf("session: crypto/rand failed while generating token: %v", err))
	}
	return base64.RawURLEncoding.EncodeToString(buf)
}

package session

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Helpers unique to the v3 tests (avoid colliding with helpers in other
// session test files).

func v3TestEnvelope(t *testing.T, values map[string]any) []byte {
	t.Helper()
	payload, err := json.Marshal(sessionEnvelope{Values: values, IssuedAt: time.Now().UnixMilli()})
	if err != nil {
		t.Fatalf("marshal envelope: %v", err)
	}
	return payload
}

// craftV1Cookie builds a legacy (v1) signed-only cookie exactly as the
// pre-v3 writer did: base64(payload) + "." + base64(HMAC(rawSecret, payload)).
func craftV1Cookie(t *testing.T, secret string, values map[string]any) string {
	t.Helper()
	payload := v3TestEnvelope(t, values)
	body := base64.RawURLEncoding.EncodeToString(payload)
	sig := sessionSignature([]byte(secret), payload)
	return body + "." + base64.RawURLEncoding.EncodeToString(sig)
}

// craftV2Cookie builds an encrypted v2 cookie exactly as the pre-v3 writer
// did: SHA-256(secret) AES-GCM key, nil AAD, HMAC(rawSecret, "v2."+body).
func craftV2Cookie(t *testing.T, secret string, values map[string]any) string {
	t.Helper()
	payload := v3TestEnvelope(t, values)
	encrypted, err := encryptSessionPayload([]byte(secret), payload)
	if err != nil {
		t.Fatalf("encrypt v2 payload: %v", err)
	}
	body := base64.RawURLEncoding.EncodeToString(encrypted)
	sig := sessionSignature([]byte(secret), []byte("v2."+body))
	return "v2." + body + "." + base64.RawURLEncoding.EncodeToString(sig)
}

// craftV3Cookie builds a v3 cookie independently from the production
// helpers, straight from the specification: HKDF-derived keys, GCM AAD
// []byte(cookieName+":v3"), signature HMAC(derivedSigningKey, "v3."+body).
// A manager that deviates from the wire format (different signed string,
// AAD, key derivation or nonce layout) will fail to open it.
func craftV3Cookie(t *testing.T, secret, cookieName string, values map[string]any) string {
	t.Helper()
	payload := v3TestEnvelope(t, values)
	encKey, err := hkdf.Key(sha256.New, []byte(secret), nil, "gosx/session/v3/aes-256-gcm", 32)
	if err != nil {
		t.Fatalf("hkdf encryption key: %v", err)
	}
	signKey, err := hkdf.Key(sha256.New, []byte(secret), nil, "gosx/session/v3/hmac-sha256", 32)
	if err != nil {
		t.Fatalf("hkdf signing key: %v", err)
	}
	block, err := aes.NewCipher(encKey)
	if err != nil {
		t.Fatalf("aes: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("gcm: %v", err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		t.Fatalf("nonce: %v", err)
	}
	aad := []byte(cookieName + ":v3")
	sealed := gcm.Seal(nil, nonce, payload, aad)
	body := base64.RawURLEncoding.EncodeToString(append(append([]byte{}, nonce...), sealed...))
	mac := hmac.New(sha256.New, signKey)
	mac.Write([]byte("v3." + body))
	return "v3." + body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func TestV3RoundTrip(t *testing.T) {
	manager := MustNew("session-v3-secret-value-01", Options{Encrypt: true})
	store := &Store{values: map[string]any{"team": "platform", "n": float64(42)}}
	encoded, err := manager.encode(store)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if !strings.HasPrefix(encoded, "v3.") {
		t.Fatalf("expected v3 cookie, got %q", encoded)
	}
	parts := strings.Split(encoded, ".")
	if len(parts) != 3 || parts[0] != "v3" {
		t.Fatalf("expected 3-part v3 cookie, got %q", encoded)
	}
	if strings.Contains(encoded, "platform") {
		t.Fatalf("v3 cookie exposed plaintext: %q", encoded)
	}
	envelope, refresh, err := manager.decodeCookie(encoded)
	if err != nil {
		t.Fatalf("decode v3: %v", err)
	}
	if refresh {
		t.Fatal("fresh v3 cookie with current secret should not need refresh")
	}
	if envelope.Values["team"] != "platform" {
		t.Fatalf("roundtrip team = %v, want platform", envelope.Values["team"])
	}
	if envelope.Values["n"] != float64(42) {
		t.Fatalf("roundtrip n = %v, want 42", envelope.Values["n"])
	}
}

func TestV3MiddlewareRoundTrip(t *testing.T) {
	manager := MustNew("session-v3-mw-secret-value", Options{Encrypt: true})
	setRes := httptest.NewRecorder()
	manager.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		Current(r).Set("team", "platform")
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(setRes, httptest.NewRequest(http.MethodGet, "/set", nil))
	cookie := setRes.Result().Cookies()[0]
	if !strings.HasPrefix(cookie.Value, "v3.") {
		t.Fatalf("middleware should emit v3, got %q", cookie.Value)
	}
	var got string
	readReq := httptest.NewRequest(http.MethodGet, "/read", nil)
	readReq.AddCookie(cookie)
	manager.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = Current(r).String("team")
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(httptest.NewRecorder(), readReq)
	if got != "platform" {
		t.Fatalf("middleware roundtrip got %q, want platform", got)
	}
}

func TestV3AADBindsCookieName(t *testing.T) {
	secret := "session-v3-aad-secret-value"
	managerA := MustNew(secret, Options{Encrypt: true, CookieName: "session_a"})
	managerB := MustNew(secret, Options{Encrypt: true, CookieName: "session_b"})
	encoded, err := managerA.encode(&Store{values: map[string]any{"team": "platform"}})
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if _, err := managerA.decode(encoded); err != nil {
		t.Fatalf("own cookie name should decode: %v", err)
	}
	if _, err := managerB.decode(encoded); err == nil {
		t.Fatal("v3 cookie transplanted to a different cookie name decoded successfully (AAD binding broken)")
	}
	// Also via HTTP: managerB must see an empty session, not managerA's.
	var got string
	req := httptest.NewRequest(http.MethodGet, "/read", nil)
	req.AddCookie(&http.Cookie{Name: "session_b", Value: encoded})
	managerB.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = Current(r).String("team")
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(httptest.NewRecorder(), req)
	if got != "" {
		t.Fatalf("transplanted cookie leaked value %q", got)
	}
}

func TestV3RejectsVersionTransplant(t *testing.T) {
	manager := MustNew("session-v3-ver-secret-value", Options{Encrypt: true})
	encoded, err := manager.encode(&Store{values: map[string]any{"team": "platform"}})
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	// Relabelling v3 as v2 must fail: the v2 verifier uses raw-secret HMAC
	// and a different key, and the v2 string is not a valid v2 signature.
	asV2 := "v2." + strings.TrimPrefix(encoded, "v3.")
	if _, err := manager.decode(asV2); err == nil {
		t.Fatal("v3 cookie relabelled as v2 decoded successfully")
	}
	// Relabelling as legacy must fail too.
	parts := strings.Split(encoded, ".")
	if _, err := manager.decode(parts[1] + "." + parts[2]); err == nil {
		t.Fatal("v3 body/signature relabelled as legacy decoded successfully")
	}
}

func TestV3TamperingRejected(t *testing.T) {
	manager := MustNew("session-v3-tamper-secret-v", Options{Encrypt: true})
	encoded, err := manager.encode(&Store{values: map[string]any{"team": "platform"}})
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	parts := strings.Split(encoded, ".")
	// Flip first char of body.
	tamperedBody := "A" + parts[1][1:]
	if parts[1][0] == 'A' {
		tamperedBody = "B" + parts[1][1:]
	}
	if _, err := manager.decode("v3." + tamperedBody + "." + parts[2]); err == nil {
		t.Fatal("tampered v3 body decoded")
	}
	// Flip first char of signature.
	tamperedSig := "A" + parts[2][1:]
	if parts[2][0] == 'A' {
		tamperedSig = "B" + parts[2][1:]
	}
	if _, err := manager.decode("v3." + parts[1] + "." + tamperedSig); err == nil {
		t.Fatal("tampered v3 signature decoded")
	}
	if _, err := manager.decode(tamperCookieValue(encoded)); err == nil {
		t.Fatal("tampered v3 cookie decoded")
	}
}

func TestV3IndependentWireFormat(t *testing.T) {
	secret := "session-v3-wire-secret-value"
	cookieName := "gosx_session"
	manager := MustNew(secret, Options{Encrypt: true, CookieName: cookieName})
	crafted := craftV3Cookie(t, secret, cookieName, map[string]any{"team": "platform"})
	envelope, _, err := manager.decodeCookie(crafted)
	if err != nil {
		t.Fatalf("independently crafted v3 cookie rejected: %v", err)
	}
	if envelope.Values["team"] != "platform" {
		t.Fatalf("crafted v3 team = %v", envelope.Values["team"])
	}
	// Wrong cookie name in the craft must be rejected by the same manager.
	wrongName := craftV3Cookie(t, secret, "other_cookie", map[string]any{"team": "platform"})
	if _, err := manager.decode(wrongName); err == nil {
		t.Fatal("v3 cookie crafted for another cookie name decoded")
	}
}

func TestBackwardCompatV2(t *testing.T) {
	secret := "session-v2-compat-secret-val"
	manager := MustNew(secret, Options{Encrypt: true})
	crafted := craftV2Cookie(t, secret, map[string]any{"team": "platform"})
	envelope, refresh, err := manager.decodeCookie(crafted)
	if err != nil {
		t.Fatalf("v2 cookie rejected: %v", err)
	}
	if envelope.Values["team"] != "platform" {
		t.Fatalf("v2 team = %v", envelope.Values["team"])
	}
	if !refresh {
		t.Fatal("v2 cookie read by an encrypting manager should refresh (upgrade to v3)")
	}
	// Refresh through the middleware upgrades the wire format to v3.
	req := httptest.NewRequest(http.MethodGet, "/read", nil)
	req.AddCookie(&http.Cookie{Name: "gosx_session", Value: crafted})
	res := httptest.NewRecorder()
	var got string
	manager.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = Current(r).String("team")
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(res, req)
	if got != "platform" {
		t.Fatalf("v2 via middleware got %q", got)
	}
	cookies := res.Result().Cookies()
	if len(cookies) == 0 || !strings.HasPrefix(cookies[0].Value, "v3.") {
		t.Fatalf("v2 cookie should be rewritten as v3, got %v", cookies)
	}
}

func TestBackwardCompatV1Legacy(t *testing.T) {
	secret := "session-v1-compat-secret-val"
	for _, encrypt := range []bool{false, true} {
		manager := MustNew(secret, Options{Encrypt: encrypt})
		crafted := craftV1Cookie(t, secret, map[string]any{"team": "platform"})
		envelope, refresh, err := manager.decodeCookie(crafted)
		if err != nil {
			t.Fatalf("encrypt=%v: v1 cookie rejected: %v", encrypt, err)
		}
		if envelope.Values["team"] != "platform" {
			t.Fatalf("encrypt=%v: v1 team = %v", encrypt, envelope.Values["team"])
		}
		if encrypt && !refresh {
			t.Fatalf("encrypt=true: v1 cookie should refresh into the encrypted format")
		}
		if !encrypt && refresh {
			t.Fatalf("encrypt=false: fresh v1 cookie with current secret should not refresh")
		}
	}
}

func TestPreviousSecretsRotationV3V2V1(t *testing.T) {
	oldSecret := "session-old-rotation-secret"
	newSecret := "session-new-rotation-secret"

	cases := map[string]func(t *testing.T) string{
		"v3": func(t *testing.T) string {
			old := MustNew(oldSecret, Options{Encrypt: true})
			enc, err := old.encode(&Store{values: map[string]any{"team": "platform"}})
			if err != nil {
				t.Fatalf("old encode: %v", err)
			}
			return enc
		},
		"v2": func(t *testing.T) string { return craftV2Cookie(t, oldSecret, map[string]any{"team": "platform"}) },
		"v1": func(t *testing.T) string { return craftV1Cookie(t, oldSecret, map[string]any{"team": "platform"}) },
	}
	for name, makeCookie := range cases {
		t.Run(name, func(t *testing.T) {
			cookie := makeCookie(t)
			rotated := MustNew(newSecret, Options{Encrypt: true, PreviousSecrets: []string{oldSecret}})
			envelope, refresh, err := rotated.decodeCookie(cookie)
			if err != nil {
				t.Fatalf("%s cookie with previous secret rejected: %v", name, err)
			}
			if envelope.Values["team"] != "platform" {
				t.Fatalf("%s team = %v", name, envelope.Values["team"])
			}
			if !refresh {
				t.Fatalf("%s cookie under a previous secret should refresh", name)
			}
			// Re-issued cookie must be v3 under the new secret only.
			res := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/read", nil)
			req.AddCookie(&http.Cookie{Name: "gosx_session", Value: cookie})
			rotated.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusNoContent)
			})).ServeHTTP(res, req)
			cookies := res.Result().Cookies()
			if len(cookies) == 0 || !strings.HasPrefix(cookies[0].Value, "v3.") {
				t.Fatalf("%s rotated cookie should be v3, got %v", name, cookies)
			}
			if _, err := rotated.decode(cookies[0].Value); err != nil {
				t.Fatalf("rotated manager should decode its own v3: %v", err)
			}
			oldOnly := MustNew(oldSecret, Options{Encrypt: true})
			if _, err := oldOnly.decode(cookies[0].Value); err == nil {
				t.Fatalf("old-secret manager decoded rotated %s cookie", name)
			}
			// Without PreviousSecrets the old cookie must be rejected.
			noRotation := MustNew(newSecret, Options{Encrypt: true})
			if _, err := noRotation.decode(cookie); err == nil {
				t.Fatalf("%s cookie decoded without PreviousSecrets", name)
			}
		})
	}
}

func TestV3KeySeparation(t *testing.T) {
	secret := []byte("session-v3-keysep-secret-val")
	encKey := mustHKDF(t, secret, "gosx/session/v3/aes-256-gcm")
	signKey := mustHKDF(t, secret, "gosx/session/v3/hmac-sha256")
	if len(encKey) != 32 || len(signKey) != 32 {
		t.Fatalf("derived key lengths %d/%d, want 32/32", len(encKey), len(signKey))
	}
	if bytes.Equal(encKey, signKey) {
		t.Fatal("HKDF encryption and signing keys must differ")
	}
	rawHash := sha256.Sum256(secret)
	if bytes.Equal(encKey, rawHash[:]) || bytes.Equal(signKey, rawHash[:]) {
		t.Fatal("derived keys must not equal the legacy SHA-256(secret) key")
	}
	// Production v3 helpers must agree with the independent derivation.
	if got := mustDeriveV3EncryptionKey(t, secret); !bytes.Equal(got, encKey) {
		t.Fatal("production encryption key derivation disagrees with hkdf.Key spec")
	}
	if got := mustDeriveV3SigningKey(t, secret); !bytes.Equal(got, signKey) {
		t.Fatal("production signing key derivation disagrees with hkdf.Key spec")
	}
	// A cookie signed with the encryption key (or raw secret) is not a v3
	// cookie; a cookie sealed with the signing key does not open.
	manager := MustNew(string(secret), Options{Encrypt: true})
	if _, err := manager.decode(craftV3WithKeys(t, secret, encKey, signKey)); err != nil {
		t.Fatalf("correctly keyed v3 rejected: %v", err)
	}
	if _, err := manager.decode(craftV3WithKeys(t, secret, signKey, signKey)); err == nil {
		t.Fatal("v3 sealed/signed with swapped signing key decoded")
	}
	if _, err := manager.decode(craftV3WithKeys(t, secret, encKey, encKey)); err == nil {
		t.Fatal("v3 signed with encryption key decoded")
	}
	// Deterministic: same secret + info yields same keys across calls.
	if again := mustHKDF(t, secret, "gosx/session/v3/aes-256-gcm"); !bytes.Equal(again, encKey) {
		t.Fatal("HKDF derivation is not deterministic")
	}
	// Different secrets yield different keys.
	other := mustHKDF(t, []byte("session-v3-keysep-other-sec"), "gosx/session/v3/aes-256-gcm")
	if bytes.Equal(other, encKey) {
		t.Fatal("different secrets derived the same key")
	}
}

func mustHKDF(t *testing.T, secret []byte, info string) []byte {
	t.Helper()
	key, err := hkdf.Key(sha256.New, secret, nil, info, 32)
	if err != nil {
		t.Fatalf("hkdf %q: %v", info, err)
	}
	return key
}

func mustDeriveV3EncryptionKey(t *testing.T, secret []byte) []byte {
	t.Helper()
	key, err := deriveSessionV3EncryptionKey(secret)
	if err != nil {
		t.Fatalf("deriveSessionV3EncryptionKey: %v", err)
	}
	return key
}

func mustDeriveV3SigningKey(t *testing.T, secret []byte) []byte {
	t.Helper()
	key, err := deriveSessionV3SigningKey(secret)
	if err != nil {
		t.Fatalf("deriveSessionV3SigningKey: %v", err)
	}
	return key
}

// craftV3WithKeys seals/signs with caller-supplied keys so the key-separation
// test can prove swapped keys are rejected.
func craftV3WithKeys(t *testing.T, secret, encKey, signKey []byte) string {
	t.Helper()
	payload := v3TestEnvelope(t, map[string]any{"team": "platform"})
	block, err := aes.NewCipher(encKey)
	if err != nil {
		t.Fatalf("aes: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("gcm: %v", err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		t.Fatalf("nonce: %v", err)
	}
	sealed := gcm.Seal(nil, nonce, payload, []byte("gosx_session:v3"))
	body := base64.RawURLEncoding.EncodeToString(append(append([]byte{}, nonce...), sealed...))
	mac := hmac.New(sha256.New, signKey)
	mac.Write([]byte("v3." + body))
	return "v3." + body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func TestV3NonEncryptedManagerStillEmitsLegacy(t *testing.T) {
	// Documents the Encrypt gate: a manager without Encrypt keeps the
	// legacy signed-only wire format, and still reads v3/v2/v1.
	manager := MustNew("session-v3-legacy-secret-val", Options{})
	encoded, err := manager.encode(&Store{values: map[string]any{"team": "platform"}})
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if strings.HasPrefix(encoded, "v3.") || strings.HasPrefix(encoded, "v2.") {
		t.Fatalf("non-encrypting manager should emit legacy cookie, got %q", encoded)
	}
	if _, err := manager.decode(encoded); err != nil {
		t.Fatalf("legacy roundtrip: %v", err)
	}
}

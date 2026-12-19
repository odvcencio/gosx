package auth

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestDecodeOAuthProfileJSONSizeLimit(t *testing.T) {
	for _, size := range []int{32, oauthProfileMaxBytes, oauthProfileMaxBytes + 1} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			body := `{"id":123}` + strings.Repeat(" ", size-len(`{"id":123}`))
			var payload map[string]any
			err := decodeOAuthProfileJSON(strings.NewReader(body), &payload)
			if size > oauthProfileMaxBytes {
				if err == nil {
					t.Fatal("expected oversized response error")
				}
				return
			}
			if err != nil {
				t.Fatalf("decode response: %v", err)
			}
			if _, ok := payload["id"].(json.Number); !ok {
				t.Fatalf("expected UseNumber value, got %T", payload["id"])
			}
		})
	}
}

type oauthLimitRoundTripper func(*http.Request) (*http.Response, error)

func (fn oauthLimitRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) { return fn(req) }

func TestResolveOAuthUserProfileSizeLimit(t *testing.T) {
	for _, size := range []int{32, oauthProfileMaxBytes, oauthProfileMaxBytes + 1} {
		body := `{"id":123,"name":"User"}` + strings.Repeat(" ", size-len(`{"id":123,"name":"User"}`))
		client := &http.Client{Transport: oauthLimitRoundTripper(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
		})}
		_, err := resolveOAuthUser(context.Background(), client, OAuthProvider{Name: "test", UserInfoURL: "https://example.test"}, OAuthToken{AccessToken: "token"})
		if size > oauthProfileMaxBytes && err == nil {
			t.Fatalf("size %d: expected oversized response error", size)
		}
		if size <= oauthProfileMaxBytes && err != nil {
			t.Fatalf("size %d: unexpected error: %v", size, err)
		}
	}
}

func TestFetchGitHubEmailListSizeLimit(t *testing.T) {
	const payload = `[{"email":"verified@example.test","verified":true,"primary":true}]`
	for _, size := range []int{len(payload), oauthProfileMaxBytes, oauthProfileMaxBytes + 1} {
		body := payload + strings.Repeat(" ", size-len(payload))
		client := &http.Client{Transport: oauthLimitRoundTripper(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
		})}
		email := fetchGitHubPrimaryEmail(context.Background(), client, "token")
		if size <= oauthProfileMaxBytes && email != "verified@example.test" {
			t.Fatalf("size %d: valid email missing, got %q", size, email)
		}
		if size == oauthProfileMaxBytes+1 && email != "" {
			t.Fatalf("size %d: oversized response returned email %q", size, email)
		}
	}
}

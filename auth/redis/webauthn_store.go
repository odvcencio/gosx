package redis

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/auth"
)

// WebAuthnStore is a Redis-backed implementation of auth.WebAuthnStore.
// The store interface has no request context. Writes continue after request
// cancellation, subject to the client's timeouts and retry limits. A timeout
// after sending a write does not establish whether Redis committed it.
type WebAuthnStore struct {
	client goredis.UniversalClient
	opts   Options
}

var _ auth.WebAuthnStore = (*WebAuthnStore)(nil)

// Insert the credential and its user index together. The existence check must
// be atomic across clients so concurrent registrations cannot replace a key.
var insertCredential = goredis.NewScript(`
if redis.call('EXISTS', KEYS[1]) ~= 0 then
    return 0
end
redis.call('SET', KEYS[1], ARGV[1])
if #KEYS == 2 then
    redis.call('SADD', KEYS[2], ARGV[2])
end
return 1
`)

// NewWebAuthnStore creates a Redis-backed durable WebAuthn credential store.
func NewWebAuthnStore(client goredis.UniversalClient, opts Options) *WebAuthnStore {
	return &WebAuthnStore{
		client: client,
		opts:   opts.normalized(),
	}
}

// NewWebAuthnAdapter is a compatibility alias for NewWebAuthnStore.
func NewWebAuthnAdapter(client goredis.UniversalClient) *WebAuthnStore {
	return NewWebAuthnStore(client, Options{})
}

// SaveCredential inserts a credential and atomically rejects an existing ID.
func (s *WebAuthnStore) SaveCredential(credential auth.WebAuthnCredential) error {
	if s == nil || s.client == nil {
		return fmt.Errorf("webauthn store is nil")
	}
	credential.ID = normalizeCredentialID(credential.ID)
	if credential.ID == "" {
		return auth.ErrWebAuthnCredentialNotFound
	}
	encoded, err := json.Marshal(credential)
	if err != nil {
		return err
	}
	keys := []string{s.opts.webAuthnCredentialKey(credential.ID)}
	if strings.TrimSpace(credential.User.ID) != "" {
		keys = append(keys, s.opts.webAuthnUserKey(credential.User.ID))
	}
	inserted, err := insertCredential.Run(context.Background(), s.client, keys, encoded, credential.ID).Int()
	if err != nil {
		return err
	}
	if inserted == 0 {
		return auth.ErrWebAuthnCredentialExists
	}
	return nil
}

// Credential loads a credential by ID.
func (s *WebAuthnStore) Credential(id string) (auth.WebAuthnCredential, error) {
	if s == nil || s.client == nil {
		return auth.WebAuthnCredential{}, auth.ErrWebAuthnCredentialNotFound
	}
	id = normalizeCredentialID(id)
	if id == "" {
		return auth.WebAuthnCredential{}, auth.ErrWebAuthnCredentialNotFound
	}
	payload, err := s.client.Get(context.Background(), s.opts.webAuthnCredentialKey(id)).Bytes()
	if errors.Is(err, goredis.Nil) {
		return auth.WebAuthnCredential{}, auth.ErrWebAuthnCredentialNotFound
	}
	if err != nil {
		return auth.WebAuthnCredential{}, err
	}
	return decodeCredential(payload)
}

// Credentials loads all credentials for the provided user ID.
func (s *WebAuthnStore) Credentials(userID string) ([]auth.WebAuthnCredential, error) {
	if s == nil || s.client == nil {
		return nil, nil
	}
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return nil, nil
	}
	ids, err := s.client.SMembers(context.Background(), s.opts.webAuthnUserKey(userID)).Result()
	if err != nil {
		return nil, err
	}
	sort.Strings(ids)
	if len(ids) == 0 {
		return nil, nil
	}
	keys := make([]string, 0, len(ids))
	for _, id := range ids {
		keys = append(keys, s.opts.webAuthnCredentialKey(id))
	}
	values, err := s.client.MGet(context.Background(), keys...).Result()
	if err != nil {
		return nil, err
	}
	credentials := make([]auth.WebAuthnCredential, 0, len(values))
	for _, value := range values {
		payload, ok := value.(string)
		if !ok || payload == "" {
			continue
		}
		credential, err := decodeCredential([]byte(payload))
		if err != nil {
			return nil, err
		}
		credentials = append(credentials, credential)
	}
	return credentials, nil
}

// UpdateCounter updates the signature counter for a credential.
func (s *WebAuthnStore) UpdateCounter(id string, signCount uint32, usedAt time.Time) error {
	if s == nil || s.client == nil {
		return auth.ErrWebAuthnCredentialNotFound
	}
	id = normalizeCredentialID(id)
	if id == "" {
		return auth.ErrWebAuthnCredentialNotFound
	}
	key := s.opts.webAuthnCredentialKey(id)
	ctx := context.Background()

	for attempt := 0; attempt < 4; attempt++ {
		err := s.client.Watch(ctx, func(tx *goredis.Tx) error {
			payload, err := tx.Get(ctx, key).Bytes()
			if errors.Is(err, goredis.Nil) {
				return auth.ErrWebAuthnCredentialNotFound
			}
			if err != nil {
				return err
			}
			credential, err := decodeCredential(payload)
			if err != nil {
				return err
			}
			if credential.SignCount > 0 && signCount <= credential.SignCount {
				return auth.ErrWebAuthnCounterInvalid
			}
			credential.SignCount = signCount
			if !usedAt.IsZero() {
				credential.LastUsedAt = usedAt.UTC()
			} else {
				credential.LastUsedAt = time.Time{}
			}
			encoded, err := json.Marshal(credential)
			if err != nil {
				return err
			}
			_, err = tx.TxPipelined(ctx, func(pipe goredis.Pipeliner) error {
				pipe.Set(ctx, key, encoded, 0)
				return nil
			})
			return err
		}, key)
		if err == nil {
			return nil
		}
		if errors.Is(err, goredis.TxFailedErr) {
			continue
		}
		return err
	}
	return goredis.TxFailedErr
}

func decodeCredential(payload []byte) (auth.WebAuthnCredential, error) {
	var credential auth.WebAuthnCredential
	if err := json.Unmarshal(payload, &credential); err != nil {
		return auth.WebAuthnCredential{}, err
	}
	credential.ID = normalizeCredentialID(credential.ID)
	if credential.ID == "" {
		return auth.WebAuthnCredential{}, auth.ErrWebAuthnCredentialNotFound
	}
	return credential, nil
}

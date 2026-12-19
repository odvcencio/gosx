package redis

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/server"
)

var releaseLockScript = goredis.NewScript(`
if redis.call("GET", KEYS[1]) == ARGV[1] then
	return redis.call("DEL", KEYS[1])
end
return 0
`)

// A renderer may outlive its lock. Check its token in the same operation
// that publishes all three values, even if a successor has already released.
var publishRefreshScript = goredis.NewScript(`
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
local function write(key, value, ttl)
  if ttl == "0" then
    redis.call("SET", key, value)
  else
    redis.call("SET", key, value, "PX", ttl)
  end
end
write(KEYS[2], ARGV[2], ARGV[5])
write(KEYS[3], ARGV[3], ARGV[5])
write(KEYS[4], ARGV[4], ARGV[6])
return 1
`)

var errRefreshLeaseLost = errors.New("redis: ISR refresh lease no longer held")

// ISRStore is a Redis-backed implementation of server.ISRStore.
type ISRStore struct {
	client goredis.UniversalClient
	opts   Options
}

var _ server.ISRStore = (*ISRStore)(nil)

// NewISRStore creates a Redis-backed ISR store.
func NewISRStore(client goredis.UniversalClient, opts Options) *ISRStore {
	return &ISRStore{
		client: client,
		opts:   opts.normalized(),
	}
}

// NewISRAdapter is a compatibility alias for NewISRStore.
func NewISRAdapter(client goredis.UniversalClient) *ISRStore {
	return NewISRStore(client, Options{})
}

// Cluster scripts and MGET require a shared slot. Keep standalone keys
// unchanged and distribute pages across slots when using a cluster.
func (s *ISRStore) pageOptions(page string) Options {
	opts := s.opts
	if _, clustered := s.client.(*goredis.ClusterClient); clustered {
		// Respect a caller-supplied Redis hash tag. These deployments already
		// share a slot, and changing the prefix would strand existing cache keys.
		if _, tail, ok := strings.Cut(opts.Prefix, "{"); ok && strings.IndexByte(tail, '}') > 0 {
			return opts
		}
		opts.Prefix = "{" + digestKey(opts.Prefix, cleanCachePath(page)) + "}:" + opts.Prefix
	}
	return opts
}

// StatArtifact returns the modification time for a stored ISR artifact.
func (s *ISRStore) StatArtifact(staticDir, pagePath, file string) (server.ISRArtifactInfo, error) {
	if s == nil || s.client == nil {
		return server.ISRArtifactInfo{}, errors.New("redis client is nil")
	}
	value, err := s.client.Get(context.Background(), s.pageOptions(pagePath).isrArtifactMetaKey(staticDir, pagePath, file)).Result()
	if errors.Is(err, goredis.Nil) {
		return server.ISRArtifactInfo{}, server.ErrISRArtifactNotFound
	}
	if err != nil {
		return server.ISRArtifactInfo{}, err
	}
	modTime, err := parseUnixNano(value)
	if err != nil {
		return server.ISRArtifactInfo{}, err
	}
	return server.ISRArtifactInfo{ModTime: modTime}, nil
}

// ReadArtifact returns the stored artifact body and modification time.
func (s *ISRStore) ReadArtifact(staticDir, pagePath, file string) (server.ISRArtifact, error) {
	if s == nil || s.client == nil {
		return server.ISRArtifact{}, errors.New("redis client is nil")
	}
	opts := s.pageOptions(pagePath)
	bodyKey := opts.isrArtifactBodyKey(staticDir, pagePath, file)
	metaKey := opts.isrArtifactMetaKey(staticDir, pagePath, file)
	values, err := s.client.MGet(context.Background(), bodyKey, metaKey).Result()
	if err != nil {
		return server.ISRArtifact{}, err
	}
	if len(values) != 2 || values[0] == nil || values[1] == nil {
		return server.ISRArtifact{}, server.ErrISRArtifactNotFound
	}
	body, ok := values[0].(string)
	if !ok {
		return server.ISRArtifact{}, server.ErrISRArtifactNotFound
	}
	modValue, ok := values[1].(string)
	if !ok {
		return server.ISRArtifact{}, server.ErrISRArtifactNotFound
	}
	modTime, err := parseUnixNano(modValue)
	if err != nil {
		return server.ISRArtifact{}, err
	}
	return server.ISRArtifact{
		Body:    []byte(body),
		ModTime: modTime,
	}, nil
}

// WriteArtifact stores an ISR artifact body in Redis.
func (s *ISRStore) WriteArtifact(staticDir, pagePath, file string, body []byte) (server.ISRArtifactInfo, error) {
	if s == nil || s.client == nil {
		return server.ISRArtifactInfo{}, errors.New("redis client is nil")
	}
	modTime := time.Now().UTC()
	opts := s.pageOptions(pagePath)
	bodyKey := opts.isrArtifactBodyKey(staticDir, pagePath, file)
	metaKey := opts.isrArtifactMetaKey(staticDir, pagePath, file)
	pipe := s.client.TxPipeline()
	pipe.Set(context.Background(), bodyKey, body, s.opts.ArtifactTTL)
	pipe.Set(context.Background(), metaKey, strconv.FormatInt(modTime.UnixNano(), 10), s.opts.ArtifactTTL)
	if _, err := pipe.Exec(context.Background()); err != nil {
		return server.ISRArtifactInfo{}, err
	}
	return server.ISRArtifactInfo{ModTime: modTime}, nil
}

// LoadState returns freshness state for a page, initializing it when absent.
func (s *ISRStore) LoadState(bundleRoot, pagePath string, fallbackGeneratedAt time.Time) (server.ISRPageState, error) {
	if s == nil || s.client == nil {
		return server.ISRPageState{}, errors.New("redis client is nil")
	}
	key := s.pageOptions(pagePath).isrStateKey(bundleRoot, pagePath)
	payload, err := s.client.Get(context.Background(), key).Bytes()
	if err == nil {
		return decodeState(payload)
	}
	if !errors.Is(err, goredis.Nil) {
		return server.ISRPageState{}, err
	}
	if fallbackGeneratedAt.IsZero() {
		fallbackGeneratedAt = time.Now().UTC()
	}
	state := server.ISRPageState{
		GeneratedAt: fallbackGeneratedAt.UTC(),
		TagVersions: map[string]uint64{},
	}
	encoded, err := json.Marshal(state)
	if err != nil {
		return server.ISRPageState{}, err
	}
	created, err := s.client.SetNX(context.Background(), key, encoded, s.opts.StateTTL).Result()
	if err != nil {
		return server.ISRPageState{}, err
	}
	if created {
		return state, nil
	}
	payload, err = s.client.Get(context.Background(), key).Bytes()
	if err != nil {
		return server.ISRPageState{}, err
	}
	return decodeState(payload)
}

// SaveState persists freshness state for a page.
func (s *ISRStore) SaveState(bundleRoot, pagePath string, state server.ISRPageState) error {
	if s == nil || s.client == nil {
		return errors.New("redis client is nil")
	}
	encoded, err := json.Marshal(cloneState(state))
	if err != nil {
		return err
	}
	return s.client.Set(context.Background(), s.pageOptions(pagePath).isrStateKey(bundleRoot, pagePath), encoded, s.opts.StateTTL).Err()
}

// AcquireRefresh acquires a distributed refresh lease for the page.
func (s *ISRStore) AcquireRefresh(bundleRoot, pagePath string) (server.ISRRefreshLease, bool, error) {
	if s == nil || s.client == nil {
		return nil, false, errors.New("redis client is nil")
	}
	token, err := randomToken()
	if err != nil {
		return nil, false, err
	}
	opts := s.pageOptions(pagePath)
	key := opts.isrLockKey(bundleRoot, pagePath)
	acquired, err := s.client.SetNX(context.Background(), key, token, s.opts.LockTTL).Result()
	if err != nil || !acquired {
		return nil, acquired, err
	}
	return &refreshLease{
		client:   s.client,
		key:      key,
		token:    token,
		opts:     opts,
		page:     pagePath,
		stateKey: opts.isrStateKey(bundleRoot, pagePath),
	}, true, nil
}

type refreshLease struct {
	client         goredis.UniversalClient
	key            string
	token          string
	opts           Options
	page, stateKey string
}

func refreshTTL(d time.Duration) int64 {
	if d == 0 {
		return 0
	}
	return max(1, d.Milliseconds())
}

func (l *refreshLease) PublishISR(staticDir, file string, body []byte, state server.ISRPageState) (server.ISRArtifactInfo, error) {
	state.GeneratedAt = time.Now().UTC()
	encoded, err := json.Marshal(cloneState(state))
	if err != nil {
		return server.ISRArtifactInfo{}, err
	}
	keys := []string{l.key, l.opts.isrArtifactBodyKey(staticDir, l.page, file),
		l.opts.isrArtifactMetaKey(staticDir, l.page, file), l.stateKey}
	ok, err := publishRefreshScript.Run(context.Background(), l.client, keys,
		l.token, body, state.GeneratedAt.UnixNano(), encoded, refreshTTL(l.opts.ArtifactTTL), refreshTTL(l.opts.StateTTL)).Int()
	if err != nil {
		return server.ISRArtifactInfo{}, err
	}
	if ok != 1 {
		return server.ISRArtifactInfo{}, errRefreshLeaseLost
	}
	return server.ISRArtifactInfo{ModTime: state.GeneratedAt}, nil
}

func (l *refreshLease) Release() error {
	if l == nil || l.client == nil || strings.TrimSpace(l.key) == "" || l.token == "" {
		return nil
	}
	return releaseLockScript.Run(context.Background(), l.client, []string{l.key}, l.token).Err()
}

func decodeState(payload []byte) (server.ISRPageState, error) {
	var state server.ISRPageState
	if err := json.Unmarshal(payload, &state); err != nil {
		return server.ISRPageState{}, err
	}
	return cloneState(state), nil
}

func cloneState(state server.ISRPageState) server.ISRPageState {
	cloned := server.ISRPageState{
		GeneratedAt: state.GeneratedAt.UTC(),
		PathVersion: state.PathVersion,
		TagVersions: make(map[string]uint64, len(state.TagVersions)),
	}
	for tag, version := range state.TagVersions {
		cloned.TagVersions[tag] = version
	}
	return cloned
}

func parseUnixNano(value string) (time.Time, error) {
	nanos, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
	if err != nil {
		return time.Time{}, err
	}
	return time.Unix(0, nanos).UTC(), nil
}

func randomToken() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

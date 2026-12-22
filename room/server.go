// Package room is a server for online multiplayer GoSX games. It runs
// server-authoritative rooms over hub WebSockets: each room steps a
// sim.Simulation (such as *game.Runtime) at a fixed tick, takes per-tick
// inputs from its players, and sends snapshots back as binary keyframes and
// deltas. Package game/netsync is the client.
//
// Every room is playable alone. A room starts its countdown as soon as one
// person is connected, fills every empty seat with a bot (mode.Bot), and lets
// later arrivals take over a bot's seat. A dropped player keeps their seat for
// a grace period and resumes it with a reconnect token; a bot covers the seat
// meanwhile.
//
// A Server is an http.Handler. Mount it under a prefix:
//
//	srv, _ := room.NewServer(room.Config{Modes: []mode.Mode{duel}, AllowedOrigins: []string{"https://play.example.com"}})
//	mux.Handle("/play/", http.StripPrefix("/play", srv))
//
// Clients connect to wss://host/play/ws with query parameters (see
// ParseJoin), and lobby pages may list public rooms from GET /play/rooms.
// See docs/rooms.md.
package room

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/gorilla/websocket"
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/ratelimit"
	"m31labs.dev/gosx/room/group"
	"m31labs.dev/gosx/room/mode"
	"m31labs.dev/gosx/room/store"
	"m31labs.dev/gosx/room/wire"
)

// Config configures a Server. Zero values select the documented defaults.
type Config struct {
	// Modes lists the playable modes. The first is the default. Required.
	Modes []mode.Mode
	// AllowedOrigins lists the browser origins, besides the server's own, that
	// may connect: "https://play.example.com", "https://*.portal.example",
	// or "null" for sandboxed iframes. See hub.OriginAllowlist.
	AllowedOrigins []string
	// RequireOrigin refuses connections without an Origin header, which only
	// non-browser clients omit.
	RequireOrigin bool
	// MaxRooms caps live rooms. Default 256.
	MaxRooms int
	// MaxSpectators caps spectators per room. Default 8.
	MaxSpectators int
	// ReconnectGrace is how long a dropped player's seat waits for them.
	// Default 30 s.
	ReconnectGrace time.Duration
	// ConnectGrace is how long a newly reserved seat waits for its WebSocket
	// to open. Default 10 s.
	ConnectGrace time.Duration
	// IdleTimeout closes a room that has had no connected person for this
	// long. Default 60 s.
	IdleTimeout time.Duration
	// ResultsHold is how long the results phase lasts before the room closes.
	// Default 10 s.
	ResultsHold time.Duration
	// InputDelay is the input buffer, in ticks, that clients aim to keep at
	// the server: each client runs this many ticks ahead of the server's
	// timeline beyond its one-way latency, so jitter does not starve the
	// server of input. Default 2.
	InputDelay int
	// SnapshotEvery sends a snapshot every N ticks, at most 1000. Default 1.
	SnapshotEvery int
	// KeyframeEvery sends a keyframe every N snapshots and deltas between.
	// Default: one keyframe per second of each mode's snapshots.
	KeyframeEvery int
	// MaxCatchUp bounds the ticks one room runs per wake after a stall.
	// Default 8.
	MaxCatchUp int
	// MaxMessagesPerSecond bounds each client's inbound frames. Default: twice
	// the mode's tick rate plus 20, which leaves room for pings and bursts.
	MaxMessagesPerSecond int
	// ConnectsPerMinute bounds WebSocket connections per client address.
	// Default 30.
	ConnectsPerMinute int
	// CreatesPerMinute bounds new rooms per client address. Default 10.
	CreatesPerMinute int
	// TrustForwardedFor keys rate limits by the last X-Forwarded-For address:
	// the one your proxy appended for the peer it saw. Earlier entries come
	// from the client and can be forged. Enable it only behind one proxy that
	// sets the header (Traefik, nginx).
	TrustForwardedFor bool
	// Manual stops rooms from running their own goroutines. The caller drives
	// time with Server.Advance or Room.AdvanceTo. For tests and custom loops.
	Manual bool
	// Now reads the server's monotonic clock. Nil uses the process clock.
	Now func() time.Duration
	// NewSeed picks each new room's simulation seed. Nil draws from
	// crypto/rand. Tests set it to reproduce a match.
	NewSeed func() uint64
	// Store makes persistent groups available through Server.Groups. The
	// caller opens the store, owns it, and closes it after Server.Close. Nil
	// disables persistent groups; live rooms never touch the store.
	Store *store.Store
	// Logf receives diagnostics, including a recovered panic with its stack.
	// Nil uses log.Printf; use a no-op to silence.
	Logf func(format string, args ...any)
	// OnPanic, when set, is called after a room whose game code panicked was
	// closed (see Room.AdvanceTo), for metrics and alerts. It runs on the
	// goroutine that advanced the room (the room's own, or the caller of
	// Server.Advance with Manual set), with no room lock held.
	OnPanic func(Panic)
	// AOI configures optional grid-cell spatial relevancy and bandwidth
	// budgeting per client during room snapshot replication.
	AOI AOIConfig
	// Rewind configures the per-room server-side hitbox rewind ring buffer.
	Rewind RewindConfig
	// OwnershipStore coordinates room leases across server processes. Nil uses
	// an in-memory store local to this Server.
	OwnershipStore OwnershipStore
	// OwnerID identifies this server to a shared OwnershipStore. Empty generates
	// a unique process identifier.
	OwnerID string
	// OwnershipLeaseTTL bounds how long a room can go without renewing ownership.
	// Defaults to 30 seconds.
	OwnershipLeaseTTL time.Duration
	// NodeURL is the base URL other nodes use to reach this server's handler,
	// such as "http://10.0.0.7:8080/play". With a shared RoomDirectory, it
	// lets their quick match choose rooms here and lets them proxy joins here.
	// Use a private address. Joins are sent to NodeURL + "/ws". It needs
	// NodeSecret.
	NodeURL string
	// NodeSecret, the same on every node, signs room listings and proxied
	// joins. A node without it neither advertises nor proxies to others.
	NodeSecret string
}

// Panic describes a panic recovered from a room's game code: the
// simulation, a bot, or a Mode callback. The server closed the room with
// wire.CloseInternalError and forgot it before reporting.
type Panic struct {
	Room  string // room code
	Mode  string // mode name
	Tick  uint64 // the match tick being run when it panicked
	Value any    // the value passed to panic
	Stack []byte // the panicking goroutine's stack
}

func (c Config) normalized() (Config, error) {
	if len(c.Modes) == 0 {
		return c, errors.New("room: Config.Modes is empty")
	}
	modes := make([]mode.Mode, len(c.Modes))
	seen := map[string]bool{}
	for i, m := range c.Modes {
		n, err := m.Normalize()
		if err != nil {
			return c, err
		}
		if seen[n.Name] {
			return c, fmt.Errorf("room: duplicate mode %q", n.Name)
		}
		seen[n.Name] = true
		modes[i] = n
	}
	c.Modes = modes
	def := func(v *int, d int) {
		if *v <= 0 {
			*v = d
		}
	}
	defDur := func(v *time.Duration, d time.Duration) {
		if *v <= 0 {
			*v = d
		}
	}
	def(&c.MaxRooms, 256)
	if c.MaxSpectators < 0 {
		c.MaxSpectators = 0
	} else if c.MaxSpectators == 0 {
		c.MaxSpectators = 8
	}
	defDur(&c.ReconnectGrace, 30*time.Second)
	defDur(&c.ConnectGrace, 10*time.Second)
	defDur(&c.IdleTimeout, 60*time.Second)
	defDur(&c.ResultsHold, 10*time.Second)
	if c.InputDelay < 0 {
		c.InputDelay = 0
	} else if c.InputDelay == 0 {
		c.InputDelay = 2
	}
	c.InputDelay = min(c.InputDelay, 32)
	def(&c.SnapshotEvery, 1)
	c.SnapshotEvery = min(c.SnapshotEvery, 1000)
	c.KeyframeEvery = max(c.KeyframeEvery, 0)
	def(&c.MaxCatchUp, 8)
	c.MaxMessagesPerSecond = max(c.MaxMessagesPerSecond, 0)
	def(&c.ConnectsPerMinute, 30)
	def(&c.CreatesPerMinute, 10)
	if c.Now == nil {
		start := time.Now()
		c.Now = func() time.Duration { return time.Since(start) }
	}
	if c.Logf == nil {
		c.Logf = log.Printf
	}
	if c.NewSeed == nil {
		c.NewSeed = randomUint64
	}
	if c.OwnershipStore == nil {
		c.OwnershipStore = NewInMemoryOwnershipStore()
	}
	if c.OwnerID == "" {
		c.OwnerID = newToken()
	}
	defDur(&c.OwnershipLeaseTTL, 30*time.Second)
	return c, checkNodeConfig(c)
}

// Error is a refused join. Code is the WebSocket close code a browser client
// sees (CloseEvent.code).
type Error struct {
	Code   int
	Reason string
}

func (e *Error) Error() string { return "room: " + e.Reason }

// Join refusals.
var (
	ErrNotFound    = &Error{wire.CloseNotFound, "room not found"}
	ErrRoomFull    = &Error{wire.CloseRoomFull, "room full"}
	ErrRoomOver    = &Error{wire.CloseRoomOver, "match over"}
	ErrServerFull  = &Error{wire.CloseServerFull, "server full"}
	ErrUnknownMode = &Error{wire.CloseBadRequest, "unknown mode"}
	ErrRateLimited = &Error{wire.CloseRateLimited, "too many connections"}
	ErrShutdown    = &Error{wire.CloseShutdown, "server shutting down"}
	// ErrUnavailable: the store could not be read or written. The client
	// retries.
	ErrUnavailable = &Error{wire.CloseUnavailable, "try again later"}
)

// Server is a registry of rooms and the HTTP handler clients connect through.
type Server struct {
	cfg       Config
	modes     map[string]mode.Mode
	origins   *hub.OriginAllowlist
	limiter   *ratelimit.Keyed
	ownership OwnershipStore
	ownerID   string
	directory RoomDirectory // nil when the store cannot locate rooms
	stop      chan struct{} // ends announceLoop
	cache     listingCache
	drawCode  func() string // draws a room code; tests replace it
	reject    websocket.Upgrader
	wg        sync.WaitGroup
	localIDs  atomic.Uint64

	groups *group.Registry

	mu    sync.Mutex
	rooms map[string]*Room
	// reserved holds codes whose leases are being acquired; matching holds,
	// per mode, the public room being created for quick match.
	reserved map[string]struct{}
	matching map[string]chan struct{}
	tokens   map[string]*Room
	closed   bool
}

// NewServer validates cfg and returns a server with no rooms.
func NewServer(cfg Config) (*Server, error) {
	// The default store is private to this server: nothing to route by.
	shared := cfg.OwnershipStore != nil
	cfg, err := cfg.normalized()
	if err != nil {
		return nil, err
	}
	origins, err := hub.NewOriginAllowlist(cfg.AllowedOrigins...)
	if err != nil {
		return nil, err
	}
	s := &Server{
		cfg: cfg, modes: make(map[string]mode.Mode, len(cfg.Modes)), origins: origins,
		limiter:   ratelimit.NewKeyed(1<<14, nil),
		ownership: cfg.OwnershipStore,
		ownerID:   cfg.OwnerID,
		rooms:     make(map[string]*Room),
		tokens:    make(map[string]*Room),
		reserved:  make(map[string]struct{}),
		matching:  make(map[string]chan struct{}),
		drawCode:  randomCode,
	}
	for _, m := range cfg.Modes {
		s.modes[m.Name] = m
	}
	if cfg.Store != nil {
		s.groups = group.New(cfg.Store, group.Options{})
	}
	s.reject.CheckOrigin = s.checkOrigin
	if shared {
		s.directory, _ = cfg.OwnershipStore.(RoomDirectory)
	}
	s.stop = make(chan struct{})
	if s.advertises() && !cfg.Manual {
		s.wg.Add(1)
		go s.announceLoop()
	}
	return s, nil
}

// Groups returns the persistent group registry, or nil when Config.Store is
// not set. Groups, their members, and their state survive a restart; live
// rooms do not (see docs/rooms.md, "Persistent groups and identities").
func (s *Server) Groups() *group.Registry { return s.groups }

func (s *Server) now() time.Duration { return s.cfg.Now() }

// checkOrigin is the Origin policy for every upgrade: the server's own origin,
// an allowlisted origin, or (unless RequireOrigin) none.
func (s *Server) checkOrigin(r *http.Request) bool {
	if s.trusted(r) {
		return true // the proxying node already applied this policy
	}
	if r.Header.Get("Origin") == "" {
		return !s.cfg.RequireOrigin
	}
	return s.origins.Check(r)
}

// JoinRequest says what a client wants: resume a seat, join a room by code,
// create a private room, or quick-match into a public room of a mode.
type JoinRequest struct {
	Mode     string // mode name; empty selects the first mode
	Code     string // join this room
	Private  bool   // create a private room instead of quick-matching
	Resume   string // reconnect token from a previous Welcome
	Name     string // display name, at most 24 characters
	Spectate bool   // watch instead of play
}

// ParseJoin reads a JoinRequest from WebSocket URL query parameters: mode,
// code, private, resume, name and spectate. netsync builds the same query.
func ParseJoin(q url.Values) JoinRequest {
	truthy := func(v string) bool { return v == "1" || v == "true" || v == "yes" }
	return JoinRequest{
		Mode: q.Get("mode"), Code: q.Get("code"), Private: truthy(q.Get("private")),
		Resume: q.Get("resume"), Name: q.Get("name"), Spectate: truthy(q.Get("spectate")),
	}
}

// Query encodes req as the query ParseJoin reads.
func (req JoinRequest) Query() url.Values {
	q := url.Values{}
	set := func(k, v string) {
		if v != "" {
			q.Set(k, v)
		}
	}
	set("mode", req.Mode)
	set("code", req.Code)
	set("resume", req.Resume)
	set("name", req.Name)
	if req.Private {
		q.Set("private", "1")
	}
	if req.Spectate {
		q.Set("spectate", "1")
	}
	return q
}

// join admits req and reserves its seat. key identifies the client for rate
// limits (an address); empty skips them. HandleSocket and ConnectLocal call it.
// forwarded marks a join another node proxied here, which is never sent on.
func (s *Server) join(req JoinRequest, key string, forwarded bool) (*Room, ticket, error) {
	req.Name = sanitizeName(req.Name)
	now := s.now()
	if !forwarded {
		loc, ok, err := s.elsewhere(req)
		if err != nil {
			s.cfg.Logf("room: look up %s: %v", loc.Code, err)
			return nil, ticket{}, ErrUnavailable
		}
		if ok {
			return nil, ticket{}, &RemoteRoomError{Location: loc, resume: req.Code == ""}
		}
	}
	// Read other nodes' rooms before locking: it can reach the network.
	var remote []Listing
	if !forwarded && key != "" && req.Code == "" && !req.Private && !req.Spectate {
		remote = s.remoteListings()
	}
	m, known := s.mode(req.Mode)
	quick := req.Code == "" && !req.Private && !req.Spectate
	s.mu.Lock()
	for {
		if s.closed {
			s.mu.Unlock()
			return nil, ticket{}, ErrShutdown
		}
		if req.Resume != "" {
			if r, t, ok := s.resumeLocked(req.Resume, now); ok {
				s.mu.Unlock()
				return r, t, nil
			}
		}
		if req.Code != "" {
			defer s.mu.Unlock()
			r := s.rooms[NormalizeCode(req.Code)]
			if r == nil {
				return nil, ticket{}, ErrNotFound
			}
			return s.claimLocked(r, req, now)
		}
		if !known {
			s.mu.Unlock()
			return nil, ticket{}, ErrUnknownMode
		}
		if !quick {
			break
		}
		r, score := s.quickMatchLocked(m.Name, now)
		var other *Listing
		for i := range remote {
			if l := &remote[i]; l.Info.Public && l.Info.Mode == m.Name && l.Score > score {
				other, score = l, l.Score
			}
		}
		if other != nil {
			s.mu.Unlock()
			loc := Location{Code: other.Info.Code, OwnerID: other.OwnerID, NodeURL: other.NodeURL}
			return nil, ticket{}, &RemoteRoomError{Location: loc, quick: true}
		}
		if r != nil {
			if room, t, err := s.claimLocked(r, req, now); err == nil {
				s.mu.Unlock()
				return room, t, nil
			}
		}
		// Quick matches that arrive while a public room is being created wait
		// for it, so they share it instead of each making one.
		pending := s.matching[m.Name]
		if pending == nil {
			break
		}
		s.mu.Unlock()
		<-pending
		s.mu.Lock()
	}
	if key != "" && !s.limiter.Allow("create:"+key, s.cfg.CreatesPerMinute, time.Minute) {
		s.mu.Unlock()
		return nil, ticket{}, ErrRateLimited
	}
	var done chan struct{}
	if quick && s.matching[m.Name] == nil {
		done = make(chan struct{})
		s.matching[m.Name] = done
	}
	s.mu.Unlock()
	// Release the waiters even if the game's code panics during creation.
	finish := func() {
		if done != nil {
			delete(s.matching, m.Name)
			close(done)
			done = nil
		}
	}
	defer func() {
		if done != nil {
			s.mu.Lock()
			defer s.mu.Unlock()
			finish()
		}
	}()

	spectate := req.Spectate
	req.Spectate = false
	var t ticket
	var claimErr error
	r, err := s.create(m, !req.Private, now, func(r *Room) {
		// Claim before anyone else can see the room.
		_, t, claimErr = s.claimLocked(r, req, now)
		finish()
	})
	req.Spectate = spectate
	if err == nil {
		err = claimErr
	}
	if err != nil {
		return nil, ticket{}, err
	}
	s.announceAndWait(r)
	return r, t, nil
}

func (s *Server) resumeSeat(token string) (*Room, ticket, bool) {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ticket{}, false
	}
	return s.resumeLocked(token, now)
}

func (s *Server) resumeLocked(token string, now time.Duration) (*Room, ticket, bool) {
	if r := s.tokens[token]; r != nil {
		if t, ok := r.resume(token, now); ok {
			return r, t, true
		}
	}
	return nil, ticket{}, false
}

// elsewhere finds the other node that owns the room req names, by code or by
// a resume token, which starts with its room's code.
func (s *Server) elsewhere(req JoinRequest) (Location, bool, error) {
	if s.directory == nil {
		return Location{}, false, nil
	}
	code := req.Code
	if code == "" {
		if prefix, _, ok := strings.Cut(req.Resume, "."); ok {
			code = prefix
		}
	}
	if code == "" {
		return Location{}, false, nil
	}
	loc, ok, err := s.locate(code)
	if err != nil {
		return Location{Code: NormalizeCode(code)}, false, err
	}
	return loc, ok && !loc.Local && loc.NodeURL != "", nil
}

func (s *Server) claimLocked(r *Room, req JoinRequest, now time.Duration) (*Room, ticket, error) {
	t, err := r.claim(req, now)
	if err != nil {
		return nil, ticket{}, err
	}
	// Only seat tokens resume; spectator reservation tokens stay internal.
	if t.token != "" && t.seat >= 0 {
		s.tokens[t.token] = r
	}
	return r, t, nil
}

func (s *Server) mode(name string) (mode.Mode, bool) {
	if name == "" {
		return s.cfg.Modes[0], true
	}
	m, ok := s.modes[name]
	return m, ok
}

// quickMatchLocked picks the public room of mode a quick-matching person
// should join: a room still gathering players (most people first), else a
// running room where a bot holds a seat they can take over. It also returns
// the room's score, -1 when there is none.
func (s *Server) quickMatchLocked(modeName string, now time.Duration) (*Room, int) {
	var best *Room
	bestScore := -1
	for _, r := range s.rooms {
		if !r.public || r.mode.Name != modeName {
			continue
		}
		r.mu.Lock()
		score := r.scoreLocked()
		r.mu.Unlock()
		if score > bestScore || (score == bestScore && score >= 0 && (best == nil || r.code < best.code)) {
			best, bestScore = r, score
		}
	}
	return best, bestScore
}

// scoreLocked ranks a room for quick match; -1 means it takes no player.
func (r *Room) scoreLocked() int {
	if r.closed || r.freeSeatLocked() < 0 {
		return -1
	}
	score := r.connectedHumansLocked()
	if r.phase == PhaseLobby || r.phase == PhaseCountdown {
		score += 1000
	}
	return score
}

// Create makes an empty room of the named mode. Most rooms are created by
// joins; Create serves admin tools and tests.
func (s *Server) Create(modeName string, public bool) (*Room, error) {
	m, ok := s.mode(modeName)
	if !ok {
		return nil, ErrUnknownMode
	}
	r, err := s.create(m, public, s.now(), nil)
	if err == nil {
		s.announceAndWait(r)
	}
	return r, err
}

// create reserves a code under s.mu, takes its lease with no lock held, then
// commits the room, or drops the reservation. commit, if not nil, runs under
// s.mu as the room becomes visible. A server that closes meanwhile releases
// the lease, and Close waits for that.
func (s *Server) create(m mode.Mode, public bool, now time.Duration, commit func(*Room)) (*Room, error) {
	for tries := 0; ; tries++ {
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return nil, ErrShutdown
		}
		if len(s.rooms)+len(s.reserved) >= s.cfg.MaxRooms {
			s.mu.Unlock()
			return nil, ErrServerFull
		}
		code := s.newCodeLocked()
		s.reserved[code] = struct{}{}
		s.wg.Add(1)
		s.mu.Unlock()

		r, retry, err := s.commitRoom(m, code, public, now, commit)
		if !retry || tries >= 8 {
			return r, err
		}
	}
}

// commitRoom finishes one reservation. retry means another node holds code.
func (s *Server) commitRoom(m mode.Mode, code string, public bool, now time.Duration, commit func(*Room)) (_ *Room, retry bool, _ error) {
	defer s.wg.Done()
	reserved := true
	defer func() {
		if reserved { // the store panicked
			s.mu.Lock()
			delete(s.reserved, code)
			s.mu.Unlock()
		}
	}()
	lease, ok := s.ownership.Acquire(code, s.ownerID, time.Now(), s.cfg.OwnershipLeaseTTL)
	// A refused lease is either another node's, or a store that failed.
	taken, failed := false, false
	if !ok && s.directory != nil {
		_, held, err := s.directory.Owner(code, time.Now())
		taken, failed = held && err == nil, !held || err != nil
		if failed {
			s.cfg.Logf("room: acquire %s: the store refused or could not be reached: %v", code, err)
		}
	}
	r, err := func() (*Room, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		reserved = false
		delete(s.reserved, code)
		switch {
		case s.closed:
			return nil, ErrShutdown
		case failed:
			return nil, ErrUnavailable
		case !ok:
			return nil, ErrOwnershipUnavailable
		}
		r := newRoom(s, m, code, public, s.cfg.NewSeed(), now)
		r.ownerLease = lease
		s.rooms[code] = r
		if !s.cfg.Manual {
			s.wg.Add(1)
			go r.run()
		}
		if commit != nil {
			commit(r)
		}
		return r, nil
	}()
	if err != nil && ok {
		s.ownership.Release(lease)
	}
	return r, taken && errors.Is(err, ErrOwnershipUnavailable), err
}

// Room returns the live room with code.
func (s *Server) Room(code string) (*Room, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.rooms[NormalizeCode(code)]
	return r, ok
}

// Rooms returns a summary of every live room. Public filters to rooms a lobby
// may list.
func (s *Server) Rooms(publicOnly bool) []Info {
	s.mu.Lock()
	rooms := make([]*Room, 0, len(s.rooms))
	for _, r := range s.rooms {
		if !publicOnly || r.public {
			rooms = append(rooms, r)
		}
	}
	s.mu.Unlock()
	now := s.now()
	out := make([]Info, 0, len(rooms))
	for _, r := range rooms {
		r.mu.Lock()
		if !r.closed {
			out = append(out, r.infoLocked(now, false))
		}
		r.mu.Unlock()
	}
	return out
}

// Advance drives every room to the server clock's current time. Use it with
// Config.Manual.
func (s *Server) Advance() {
	s.mu.Lock()
	rooms := make([]*Room, 0, len(s.rooms))
	for _, r := range s.rooms {
		rooms = append(rooms, r)
	}
	s.mu.Unlock()
	now := s.now()
	for _, r := range rooms {
		r.AdvanceTo(now)
	}
}

// reportPanic logs a recovered room panic and calls Config.OnPanic. A panic
// in either of those (app code) is logged and dropped, so it cannot escape
// onto the room goroutine.
func (s *Server) reportPanic(p Panic) {
	defer func() {
		if v := recover(); v != nil {
			log.Printf("room: panic in Config.Logf or Config.OnPanic while reporting room %s: %v", p.Room, v)
		}
	}()
	s.cfg.Logf("room: room %s (mode %s) panicked at tick %d and was closed with code %d: %v\n%s",
		p.Room, p.Mode, p.Tick, wire.CloseInternalError, p.Value, p.Stack)
	if s.cfg.OnPanic != nil {
		s.cfg.OnPanic(p)
	}
}

func (s *Server) forgetTokens(tokens []string) {
	s.mu.Lock()
	for _, t := range tokens {
		delete(s.tokens, t)
	}
	s.mu.Unlock()
}

func (s *Server) forgetRoom(r *Room, tokens []string) {
	s.mu.Lock()
	if s.rooms[r.code] == r {
		delete(s.rooms, r.code)
	}
	for _, t := range tokens {
		if s.tokens[t] == r {
			delete(s.tokens, t)
		}
	}
	s.mu.Unlock()
}

// Close closes every room with wire.CloseShutdown, refuses new joins, and
// waits for room goroutines until ctx ends.
func (s *Server) Close(ctx context.Context) error {
	s.mu.Lock()
	if !s.closed {
		close(s.stop)
	}
	s.closed = true
	rooms := make([]*Room, 0, len(s.rooms))
	for _, r := range s.rooms {
		rooms = append(rooms, r)
	}
	s.mu.Unlock()
	for _, r := range rooms {
		r.Close(wire.CloseShutdown, "server shutting down")
	}
	done := make(chan struct{})
	go func() { s.wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ConnectLocal joins a room in-process, with the same rules as a WebSocket
// join but without rate limits or an Origin. See LocalConn.
func (s *Server) ConnectLocal(req JoinRequest) (*LocalConn, error) {
	r, t, err := s.join(req, "", false)
	if err != nil {
		return nil, err
	}
	defer s.announceLater(r) // after attach, which changes the score
	c := &LocalConn{room: r, clientID: "local-" + strconv.FormatUint(s.localIDs.Add(1), 10)}
	r.attach(c, t.seat, t.token)
	r.releaseSpectatorReservation(t.token)
	return c, nil
}

// ServeHTTP routes a WebSocket upgrade to HandleSocket and GET .../rooms to
// HandleLobby.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case websocket.IsWebSocketUpgrade(r):
		s.HandleSocket(w, r)
	case strings.HasSuffix(r.URL.Path, "/rooms") || r.URL.Path == "rooms":
		s.HandleLobby(w, r)
	default:
		http.NotFound(w, r)
	}
}

// HandleSocket admits a WebSocket client and hands it to its room's hub. A
// refused join is answered with an upgrade and a close frame carrying the
// refusal's code, because a browser cannot read the HTTP status of a failed
// upgrade. Origin and rate-limit refusals stay plain HTTP errors (403, 429).
func (s *Server) HandleSocket(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkOrigin(r) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	key, forwarded := s.clientKey(r), s.directory != nil && r.Header.Get(headerForwarded) != ""
	if forwarded && s.trusted(r) {
		key = r.Header.Get(headerClient)
	}
	if !s.limiter.Allow("connect:"+key, s.cfg.ConnectsPerMinute, time.Minute) {
		http.Error(w, "too many connections", http.StatusTooManyRequests)
		return
	}
	req := ParseJoin(r.URL.Query())
	// Another node proxied a bare resume token here: resume that seat or
	// refuse, so that node can drop the token. Joining anything else would let
	// a dead token back into its old, possibly private, room.
	resumeOnly := forwarded && r.Header.Get(headerResume) != "" && req.Code == ""
	var room *Room
	var t ticket
	var err error
	if resumeOnly {
		var ok bool
		if room, t, ok = s.resumeSeat(req.Resume); !ok {
			w.WriteHeader(http.StatusNotFound) // no upgrade
			return
		}
	} else {
		room, t, err = s.join(req, key, forwarded)
	}
	var remote *RemoteRoomError
	if errors.As(err, &remote) {
		handled, status := s.forward(w, r, remote)
		switch {
		case handled:
			return
		case remote.quick: // stale listing, or the owner refused: match here
			room, t, err = s.join(req, key, true)
		case remote.resume && status == http.StatusNotFound:
			// The token is dead. Join as if the client had not sent it.
			req.Resume = ""
			room, t, err = s.join(req, key, false)
			if errors.As(err, &remote) {
				if handled, _ := s.forward(w, withoutResume(r), remote); handled {
					return
				}
				room, t, err = s.join(req, key, true)
			}
		case status != 0: // pass the status on, without the owner's response
			w.WriteHeader(status)
			return
		default:
			err = ErrNotFound
		}
	} else if forwarded && r.Header.Get(headerQuick) != "" &&
		(errors.Is(err, ErrNotFound) || errors.Is(err, ErrRoomFull) || errors.Is(err, ErrRoomOver)) {
		req.Code = "" // the room another node picked from a listing filled up
		room, t, err = s.join(req, key, true)
	}
	// Another node's quick match may have picked a room that filled meanwhile.
	// Its player asked to play, so give a seat elsewhere, not a place to watch.
	if err == nil && forwarded && r.Header.Get(headerQuick) != "" && !req.Spectate && t.seat < 0 {
		room.releaseSpectatorReservation(t.token)
		req.Code = ""
		room, t, err = s.join(req, key, true)
	}
	if err != nil {
		s.refuse(w, r, err)
		return
	}
	defer s.announceLater(room)
	room.hub.ServeHTTPWithMetadata(w, r, hub.ConnectionMetadata{"seat": strconv.Itoa(t.seat), "token": t.token})
	// The hub's join handler (attach) runs synchronously inside
	// ServeHTTPWithMetadata, so a reservation still present here belonged
	// to an upgrade that failed before attach; free it.
	room.releaseSpectatorReservation(t.token)
}

func withoutResume(r *http.Request) *http.Request {
	out := r.Clone(r.Context())
	q := out.URL.Query()
	q.Del("resume")
	out.URL.RawQuery = q.Encode()
	return out
}

func (s *Server) refuse(w http.ResponseWriter, r *http.Request, err error) {
	var re *Error
	if !errors.As(err, &re) {
		re = &Error{Code: 1011, Reason: "internal error"}
		s.cfg.Logf("room: join failed: %v", err)
	}
	conn, uerr := s.reject.Upgrade(w, r, nil)
	if uerr != nil {
		return
	}
	defer conn.Close()
	_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(re.Code, re.Reason), time.Now().Add(time.Second))
}

// HandleLobby answers GET with the public rooms as JSON, optionally filtered
// by ?mode=. Allowed cross-origin pages may read it (CORS).
func (s *Server) HandleLobby(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" {
		if !s.origins.Check(r) {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Add("Vary", "Origin")
	}
	switch r.Method {
	case http.MethodOptions:
		w.Header().Set("Access-Control-Allow-Methods", "GET")
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodGet, http.MethodHead:
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	modeName := r.URL.Query().Get("mode")
	rooms := s.Rooms(true)
	for _, l := range s.remoteListings() {
		if l.Info.Public {
			rooms = append(rooms, l.Info)
		}
	}
	list := rooms[:0]
	for _, info := range rooms {
		if modeName == "" || info.Mode == modeName {
			list = append(list, info)
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"rooms": list})
}

func (s *Server) clientKey(r *http.Request) string {
	if s.cfg.TrustForwardedFor {
		// Every X-Forwarded-For header, in order; the proxy appends last.
		if values := r.Header.Values("X-Forwarded-For"); len(values) > 0 {
			last := values[len(values)-1]
			if i := strings.LastIndexByte(last, ','); i >= 0 {
				last = last[i+1:]
			}
			if last = strings.TrimSpace(last); last != "" {
				return last
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// codeAlphabet is Crockford base32: digits and capitals without I, L, O and
// U. NormalizeCode reads I and L as 1 and O as 0, so a code read aloud or
// mistyped still resolves.
const (
	codeAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	codeLength   = 5
)

// NormalizeCode uppercases code, drops spaces and dashes, and maps the
// look-alike letters I, L and O to 1, 1 and 0.
func NormalizeCode(code string) string {
	var b strings.Builder
	b.Grow(len(code))
	for _, c := range strings.ToUpper(code) {
		switch c {
		case ' ', '-', '_':
			continue
		case 'I', 'L':
			c = '1'
		case 'O':
			c = '0'
		}
		b.WriteRune(c)
	}
	return b.String()
}

func randomCode() string {
	var b [codeLength]byte
	_, _ = rand.Read(b[:])
	for i := range b {
		b[i] = codeAlphabet[b[i]&31]
	}
	return string(b[:])
}

func (s *Server) newCodeLocked() string {
	for {
		code := s.drawCode()
		_, taken := s.rooms[code]
		if _, held := s.reserved[code]; !taken && !held {
			return code
		}
	}
}

func newToken() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func randomUint64() uint64 {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return binary.LittleEndian.Uint64(b[:])
}

// sanitizeName keeps at most 24 printable characters.
func sanitizeName(name string) string {
	var b strings.Builder
	n := 0
	for _, c := range strings.TrimSpace(name) {
		if n == 24 {
			break
		}
		if unicode.IsPrint(c) {
			b.WriteRune(c)
			n++
		}
	}
	return b.String()
}

package room

// Routing between nodes that share a RoomDirectory: advertise local rooms,
// find rooms elsewhere and proxy their WebSockets.

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const (
	headerForwarded = "X-Gosx-Room-Forwarded" // set on every proxied request
	headerAuth      = "X-Gosx-Room-Auth"      // "<unix seconds>.<HMAC>"
	headerClient    = "X-Gosx-Room-Client"
	headerQuick     = "X-Gosx-Room-Quick"
	headerResume    = "X-Gosx-Room-Resume" // a resume token is all the client named

	// proxyClockSkew bounds how old a signed proxy request may be.
	proxyClockSkew = time.Minute

	maxListingTTL = 5 * time.Second
)

var proxyTransport http.RoundTripper = &http.Transport{
	DialContext:           (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
	ResponseHeaderTimeout: 5 * time.Second,
}

// Location says which node owns a room.
type Location struct {
	Code    string
	OwnerID string
	NodeURL string // empty when the owner does not advertise one
	Local   bool
}

// RemoteRoomError refuses an in-process join of a room that another node owns.
// The WebSocket handler proxies such joins instead. errors.Is matches
// ErrNotFound.
type RemoteRoomError struct {
	Location Location
	quick    bool // chosen by quick match rather than named by the client
	resume   bool // found from a resume token alone
}

func (e *RemoteRoomError) Error() string {
	return "room: " + e.Location.Code + " is owned by node " + e.Location.OwnerID
}

// Unwrap keeps the refusal a single server gives for an unknown code.
func (e *RemoteRoomError) Unwrap() error { return ErrNotFound }

// Locate finds the node that owns a room code.
func (s *Server) Locate(code string) (Location, bool) {
	loc, ok, err := s.locate(code)
	if err != nil {
		s.cfg.Logf("room: look up %s: %v", NormalizeCode(code), err)
	}
	return loc, ok && err == nil
}

// locate is Locate that tells an unreadable store from an unknown code.
func (s *Server) locate(code string) (Location, bool, error) {
	code = NormalizeCode(code)
	s.mu.Lock()
	_, local := s.rooms[code]
	s.mu.Unlock()
	if local {
		return Location{Code: code, OwnerID: s.ownerID, NodeURL: s.cfg.NodeURL, Local: true}, true, nil
	}
	if s.directory == nil {
		return Location{}, false, nil
	}
	lease, ok, err := s.directory.Owner(code, time.Now())
	if err != nil || !ok || lease.OwnerID == s.ownerID {
		return Location{}, false, err
	}
	loc := Location{Code: code, OwnerID: lease.OwnerID}
	l, ok, err := s.directory.Listing(code)
	if err != nil {
		return loc, true, err
	}
	if ok && l.OwnerID == lease.OwnerID && l.Info.Code == code && s.verified(l) {
		loc.NodeURL = l.NodeURL
	}
	return loc, true, nil
}

// remoteListings returns the routable rooms of other nodes.
func (s *Server) remoteListings() []Listing {
	if s.directory == nil {
		return nil
	}
	var out []Listing
	for _, l := range s.listings() {
		if l.OwnerID != s.ownerID && l.NodeURL != "" && s.verified(l) {
			out = append(out, l)
		}
	}
	return out
}

func (s *Server) advertises() bool { return s.directory != nil && s.cfg.NodeURL != "" }

func (s *Server) listingTTL() time.Duration { return min(s.cfg.OwnershipLeaseTTL, maxListingTTL) }

func (s *Server) announceRoom(r *Room) {
	if !s.advertises() {
		return
	}
	now := s.now()
	r.mu.Lock()
	if r.closed || r.ownershipLost {
		r.mu.Unlock()
		return
	}
	l := Listing{Info: r.infoLocked(now, false), OwnerID: s.ownerID, NodeURL: s.cfg.NodeURL, Score: r.scoreLocked()}
	r.mu.Unlock()
	l.Signature = s.sign("listing", l.Info.Code, l.OwnerID, l.NodeURL)
	if err := s.directory.Advertise(l, s.listingTTL()); err != nil {
		s.cfg.Logf("room: advertise %s: %v", l.Info.Code, err)
	}
	// A room that closed during the call must not stay listed.
	select {
	case <-r.done:
		s.withdraw(r.code)
	default:
	}
}

func (s *Server) withdraw(code string) {
	if err := s.directory.Withdraw(code, s.ownerID); err != nil {
		s.cfg.Logf("room: withdraw %s: %v", code, err)
	}
}

// Announce advertises every local room to the other nodes. The server does it
// by itself about once a second; call it when Config.Manual is set.
func (s *Server) Announce() {
	s.mu.Lock()
	rooms := make([]*Room, 0, len(s.rooms))
	for _, r := range s.rooms {
		rooms = append(rooms, r)
	}
	s.mu.Unlock()
	for _, r := range rooms {
		s.announceRoom(r)
	}
}

func (s *Server) announceLoop() {
	defer s.wg.Done()
	t := time.NewTicker(max(s.listingTTL()/5, time.Millisecond))
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			s.Announce()
		}
	}
}

// sign authenticates fields with Config.NodeSecret. Each field is length
// prefixed, so no two field lists sign the same bytes.
func (s *Server) sign(fields ...string) string {
	mac := hmac.New(sha256.New, []byte(s.cfg.NodeSecret))
	for _, f := range fields {
		fmt.Fprintf(mac, "%d:%s", len(f), f)
	}
	return hex.EncodeToString(mac.Sum(nil))
}

// verified reports a listing that a node holding NodeSecret wrote. Anyone who
// can write to the store can forge one, and a forged NodeURL would receive
// players' requests.
func (s *Server) verified(l Listing) bool {
	return s.cfg.NodeSecret != "" &&
		hmac.Equal([]byte(l.Signature), []byte(s.sign("listing", l.Info.Code, l.OwnerID, l.NodeURL)))
}

// trusted reports a request proxied by a node that knows Config.NodeSecret.
// The secret itself never crosses the network.
func (s *Server) trusted(r *http.Request) bool {
	stamp, mac, ok := strings.Cut(r.Header.Get(headerAuth), ".")
	if !ok || s.cfg.NodeSecret == "" {
		return false
	}
	at, err := strconv.ParseInt(stamp, 10, 64)
	if err != nil || time.Since(time.Unix(at, 0)).Abs() > proxyClockSkew {
		return false
	}
	return hmac.Equal([]byte(mac), []byte(s.sign("proxy", stamp, r.Header.Get(headerClient), r.URL.Query().Get("code"))))
}

// checkNodeConfig refuses routing settings that would fail only under load.
func checkNodeConfig(c Config) error {
	if c.NodeSecret != strings.TrimSpace(c.NodeSecret) || strings.ContainsFunc(c.NodeSecret, unicode.IsControl) {
		return errors.New("room: Config.NodeSecret has surrounding space or control characters")
	}
	if c.NodeURL == "" {
		return nil
	}
	if _, err := nodeTarget(c.NodeURL); err != nil {
		return fmt.Errorf("room: Config.NodeURL: %w", err)
	}
	if c.NodeSecret == "" {
		return errors.New("room: Config.NodeURL needs Config.NodeSecret")
	}
	return nil
}

// nodeTarget parses a NodeURL into the HTTP URL joins are proxied to.
func nodeTarget(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, err
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "ws":
		u.Scheme = "http"
	case "https", "wss":
		u.Scheme = "https"
	default:
		return nil, fmt.Errorf("%q is not an http or ws URL", raw)
	}
	if u.Host == "" {
		return nil, fmt.Errorf("%q has no host", raw)
	}
	u.Path = strings.TrimSuffix(u.Path, "/") + "/ws"
	u.RawPath, u.RawQuery, u.Fragment = "", "", ""
	return u, nil
}

var errOwnerRefused = errors.New("owner refused the join")

// forward proxies a WebSocket upgrade to the room's node and blocks while the
// connection lives. It sends only the upgrade, to NodeURL + "/ws", and relays
// no other response. handled reports that w has been written; otherwise status
// is the owner's refusal, or 0 when it was not reached.
func (s *Server) forward(w http.ResponseWriter, r *http.Request, remote *RemoteRoomError) (handled bool, status int) {
	target, err := nodeTarget(remote.Location.NodeURL)
	if err != nil {
		s.cfg.Logf("room: node %s advertises an unusable URL: %v", remote.Location.OwnerID, err)
		return false, 0
	}
	key, failed := s.clientKey(r), false
	proxy := &httputil.ReverseProxy{
		Transport: proxyTransport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			q := pr.In.URL.Query()
			if !remote.resume {
				q.Set("code", remote.Location.Code)
			}
			to := *target
			to.RawQuery = q.Encode()
			pr.Out.URL = &to
			pr.Out.Host = pr.In.Host // the owner applies the same origin rule
			pr.Out.Body, pr.Out.ContentLength, pr.Out.TransferEncoding = nil, 0, nil
			pr.Out.Header.Del("Content-Type")
			for _, h := range []string{headerAuth, headerClient, headerQuick, headerResume} {
				pr.Out.Header.Del(h)
			}
			pr.Out.Header.Set(headerForwarded, s.ownerID)
			pr.Out.Header.Set(headerClient, key)
			if s.cfg.NodeSecret != "" {
				stamp := strconv.FormatInt(time.Now().Unix(), 10)
				pr.Out.Header.Set(headerAuth, stamp+"."+s.sign("proxy", stamp, key, q.Get("code")))
			}
			if remote.quick {
				pr.Out.Header.Set(headerQuick, "1")
			}
			if remote.resume {
				pr.Out.Header.Set(headerResume, "1")
			}
		},
		ModifyResponse: func(res *http.Response) error {
			if res.StatusCode == http.StatusSwitchingProtocols {
				return nil
			}
			status = res.StatusCode
			return errOwnerRefused
		},
		ErrorHandler: func(_ http.ResponseWriter, _ *http.Request, err error) {
			failed = true
			if !errors.Is(err, errOwnerRefused) {
				s.cfg.Logf("room: proxy to node %s: %v", remote.Location.OwnerID, err)
			}
		},
	}
	proxy.ServeHTTP(w, r)
	return !failed, status
}

package webmcp

import (
	"net"
	"net/http"
	"net/url"
	"strings"
)

type rpcOrigin struct {
	scheme string
	host   string
	port   string
}

func parseRPCOrigin(raw string) (rpcOrigin, bool) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") ||
		u.Hostname() == "" || u.User != nil || u.Path != "" || strings.ContainsAny(raw, "?#,") {
		return rpcOrigin{}, false
	}
	port := u.Port()
	if port == "" {
		port = "80"
		if u.Scheme == "https" {
			port = "443"
		}
	}
	return rpcOrigin{u.Scheme, strings.ToLower(u.Hostname()), port}, true
}

func (s *Server[C]) allowsOrigin(r *http.Request) bool {
	values := r.Header.Values("Origin")
	if len(values) == 0 {
		return true
	}
	if len(values) != 1 {
		return false
	}
	origin, ok := parseRPCOrigin(values[0])
	if !ok {
		return false
	}
	if s.origins != nil {
		_, allowed := s.origins[origin]
		return allowed
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	expected, ok := parseRPCOrigin(scheme + "://" + r.Host)
	if !ok || (expected.host != "localhost" && !net.ParseIP(expected.host).IsLoopback()) {
		return false
	}
	return origin == expected
}

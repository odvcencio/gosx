package server

import "crypto/tls"

// DefaultTLSConfig returns the default TLS configuration for HTTPS
// deployments: TLS 1.3 as the minimum version, with the post-quantum
// hybrid X25519MLKEM768 key exchange preferred first, followed by
// X25519 and P-256.
//
// A fresh config (and curve-preference slice) is returned on every call,
// so callers may mutate the result without affecting other callers.
func DefaultTLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS13,
		CurvePreferences: []tls.CurveID{
			tls.X25519MLKEM768,
			tls.X25519,
			tls.CurveP256,
		},
	}
}

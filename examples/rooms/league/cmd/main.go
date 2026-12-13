// Command league serves the league example: persistent groups, invite codes,
// device tokens, and rounds that advance on a deadline or when every seat has
// reported.
//
//	LEAGUE_ADMIN_TOKEN=secret LEAGUE_KEYS=k1:$(openssl rand -base64 32) \
//	  go run ./examples/rooms/league/cmd -dir ./league-data -addr :8091
//
// LEAGUE_KEYS is the signing ring, newest first: "id:base64secret,id2:...".
// Add a new key at the front to rotate; keep the old one until clients have
// refreshed their tokens.
//
// Behind a proxy or ingress, set LEAGUE_TRUSTED_PROXIES (or
// -trusted-proxies) to the proxies' addresses or CIDRs, so the per-address
// limit on POST /join keys by each player's address instead of the proxy's.
package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"m31labs.dev/gosx/examples/rooms/league"
	"m31labs.dev/gosx/room/identity"
	"m31labs.dev/gosx/room/store"
	"m31labs.dev/gosx/server"
)

func main() {
	dir := flag.String("dir", envOr("LEAGUE_DIR", "league-data"), "data directory (a persistent volume in Kubernetes)")
	addr := flag.String("addr", envOr("LEAGUE_ADDR", ":8091"), "listen address")
	proxies := flag.String("trusted-proxies", envOr("LEAGUE_TRUSTED_PROXIES", ""), "comma-separated proxy addresses or CIDRs whose X-Forwarded-For names the client")
	flag.Parse()

	keys, err := identity.ParseKeys(os.Getenv("LEAGUE_KEYS"))
	if err != nil {
		log.Fatalf("LEAGUE_KEYS: %v", err)
	}
	// Wait up to 30 s for an old pod to release the data directory during a rollout.
	st, err := store.Open(*dir, store.Options{LockTimeout: 30 * time.Second})
	if err != nil {
		log.Fatal(err)
	}
	defer st.Close()
	l, err := league.New(league.Config{Store: st, Keys: keys, AdminToken: os.Getenv("LEAGUE_ADMIN_TOKEN")})
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := l.Start(ctx); err != nil {
		log.Fatal(err)
	}
	// The gosx App resolves client addresses (server.ClientIP) under the
	// trusted-proxy policy; with no proxies it uses the TCP peer.
	app := server.New()
	if err := app.SetTrustedProxies(server.TrustedProxyPolicy{Proxies: splitList(*proxies)}); err != nil {
		log.Fatalf("trusted proxies: %v", err)
	}
	app.Mount("/", l)
	hs := &http.Server{Addr: *addr, Handler: app.Build(), ReadHeaderTimeout: 10 * time.Second}
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatal(err)
	}
	s := st.Stats()
	log.Printf("league: %s, store generation %d, %d keys, recovered %d batches (%d torn bytes dropped)",
		*addr, s.Generation, s.Keys, s.RecoveredBatch, s.TruncatedBytes)
	if err := serveUntil(ctx, hs, ln, func(sctx context.Context) error { return l.Runner.Stop(sctx) }); err != nil {
		log.Fatal(err)
	}
}

// serveUntil serves ln until ctx ends or serving fails. On ctx it shuts the
// server down (draining in-flight requests) and stops the runner, and it
// does not return until that shutdown has finished, so callers can safely
// close resources the handlers use. A serving failure is returned as-is;
// ErrServerClosed after a ctx-driven shutdown is success.
func serveUntil(ctx context.Context, hs *http.Server, ln net.Listener, stopRunner func(context.Context) error) error {
	done := make(chan struct{})
	var shutdownErr error
	go func() {
		defer close(done)
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		shutdownErr = hs.Shutdown(sctx)
		if err := stopRunner(sctx); shutdownErr == nil {
			shutdownErr = err
		}
	}()
	err := hs.Serve(ln)
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		// Serving failed on its own; the goroutine above is still waiting on
		// ctx. Its shutdown is a no-op on a closed server, but it would only
		// run when ctx ends, so do not wait for it here.
		return err
	}
	<-done
	return shutdownErr
}

func splitList(s string) []string {
	var out []string
	for _, v := range strings.Split(s, ",") {
		if v = strings.TrimSpace(v); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

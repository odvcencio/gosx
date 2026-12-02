package webtransport

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	wt "github.com/quic-go/webtransport-go"
)

// quicStream adapts *wt.Stream to Stream.
type quicStream struct {
	st         *wt.Stream
	id         uint32
	writeClose atomic.Bool
	closed     atomic.Bool
}

func newQUICStream(st *wt.Stream) *quicStream {
	return &quicStream{
		st: st,
		id: uint32(st.StreamID()),
	}
}

func (s *quicStream) ID() uint32 { return s.id }

func (s *quicStream) Read(p []byte) (int, error) {
	n, err := s.st.Read(p)
	if err != nil {
		var se *wt.StreamError
		if errors.As(err, &se) {
			return n, ErrStreamReset
		}
		if errors.Is(err, io.EOF) {
			return n, io.EOF
		}
		if s.closed.Load() {
			return n, ErrClosed
		}
	}
	return n, err
}

func (s *quicStream) Write(p []byte) (int, error) {
	if s.closed.Load() || s.writeClose.Load() {
		return 0, ErrClosed
	}
	return s.st.Write(p)
}

func (s *quicStream) CloseWrite() error {
	if s.writeClose.Swap(true) {
		return nil
	}
	// webtransport-go's Stream.Close closes the send direction without closing
	// the receive direction and without waiting on any concurrent blocked Write.
	return s.st.Close()
}

func (s *quicStream) Close() error {
	if s.closed.Swap(true) {
		return nil
	}
	s.writeClose.Store(true)
	_ = s.st.SetWriteDeadline(time.Now())
	err := s.st.Close()
	s.st.CancelRead(0)
	return err
}

// quicSession adapts *wt.Session to RawWebTransportSession.
type quicSession struct {
	sess      *wt.Session
	transport *wt.Transport
	udpConn   net.PacketConn
	closed    chan struct{}
	closeOnce sync.Once
	closeErr  error
}

func newQUICSession(sess *wt.Session, transport *wt.Transport, udpConn net.PacketConn) *quicSession {
	qs := &quicSession{
		sess:      sess,
		transport: transport,
		udpConn:   udpConn,
		closed:    make(chan struct{}),
	}
	go func() {
		<-sess.Context().Done()
		qs.closeOnce.Do(func() {
			close(qs.closed)
			if qs.transport != nil {
				_ = qs.transport.Close()
			}
			if qs.udpConn != nil {
				_ = qs.udpConn.Close()
			}
		})
	}()
	return qs
}

func (s *quicSession) Closed() <-chan struct{} { return s.closed }

func (s *quicSession) SendDatagram(ctx context.Context, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case <-s.closed:
		return ErrClosed
	default:
	}
	err := s.sess.SendDatagram(data)
	if err != nil && s.sess.Context().Err() != nil {
		return ErrClosed
	}
	return err
}

func (s *quicSession) RecvDatagram(ctx context.Context) ([]byte, error) {
	b, err := s.sess.ReceiveDatagram(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if s.sess.Context().Err() != nil {
			return nil, ErrClosed
		}
		return nil, err
	}
	return b, nil
}

func (s *quicSession) OpenStream(ctx context.Context) (Stream, error) {
	st, err := s.sess.OpenStreamSync(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if s.sess.Context().Err() != nil {
			return nil, ErrClosed
		}
		return nil, err
	}
	return newQUICStream(st), nil
}

func (s *quicSession) AcceptStream(ctx context.Context) (Stream, error) {
	st, err := s.sess.AcceptStream(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if s.sess.Context().Err() != nil {
			return nil, ErrClosed
		}
		return nil, err
	}
	return newQUICStream(st), nil
}

func (s *quicSession) Close() error {
	s.closeOnce.Do(func() {
		s.closeErr = s.sess.CloseWithError(0, "session closed")
		close(s.closed)
		if s.transport != nil {
			_ = s.transport.Close()
		}
		if s.udpConn != nil {
			_ = s.udpConn.Close()
		}
	})
	return s.closeErr
}

func normalizeWebTransportURL(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("%w: %q", ErrInvalidEndpoint, endpoint)
	}
	switch strings.ToLower(u.Scheme) {
	case "https", "webtransport":
		u.Scheme = "https"
	default:
		return "", fmt.Errorf("%w: webtransport requires https or webtransport scheme, got %q", ErrInvalidEndpoint, u.Scheme)
	}
	if u.Port() == "" {
		host := u.Hostname()
		if host == "" {
			return "", fmt.Errorf("%w: %q", ErrInvalidEndpoint, endpoint)
		}
		u.Host = net.JoinHostPort(host, "443")
	}
	return u.String(), nil
}

func ensureH3TLSFields(cfg *tls.Config) *tls.Config {
	if cfg.MinVersion == 0 || cfg.MinVersion < tls.VersionTLS13 {
		cfg.MinVersion = tls.VersionTLS13
	}
	hasH3 := false
	for _, p := range cfg.NextProtos {
		if p == http3.NextProtoH3 {
			hasH3 = true
			break
		}
	}
	if !hasH3 {
		cfg.NextProtos = append([]string{http3.NextProtoH3}, cfg.NextProtos...)
	}
	return cfg
}

func cloneTLSForH3(tlsCfg *tls.Config) *tls.Config {
	var cfg *tls.Config
	if tlsCfg != nil {
		cfg = tlsCfg.Clone()
	} else {
		cfg = &tls.Config{MinVersion: tls.VersionTLS13}
	}
	ensureH3TLSFields(cfg)
	if cfg.GetConfigForClient != nil {
		orig := cfg.GetConfigForClient
		cfg.GetConfigForClient = func(chi *tls.ClientHelloInfo) (*tls.Config, error) {
			sub, err := orig(chi)
			if err != nil || sub == nil {
				return sub, err
			}
			cp := sub.Clone()
			ensureH3TLSFields(cp)
			return cp, nil
		}
	}
	return cfg
}

func cloneQUICWithDatagrams(qcfg *quic.Config) *quic.Config {
	var cp *quic.Config
	if qcfg == nil {
		cp = &quic.Config{}
	} else {
		cp = qcfg.Clone()
	}
	cp.EnableDatagrams = true
	cp.EnableStreamResetPartialDelivery = true
	cp.RequireStreamCreditRelease = true
	return cp
}

// DialQUIC dials a real HTTP/3 WebTransport session over QUIC.
func DialQUIC(ctx context.Context, endpoint string, headers http.Header, tlsCfg *tls.Config, cfg SessionConfig) (Transport, error) {
	return DialQUICWithConfig(ctx, endpoint, headers, tlsCfg, nil, cfg)
}

// DialQUICWithConfig dials a real HTTP/3 WebTransport session over QUIC with
// explicit TLS and QUIC configuration.
func DialQUICWithConfig(ctx context.Context, endpoint string, headers http.Header, tlsCfg *tls.Config, quicCfg *quic.Config, cfg SessionConfig) (Transport, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	target, err := normalizeWebTransportURL(endpoint)
	if err != nil {
		return nil, err
	}
	cfg = normalizeSessionConfig(cfg)
	var udpMu sync.Mutex
	var udpConn net.PacketConn
	tr := &wt.Transport{
		TLSClientConfig: cloneTLSForH3(tlsCfg),
		QUICConfig:      cloneQUICWithDatagrams(quicCfg),
		DialAddr: func(dctx context.Context, addr string, tcfg *tls.Config, qcfg *quic.Config) (*quic.Conn, error) {
			raddr, rerr := net.ResolveUDPAddr("udp", addr)
			if rerr != nil {
				return nil, rerr
			}
			pc, lerr := net.ListenUDP("udp", nil)
			if lerr != nil {
				return nil, lerr
			}
			qc, derr := quic.DialEarly(dctx, pc, raddr, tcfg, qcfg)
			if derr != nil {
				_ = pc.Close()
				return nil, derr
			}
			udpMu.Lock()
			udpConn = pc
			udpMu.Unlock()
			return qc, nil
		},
	}
	_, sess, err := tr.Dial(ctx, target, headers)
	udpMu.Lock()
	pc := udpConn
	udpMu.Unlock()
	if err != nil {
		_ = tr.Close()
		if pc != nil {
			_ = pc.Close()
		}
		if ctx.Err() != nil {
			return nil, fmt.Errorf("%w: %v", ErrWebTransportUnavailable, ctx.Err())
		}
		return nil, fmt.Errorf("%w: %v", ErrWebTransportUnavailable, err)
	}
	return WrapWebTransport(newQUICSession(sess, tr, pc), cfg), nil
}

// NewQUICDialFunc returns a WebTransportDialFunc backed by quic-go/webtransport-go.
func NewQUICDialFunc(tlsCfg *tls.Config, cfg SessionConfig) WebTransportDialFunc {
	return func(ctx context.Context, endpoint string, headers http.Header) (Transport, error) {
		return DialQUIC(ctx, endpoint, headers, tlsCfg, cfg)
	}
}

// NewWebTransportUpgrade returns a WebTransportUpgradeFunc that upgrades
// incoming HTTP/3 extended CONNECT WebTransport requests on srv.
func NewWebTransportUpgrade(srv *wt.Server, cfg SessionConfig) WebTransportUpgradeFunc {
	cfg = normalizeSessionConfig(cfg)
	return func(w http.ResponseWriter, r *http.Request) (Transport, bool, error) {
		if srv == nil || r.ProtoMajor != 3 || r.Method != http.MethodConnect {
			return nil, false, nil
		}
		if !strings.EqualFold(r.Proto, "webtransport") && !strings.EqualFold(r.Proto, "webtransport-h3") {
			return nil, false, nil
		}
		sess, err := srv.Upgrade(w, r)
		if err != nil {
			return nil, true, err
		}
		return WrapWebTransport(newQUICSession(sess, nil, nil), cfg), true, nil
	}
}

// ServerConfig configures a unified WebTransport (HTTP/3 over QUIC) +
// WebSocket fallback server. When TLSConfig has no certificates configured,
// QUIC/HTTP3 is disabled and the server automatically serves FallbackWebSocket.
type ServerConfig struct {
	Addr        string
	TLSConfig   *tls.Config
	QUICConfig  *quic.Config
	CheckOrigin func(*http.Request) bool
	Session     SessionConfig
	Path        string
	OnSession   func(Transport)
	AcceptQueue int
}

// Server accepts real HTTP/3 WebTransport sessions over QUIC when TLS is
// configured and automatically falls back to FallbackWebSocket over HTTP/HTTPS.
type Server struct {
	cfg      ServerConfig
	acceptor *Acceptor
	wtSrv    *wt.Server
	h3Srv    *http3.Server
	httpSrv  *http.Server
	mux      *http.ServeMux
	quicOn   bool
	errCh    chan error

	mu       sync.Mutex
	udpConn  net.PacketConn
	quicLn   *quic.EarlyListener
	tcpLn    net.Listener
	ctx      context.Context
	cancel   context.CancelFunc
	closed   bool
	wg       sync.WaitGroup
}

func hasTLSCertificate(tlsCfg *tls.Config) bool {
	if tlsCfg == nil {
		return false
	}
	return len(tlsCfg.Certificates) > 0 || tlsCfg.GetCertificate != nil || tlsCfg.GetConfigForClient != nil
}

// NewServer constructs a Server supporting real QUIC/HTTP3 WebTransport and
// automatic FallbackWebSocket.
func NewServer(cfg ServerConfig) (*Server, error) {
	cfg.Session = normalizeSessionConfig(cfg.Session)
	if cfg.Path == "" {
		cfg.Path = "/"
	}
	s := &Server{
		cfg:    cfg,
		mux:    http.NewServeMux(),
		quicOn: hasTLSCertificate(cfg.TLSConfig),
		errCh:  make(chan error, 4),
	}

	var upgradeFn WebTransportUpgradeFunc
	if s.quicOn {
		h3TLS := cloneTLSForH3(cfg.TLSConfig)
		h3 := &http3.Server{
			Addr:            cfg.Addr,
			TLSConfig:       h3TLS,
			QUICConfig:      cloneQUICWithDatagrams(cfg.QUICConfig),
			EnableDatagrams: true,
		}
		wtSrv := &wt.Server{
			H3:          h3,
			CheckOrigin: cfg.CheckOrigin,
		}
		wt.ConfigureHTTP3Server(h3)
		s.h3Srv = h3
		s.wtSrv = wtSrv
		upgradeFn = NewWebTransportUpgrade(wtSrv, cfg.Session)
	}

	s.acceptor = NewAcceptor(AcceptorConfig{
		Session:             cfg.Session,
		CheckOrigin:         cfg.CheckOrigin,
		WebTransportUpgrade: upgradeFn,
		OnSession:           cfg.OnSession,
		AcceptQueue:         cfg.AcceptQueue,
	})
	s.mux.Handle(cfg.Path, s)
	if s.h3Srv != nil {
		s.h3Srv.Handler = s.mux
	}
	return s, nil
}

// IsQUICEnabled reports whether real QUIC/HTTP3 WebTransport is active.
func (s *Server) IsQUICEnabled() bool { return s.quicOn }

// Acceptor returns the underlying Acceptor.
func (s *Server) Acceptor() *Acceptor { return s.acceptor }

// ServeHTTP handles incoming HTTP/3 WebTransport CONNECT requests and HTTP/1.1
// WebSocket fallback upgrades, advertising Alt-Svc for HTTP/3 when QUIC is enabled.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.h3Srv != nil && r.ProtoMajor < 3 {
		_ = s.h3Srv.SetQUICHeaders(w.Header())
	}
	s.acceptor.ServeHTTP(w, r)
}

// Errors returns a channel receiving asynchronous listener errors from Serve.
func (s *Server) Errors() <-chan error { return s.errCh }

func (s *Server) reportServeErr(err error) {
	if err == nil {
		return
	}
	select {
	case s.errCh <- err:
	default:
	}
}

// Serve serves HTTP/3 WebTransport on udpConn (when QUIC/TLS is enabled) and
// HTTP/WebSocket fallback on tcpLn (when non-nil). Either listener may be nil
// if only one protocol surface is needed; when QUIC is disabled and udpConn is
// ignored/nil, HTTP/WebSocket fallback still runs on tcpLn.
func (s *Server) Serve(udpConn net.PacketConn, tcpLn net.Listener) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return ErrClosed
	}
	s.udpConn = udpConn
	s.tcpLn = tcpLn
	s.ctx, s.cancel = context.WithCancel(context.Background())
	if tcpLn != nil {
		s.httpSrv = &http.Server{Handler: s.mux}
	}
	var quicLn *quic.EarlyListener
	if s.quicOn && udpConn != nil {
		var err error
		quicLn, err = quic.ListenEarly(udpConn, s.h3Srv.TLSConfig, s.h3Srv.QUICConfig)
		if err != nil {
			s.cancel()
			s.mu.Unlock()
			return err
		}
		s.quicLn = quicLn
	}
	serveCtx := s.ctx
	s.mu.Unlock()

	errCh := make(chan error, 2)
	started := 0

	if quicLn != nil {
		started++
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			for {
				qconn, err := quicLn.Accept(serveCtx)
				if err != nil {
					if !s.isClosed() && !errors.Is(err, net.ErrClosed) && !errors.Is(err, context.Canceled) {
						s.reportServeErr(err)
						select {
						case errCh <- err:
						default:
						}
					}
					return
				}
				if s.isClosed() {
					_ = qconn.CloseWithError(0, "server closed")
					return
				}
				s.wg.Add(1)
				go func(c *quic.Conn) {
					defer s.wg.Done()
					_ = s.wtSrv.ServeQUICConn(c)
				}(qconn)
			}
		}()
	}

	if tcpLn != nil {
		started++
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			var err error
			if s.quicOn && s.cfg.TLSConfig != nil {
				ln := tls.NewListener(tcpLn, s.cfg.TLSConfig.Clone())
				err = s.httpSrv.Serve(ln)
			} else {
				err = s.httpSrv.Serve(tcpLn)
			}
			if err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
				s.reportServeErr(err)
				select {
				case errCh <- err:
				default:
				}
			}
		}()
	}

	if started == 0 {
		return nil
	}
	select {
	case err := <-errCh:
		return err
	default:
		return nil
	}
}

// Accept waits for the next accepted WebTransport or FallbackWebSocket session.
func (s *Server) Accept(ctx context.Context) (Transport, error) {
	return s.acceptor.Accept(ctx)
}

func (s *Server) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

// Close shuts down the QUIC/HTTP3 server, HTTP fallback server, and Acceptor.
func (s *Server) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	udp := s.udpConn
	qLn := s.quicLn
	tcp := s.tcpLn
	cancel := s.cancel
	httpSrv := s.httpSrv
	wtSrv := s.wtSrv
	s.mu.Unlock()

	var firstErr error
	recordErr := func(err error) {
		if err != nil && firstErr == nil && !errors.Is(err, net.ErrClosed) && !errors.Is(err, http.ErrServerClosed) {
			firstErr = err
		}
	}
	if cancel != nil {
		cancel()
	}
	if qLn != nil {
		recordErr(qLn.Close())
	}
	if httpSrv != nil {
		recordErr(httpSrv.Close())
	}
	if udp != nil {
		recordErr(udp.Close())
	}
	if tcp != nil {
		recordErr(tcp.Close())
	}
	recordErr(s.acceptor.Close())
	s.wg.Wait()
	if wtSrv != nil {
		recordErr(wtSrv.Close())
	}
	return firstErr
}

package perf

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/browsertest"
)

// Driver wraps a chromedp allocator and session context.
type Driver struct {
	allocCancel context.CancelFunc
	ctxCancel   context.CancelFunc
	ctx         context.Context
	timeout     time.Duration
	headless    bool
	noSandbox   bool
	remoteWSURL string
	backend     string
	allocator   AllocatorSelection
}

// Option configures a Driver before launch.
type Option func(*Driver)

// AllocatorMode identifies how chromedp reaches Chrome.
type AllocatorMode string

const (
	AllocatorModeLocal  AllocatorMode = "local-exec"
	AllocatorModeRemote AllocatorMode = "remote-cdp"
)

// AllocatorSelection is the resolved browser allocator plan for a Driver.
type AllocatorSelection struct {
	Mode                        AllocatorMode
	ChromePath                  string
	RemoteWebSocketURL          string
	SanitizedRemoteWebSocketURL string
	RemoteWebSocketURLSHA256    string
}

// WithHeadless controls whether Chrome runs in headless mode (default true).
func WithHeadless(v bool) Option {
	return func(d *Driver) { d.headless = v }
}

// WithTimeout sets the overall browser operation timeout (default 30s).
func WithTimeout(dur time.Duration) Option {
	return func(d *Driver) { d.timeout = dur }
}

// WithNoSandbox disables Chrome's process sandbox for constrained CI runners.
func WithNoSandbox(v bool) Option {
	return func(d *Driver) { d.noSandbox = v }
}

// WithRemoteWebSocketURL connects the Driver to an existing CDP endpoint.
func WithRemoteWebSocketURL(wsURL string) Option {
	return func(d *Driver) { d.remoteWSURL = strings.TrimSpace(wsURL) }
}

// WithBackend pins the Scene3D renderer backend ("webgpu" or "webgl").
func WithBackend(backend string) Option {
	return func(d *Driver) { d.backend = backend }
}

// New creates a browser Driver from a remote CDP endpoint or a local Chrome binary.
// Local mode uses FindChrome to locate the binary.
func New(opts ...Option) (*Driver, error) {
	return newDriverWithGPUFlags(nil, opts...)
}

func newDriverWithGPUFlags(gpuFlags []string, opts ...Option) (*Driver, error) {
	d := &Driver{
		headless:  true,
		timeout:   30 * time.Second,
		noSandbox: browsertest.NoSandboxRequested(),
	}
	for _, o := range opts {
		o(d)
	}
	backend, err := NormalizeBackend(d.backend)
	if err != nil {
		return nil, err
	}
	d.backend = backend
	if gpuFlags == nil {
		gpuFlags = GPUFlagsForBackend(d.backend)
	}

	selection, err := ResolveAllocatorSelection(d.remoteWSURL)
	if err != nil {
		return nil, err
	}
	d.allocator = selection

	var ctx context.Context
	var origCtxCancel context.CancelFunc
	var allocCancel context.CancelFunc
	switch {
	case selection.Mode == AllocatorModeRemote:
		allocCtx, cancel := chromedp.NewRemoteAllocator(context.Background(), selection.RemoteWebSocketURL)
		allocCancel = cancel
		ctx, origCtxCancel = chromedp.NewContext(allocCtx)
	case d.headless:
		flags := gpuFlags
		if d.noSandbox {
			flags = append(flags, "--no-sandbox")
		}
		browser, err := browsertest.Start(context.Background(), selection.ChromePath, flags...)
		if err != nil {
			return nil, err
		}
		ctx = browser.Context
		origCtxCancel = func() {}
		allocCancel = browser.Close
	default:
		allocOpts := append([]chromedp.ExecAllocatorOption{}, chromedp.DefaultExecAllocatorOptions[:]...)
		allocOpts = append(allocOpts,
			chromedp.ExecPath(selection.ChromePath),
			chromedp.Flag("headless", false),
			chromedp.Flag("disable-component-update", true),
		)
		allocOpts = append(allocOpts, execAllocatorFlags(filterHeadlessFlags(gpuFlags))...)
		if d.noSandbox {
			allocOpts = append(allocOpts, chromedp.Flag("no-sandbox", true))
		}
		allocCtx, cancel := chromedp.NewExecAllocator(context.Background(), allocOpts...)
		allocCancel = cancel
		ctx, origCtxCancel = chromedp.NewContext(allocCtx)
	}

	timeoutCancel := func() {}
	if d.timeout > 0 {
		ctx, timeoutCancel = context.WithTimeout(ctx, d.timeout)
	}

	// Wrap both cancels so Close handles them together.
	d.allocCancel = allocCancel
	d.ctxCancel = func() {
		timeoutCancel()
		origCtxCancel()
	}
	d.ctx = ctx

	return d, nil
}

// ResolveAllocatorSelection picks remote CDP when an option or CHROME_WS_URL is set.
func ResolveAllocatorSelection(remoteWebSocketURL string) (AllocatorSelection, error) {
	wsURL := strings.TrimSpace(remoteWebSocketURL)
	if wsURL == "" {
		wsURL = strings.TrimSpace(os.Getenv("CHROME_WS_URL"))
	}
	if wsURL != "" {
		if err := validateChromeWebSocketURL(wsURL); err != nil {
			return AllocatorSelection{Mode: AllocatorModeRemote}, err
		}
		return AllocatorSelection{
			Mode:                        AllocatorModeRemote,
			RemoteWebSocketURL:          wsURL,
			SanitizedRemoteWebSocketURL: SanitizeChromeWebSocketURL(wsURL),
			RemoteWebSocketURLSHA256:    HashChromeWebSocketURL(wsURL),
		}, nil
	}
	chromePath, err := FindChrome()
	if err != nil {
		return AllocatorSelection{Mode: AllocatorModeLocal}, err
	}
	return AllocatorSelection{Mode: AllocatorModeLocal, ChromePath: chromePath}, nil
}

func validateChromeWebSocketURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return fmt.Errorf("invalid Chrome remote endpoint: expected http, https, ws, or wss URL with host")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "ws", "wss":
		return nil
	default:
		return fmt.Errorf("invalid Chrome remote endpoint: unsupported scheme %q", u.Scheme)
	}
}

// SanitizeChromeWebSocketURL removes credentials, path, query values, and fragments.
func SanitizeChromeWebSocketURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "remote-cdp"
	}
	u.User = nil
	u.Path = ""
	u.RawPath = ""
	u.OmitHost = false
	u.RawQuery = ""
	u.ForceQuery = false
	u.Fragment = ""
	return u.String()
}

// HashChromeWebSocketURL returns a stable identity for the full input endpoint.
func HashChromeWebSocketURL(raw string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(raw)))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// AllocatorSelection reports the Driver allocator plan.
func (d *Driver) AllocatorSelection() AllocatorSelection {
	return d.allocator
}

// BindTarget performs the first chromedp Run on the long-lived driver context.
func (d *Driver) BindTarget() error {
	return chromedp.Run(d.ctx)
}

// WithOperationContext returns a shallow Driver that uses a derived CDP context.
func (d *Driver) WithOperationContext(parent context.Context, timeout time.Duration) (*Driver, context.CancelFunc) {
	if parent == nil {
		parent = context.Background()
	}
	baseCtx := d.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	now := time.Now()
	deadline, hasDeadline := earliestContextDeadline(baseCtx, parent)
	if timeout > 0 {
		timeoutDeadline := now.Add(timeout)
		if !hasDeadline || timeoutDeadline.Before(deadline) {
			deadline = timeoutDeadline
			hasDeadline = true
		}
	}

	opCtx := baseCtx
	var cancel context.CancelFunc
	if hasDeadline {
		opCtx, cancel = context.WithDeadline(opCtx, deadline)
	} else {
		opCtx, cancel = context.WithCancel(opCtx)
	}
	done := make(chan struct{})
	go func() {
		select {
		case <-parent.Done():
			if parentDeadline, ok := parent.Deadline(); ok &&
				parent.Err() == context.DeadlineExceeded &&
				hasDeadline &&
				parentDeadline.Equal(deadline) {
				return
			}
			cancel()
		case <-opCtx.Done():
		case <-done:
		}
	}()
	clone := *d
	clone.ctx = opCtx
	clone.ctxCancel = cancel
	clone.allocCancel = func() {}
	var once sync.Once
	return &clone, func() {
		once.Do(func() {
			close(done)
			cancel()
		})
	}
}

func earliestContextDeadline(contexts ...context.Context) (time.Time, bool) {
	var earliest time.Time
	found := false
	for _, ctx := range contexts {
		if ctx == nil {
			continue
		}
		deadline, ok := ctx.Deadline()
		if !ok {
			continue
		}
		if !found || deadline.Before(earliest) {
			earliest = deadline
			found = true
		}
	}
	return earliest, found
}

// Close shuts down the browser and cleans up all contexts.
func (d *Driver) Close() error {
	d.ctxCancel()
	d.allocCancel()
	return nil
}

// Context returns the chromedp context for running actions directly.
func (d *Driver) Context() context.Context {
	return d.ctx
}

// Navigate goes to the given URL and waits for DOMContentLoaded.
func (d *Driver) Navigate(url string) error {
	// Remote browsers may already have an active tab. Background targets do
	// not deliver paint or animation-frame samples, even after loading finishes.
	return chromedp.Run(d.ctx, page.BringToFront(), chromedp.Navigate(url))
}

// Evaluate runs JavaScript in the page and unmarshals the result into dst.
// If dst is nil the result is discarded. If the expression returns a Promise,
// Evaluate awaits it and returns the resolved value — letting REPL users and
// query helpers write `(async () => { ... })()` without needing a separate
// polling loop.
func (d *Driver) Evaluate(expr string, dst interface{}) error {
	return chromedp.Run(d.ctx, chromedp.Evaluate(expr, dst, func(p *runtime.EvaluateParams) *runtime.EvaluateParams {
		return p.WithAwaitPromise(true)
	}))
}

// WaitReady waits for the page body to be present in the DOM.
func (d *Driver) WaitReady() error {
	return d.waitForSelector("body")
}

func (d *Driver) waitForSelector(selector string) error {
	return chromedp.Run(d.ctx, chromedp.WaitReady(selector, chromedp.ByQuery))
}

func execAllocatorFlags(flags []string) []chromedp.ExecAllocatorOption {
	opts := make([]chromedp.ExecAllocatorOption, 0, len(flags))
	for _, flag := range flags {
		trimmed := strings.TrimPrefix(flag, "--")
		if name, value, ok := strings.Cut(trimmed, "="); ok {
			opts = append(opts, chromedp.Flag(name, value))
			continue
		}
		opts = append(opts, chromedp.Flag(trimmed, true))
	}
	return opts
}

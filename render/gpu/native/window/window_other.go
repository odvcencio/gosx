//go:build !((windows || (linux && !android) || (darwin && !ios)) && (amd64 || arm64))

package window

import "m31labs.dev/gosx/render/gpu/native"

type platform struct{}

func (platform) wake() {}

// Open reports ErrUnsupported on this system.
func Open(Options) (*Window, error) { return nil, ErrUnsupported }

// Target names no window.
func (w *Window) Target() native.SurfaceTarget { return native.SurfaceTarget{} }

// Resize reports ErrUnsupported on this system.
func (w *Window) Resize(width, height int) error { return ErrUnsupported }

// Minimize reports ErrUnsupported on this system.
func (w *Window) Minimize() error { return ErrUnsupported }

// Restore reports ErrUnsupported on this system.
func (w *Window) Restore() error { return ErrUnsupported }

// Run reports ErrUnsupported on this system.
func (w *Window) Run() error { return ErrUnsupported }

// Close does nothing on this system.
func (w *Window) Close() {}

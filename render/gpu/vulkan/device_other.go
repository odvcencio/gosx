//go:build !linux

package vulkan

import "m31labs.dev/gosx/render/gpu"

// ProbeLoader reports that non-Linux Vulkan loader probing is unsupported by
// this pure-Go, cgo-free command recorder.
func ProbeLoader() error { return gpu.ErrUnsupported }

// Open returns gpu.ErrUnsupported on non-Linux hosts. This package has no bound
// Vulkan loader entry points; use NewDevice(nil) for deterministic recording.
func Open() (*Device, error) { return nil, gpu.ErrUnsupported }

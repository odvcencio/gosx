//go:build !linux

package vulkan

import "m31labs.dev/gosx/render/gpu"

// ProbeLoader reports that this pure-Go Vulkan loader probe is Linux-only.
func ProbeLoader() error { return gpu.ErrUnsupported }

// Open returns ErrUnsupported on hosts without the Linux loader probe.
func Open() (*Device, error) { return nil, gpu.ErrUnsupported }

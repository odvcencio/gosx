//go:build linux

package vulkan

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/render/gpu"
)

// LoaderError describes a failed, cgo-free Vulkan loader probe.
type LoaderError struct {
	LibraryFound bool
	LibraryPath  string
	Detail       string
}

func (e *LoaderError) Error() string {
	if e.LibraryFound {
		return fmt.Sprintf("vulkan: %s (%s)", e.Detail, e.LibraryPath)
	}
	return "vulkan: libvulkan.so.1 was not found; install a Vulkan loader"
}
func (e *LoaderError) Unwrap() error { return gpu.ErrUnsupported }

// ProbeLoader reports whether the standard Linux Vulkan loader is installed.
// This pure-Go skeleton does not bind the loader's entry points, so finding the
// shared object still returns a typed error instead of pretending Vulkan is usable.
func ProbeLoader() error {
	paths := []string{
		"/lib/libvulkan.so.1", "/usr/lib/libvulkan.so.1", "/usr/local/lib/libvulkan.so.1",
		"/lib/x86_64-linux-gnu/libvulkan.so.1", "/usr/lib/x86_64-linux-gnu/libvulkan.so.1",
		"/lib/aarch64-linux-gnu/libvulkan.so.1", "/usr/lib/aarch64-linux-gnu/libvulkan.so.1",
	}
	for _, path := range paths {
		if info, err := os.Stat(filepath.Clean(path)); err == nil && !info.IsDir() {
			return &LoaderError{LibraryFound: true, LibraryPath: path, Detail: "Vulkan instance entry points are not bound by this pure-Go backend"}
		}
	}
	return &LoaderError{Detail: "loader not found"}
}

// Open probes for a usable loader. Until a native pure-Go driver is registered,
// it returns LoaderError rather than constructing a nonfunctional device.
func Open() (*Device, error) {
	err := ProbeLoader()
	if err == nil {
		return nil, errors.New("vulkan: loader probe unexpectedly succeeded without bound entry points")
	}
	return nil, err
}

//go:build !linux

package window

// WaylandInfo reports whether a Wayland compositor is reachable on Linux.
// On non-Linux platforms it always returns false, nil.
func WaylandInfo() (available bool, globals []string) {
	return false, nil
}

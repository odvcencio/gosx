//go:build !(darwin || dragonfly || freebsd || linux || netbsd || openbsd || windows)

package runtimebundle

import "os"

// Platforms without a file lock compile without one; the cache publish is
// still atomic, so concurrent builds only repeat work.
func lockFile(*os.File) error { return nil }

func unlockFile(*os.File) {}

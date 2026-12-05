//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package runtimebundle

import (
	"os"

	"golang.org/x/sys/unix"
)

// lockFile blocks until this process holds an exclusive lock on f. The
// kernel releases it if the process dies.
func lockFile(f *os.File) error {
	for {
		err := unix.Flock(int(f.Fd()), unix.LOCK_EX)
		if err != unix.EINTR {
			return err
		}
	}
}

func unlockFile(f *os.File) { _ = unix.Flock(int(f.Fd()), unix.LOCK_UN) }

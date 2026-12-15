// Package buildinfo reports the revision of the source tree the
// application was built from.
package buildinfo

import "runtime/debug"

// worktreeRevision may be stamped by the linker, for example:
//
//	go build -ldflags "-X <module>/buildinfo.worktreeRevision=<revision>"
//
// It is empty when not stamped. It is only a fallback when no native
// vcs.revision build setting is available.
var worktreeRevision string

// Revision returns the revision of the source tree the application was
// built from.
//
// When the binary carries a native vcs.revision build setting, Revision
// returns that commit, suffixed with "-dirty" if vcs.modified is true.
// Otherwise Revision returns the linker-provided worktreeRevision, which
// may be empty if it was not stamped, in which case Revision returns "".
func Revision() string {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return revision(nil, worktreeRevision)
	}
	return revision(info, worktreeRevision)
}

// revision extracts the revision from info. It returns the native
// vcs.revision setting, suffixed with "-dirty" if vcs.modified is "true".
// If info is nil or carries no vcs.revision, it returns fallback instead.
func revision(info *debug.BuildInfo, fallback string) string {
	if info == nil {
		return fallback
	}
	var rev, modified string
	for _, setting := range info.Settings {
		switch setting.Key {
		case "vcs.revision":
			rev = setting.Value
		case "vcs.modified":
			modified = setting.Value
		}
	}
	if rev == "" {
		return fallback
	}
	if modified == "true" {
		return rev + "-dirty"
	}
	return rev
}

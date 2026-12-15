package buildinfo

import (
	"runtime/debug"
	"testing"
)

func TestRevision(t *testing.T) {
	setting := func(key, value string) debug.BuildSetting {
		return debug.BuildSetting{Key: key, Value: value}
	}
	info := func(settings ...debug.BuildSetting) *debug.BuildInfo {
		return &debug.BuildInfo{Settings: settings}
	}

	tests := []struct {
		name     string
		info     *debug.BuildInfo
		fallback string
		want     string
	}{
		{
			name:     "nil info no fallback",
			info:     nil,
			fallback: "",
			want:     "",
		},
		{
			name:     "nil info uses fallback",
			info:     nil,
			fallback: "fallback",
			want:     "fallback",
		},
		{
			name:     "no revision no fallback",
			info:     info(setting("vcs.modified", "true")),
			fallback: "",
			want:     "",
		},
		{
			name:     "no revision uses fallback",
			info:     info(setting("vcs.modified", "true")),
			fallback: "fallback",
			want:     "fallback",
		},
		{
			name: "missing dirty flag is clean",
			info: info(
				setting("vcs.revision", "abc123"),
			),
			fallback: "fallback",
			want:     "abc123",
		},
		{
			name: "clean",
			info: info(
				setting("vcs.revision", "abc123"),
				setting("vcs.modified", "false"),
			),
			fallback: "fallback",
			want:     "abc123",
		},
		{
			name: "dirty",
			info: info(
				setting("vcs.revision", "abc123"),
				setting("vcs.modified", "true"),
			),
			fallback: "fallback",
			want:     "abc123-dirty",
		},
		{
			name: "settings order does not matter",
			info: info(
				setting("vcs.modified", "true"),
				setting("vcs.revision", "abc123"),
			),
			fallback: "fallback",
			want:     "abc123-dirty",
		},
		{
			name: "unrelated flags ignored",
			info: info(
				setting("vcs.time", "2024-01-01T00:00:00Z"),
				setting("ffoo", "bar"),
				setting("vcs.revision", "abc123"),
				setting("vcs.modified", "false"),
				setting("-tags", "example"),
			),
			fallback: "fallback",
			want:     "abc123",
		},
		{
			name:     "native revision takes precedence over fallback",
			info:     info(setting("vcs.revision", "native")),
			fallback: "fallback",
			want:     "native",
		},
		{
			name: "dirty native revision takes precedence over fallback",
			info: info(
				setting("vcs.revision", "native"),
				setting("vcs.modified", "true"),
			),
			fallback: "fallback",
			want:     "native-dirty",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := revision(tt.info, tt.fallback); got != tt.want {
				t.Errorf("revision(_, %q) = %q, want %q", tt.fallback, got, tt.want)
			}
		})
	}
}

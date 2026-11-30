package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestDesktopAndAssetsHelpWave5(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want string
	}{
		{name: "desktop --help", args: []string{"desktop", "--help"}, want: "gosx desktop"},
		{name: "desktop package --help", args: []string{"desktop", "package", "--help"}, want: "gosx desktop package"},
		{name: "help desktop package", args: []string{"help", "desktop", "package"}, want: "gosx desktop package"},
		{name: "top help", args: []string{"help"}, want: "assets plan|build|execute"},
		{name: "top help desktop", args: []string{"help"}, want: "desktop [dev|package]"},
	}

	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			cmd := exec.Command(os.Args[0], "-test.run=TestMainHelpProcess")
			cmd.Dir = t.TempDir()
			cmd.Env = append(os.Environ(),
				"GOSX_HELP_PROCESS=1",
				"GOSX_HELP_ARGS="+strings.Join(tt.args, "\x1f"),
			)
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("gosx %s failed: %v\nout:\n%s", strings.Join(tt.args, " "), err, string(out))
			}
			if !strings.Contains(string(out), tt.want) {
				t.Fatalf("expected help output to contain %q\nout:\n%s", tt.want, string(out))
			}
		})
	}
}

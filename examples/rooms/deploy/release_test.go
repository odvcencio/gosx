package deploy_test

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func stubBin(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	log := filepath.Join(dir, "calls.log")
	stubs := map[string]string{
		"git": `#!/bin/sh
echo "git $*" >> "$STUB_LOG"
case "$*" in
  *rev-parse*--show-toplevel*) pwd ;;
  *rev-parse*HEAD*) echo abc123 ;;
  *status*) ;;
  *) echo "unexpected git $*" >&2; exit 1 ;;
esac
`,
		"docker": `#!/bin/sh
echo "docker $*" >> "$STUB_LOG"
if [ "$1" = push ]; then
  echo "harbor.draco.quest/orchard/gosx-rooms:git-abc123: digest: sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa size: 1234"
fi
`,
		"kubectl": "#!/bin/sh\necho \"kubectl $*\" >> \"$STUB_LOG\"\n",
	}
	for name, body := range stubs {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return dir, log
}

func runRelease(t *testing.T, bin, log string, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command("bash", append([]string{"release.sh"}, args...)...)
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Dir = wd
	cmd.Env = append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"), "STUB_LOG="+log)
	out, err := cmd.CombinedOutput()
	code := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			t.Fatal(err)
		}
	}
	return string(out), code
}

func calls(t *testing.T, log string) string {
	t.Helper()
	data, err := os.ReadFile(log)
	if os.IsNotExist(err) {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestReleaseRejectsUnknownAndHelpWithoutBuilding(t *testing.T) {
	for _, tc := range []struct {
		args []string
		code int
	}{
		{[]string{"--help"}, 0},
		{[]string{"-h"}, 0},
		{[]string{"--bogus"}, 2},
		{[]string{"-n", "extra"}, 2},
	} {
		bin, log := stubBin(t)
		out, code := runRelease(t, bin, log, tc.args...)
		if code != tc.code {
			t.Errorf("%v: exit = %d, want %d (out: %s)", tc.args, code, tc.code, out)
		}
		if got := calls(t, log); got != "" {
			t.Errorf("%v: invoked tools:\n%s", tc.args, got)
		}
		if !strings.Contains(out, "Usage:") {
			t.Errorf("%v: output lacks usage: %s", tc.args, out)
		}
	}
}

func TestReleaseDryRunBuildsWithoutPushOrApply(t *testing.T) {
	bin, log := stubBin(t)
	out, code := runRelease(t, bin, log, "-n")
	if code != 0 {
		t.Fatalf("-n exit = %d (%s)", code, out)
	}
	got := calls(t, log)
	if !strings.Contains(got, "docker buildx build") {
		t.Fatalf("-n did not build:\n%s", got)
	}
	if strings.Contains(got, "docker push") || strings.Contains(got, "kubectl") {
		t.Fatalf("-n pushed or applied:\n%s", got)
	}
}

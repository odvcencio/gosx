package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"reflect"
	"testing"
)

func TestDevInspectorTags(t *testing.T) {
	for _, tc := range []struct {
		flags string
		on    bool
		want  []string
	}{
		{"", true, []string{"-tags=gosx_devinspector"}},
		{"", false, nil},
		{"-mod=readonly -tags=a,b -tags=b,c", true, []string{"-tags=a,b,c,gosx_devinspector"}},
		{`"-tags=foo bar" -trimpath`, true, []string{"-tags=foo,bar,gosx_devinspector"}},
		{"-tags=gosx_devinspector,other", false, []string{"-tags=other"}},
		{"-tags=gosx_devinspector", false, []string{"-tags="}},
	} {
		if got := devAppTagArgs(tc.flags, tc.on); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("flags=%q Inspector=%v, got %v want %v", tc.flags, tc.on, got, tc.want)
		}
	}
}

func TestDevStudioRefreshesMappedGSX(t *testing.T) {
	dir := t.TempDir()
	gsxPath := filepath.Join(dir, "page.gsx")
	goPath := filepath.Join(dir, "page.go")
	const source = `package app
import (
	"m31labs.dev/gosx"
	m "m31labs.dev/gosx/motion"
)
func Page() gosx.Node {
	p := m.NewProgram("intro")
	p.Spring("spring", 0, m.SpringOptions{Physics: m.Spring{Damping: 15}})
	return <div/>
}
`
	t.Setenv("GOSX_STUDIO_ORIGINS", "1")
	initial, err := compileGSX([]byte(source), gsxPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(initial, "gosx-motion-origin-") || devMappedGSX(dir, []byte(initial)) != gsxPath {
		t.Fatalf("ordinary compile output: %s", initial)
	}
	if err := os.WriteFile(goPath, []byte(initial), 0600); err != nil {
		t.Fatal(err)
	}
	update := strings.Replace(source, "Damping: 15", "Damping: 18", 1)
	if err := os.WriteFile(gsxPath, []byte(update), 0600); err != nil {
		t.Fatal(err)
	}
	listed, err := json.Marshal(map[string]any{"Dir": dir, "GoFiles": []string{"page.go"}})
	if err != nil {
		t.Fatal(err)
	}
	build, err := stageDevStudioBuild(dir, listed, devStudioOverlay{})
	if err != nil {
		t.Fatal(err)
	}
	defer build.cleanup()
	data, err := os.ReadFile(build.overlay)
	if err != nil {
		t.Fatal(err)
	}
	var overlay devStudioOverlay
	if err := json.Unmarshal(data, &overlay); err != nil {
		t.Fatal(err)
	}
	generated, err := os.ReadFile(overlay.Replace[goPath])
	if err != nil || !bytes.Contains(generated, []byte("Damping: 18")) || !bytes.Contains(generated, []byte("gosx-motion-origin-")) || devMappedGSX(dir, generated) != gsxPath {
		t.Fatalf("dev overlay: %v\n%s", err, generated)
	}
	data, err = os.ReadFile(goPath)
	if err != nil || string(data) != initial {
		t.Fatalf("generated source on disk changed: %v", err)
	}
	data, err = os.ReadFile(build.inputs)
	if err != nil {
		t.Fatal(err)
	}
	var hashes map[string]string
	if err := json.Unmarshal(data, &hashes); err != nil {
		t.Fatal(err)
	}
	if hashes[gsxPath] != fmt.Sprintf("%x", sha256.Sum256([]byte(update))) {
		t.Fatalf("dev inputs: %v", hashes)
	}
}

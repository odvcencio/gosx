package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"unicode"

	"m31labs.dev/gosx/internal/studiomotion"
	"m31labs.dev/gosx/transpile"
)

const devInspectorTag = "gosx_devinspector"

func devGoFlags(dir string) string {
	if value, ok := os.LookupEnv("GOFLAGS"); ok {
		return value
	}
	cmd := exec.Command("go", "env", "GOFLAGS")
	cmd.Dir = dir
	out, _ := cmd.Output()
	return strings.TrimSpace(string(out))
}

// GOFLAGS accepts quoted whole arguments. An explicit -tags overrides the
// environment flag, so pass the union of its tags and Inspector's tag.
func devAppTagArgs(goFlags string, inspector bool) []string {
	var tags []string
	seen := map[string]bool{}
	add := func(input string) {
		for _, tag := range strings.FieldsFunc(input, func(r rune) bool { return r == ',' || unicode.IsSpace(r) }) {
			if !seen[tag] && (inspector || tag != devInspectorTag) {
				seen[tag] = true
				tags = append(tags, tag)
			}
		}
	}
	var override bool
	for _, arg := range splitDevGoFlags(goFlags) {
		name, value, _ := strings.Cut(arg, "=")
		if name == "-tags" || name == "--tags" {
			override = true
			add(value)
		}
	}
	if inspector {
		add(devInspectorTag)
	}
	if override || inspector {
		return []string{"-tags=" + strings.Join(tags, ",")}
	}
	return nil
}

func splitDevGoFlags(goFlags string) []string {
	var args []string
	for flags := strings.TrimSpace(goFlags); flags != ""; flags = strings.TrimSpace(flags) {
		var arg string
		if quote := flags[0]; quote == '\'' || quote == '"' {
			end := strings.IndexByte(flags[1:], quote)
			if end < 0 {
				break
			}
			arg, flags = flags[1:end+1], flags[end+2:]
		} else if end := strings.IndexFunc(flags, unicode.IsSpace); end >= 0 {
			arg, flags = flags[:end], flags[end:]
		} else {
			arg, flags = flags, ""
		}
		args = append(args, arg)
	}
	return args
}

type devStudioOverlay struct {
	Replace map[string]string
}

type devStudioBuild struct {
	dir, inputs, overlay string
}

func (b devStudioBuild) cleanup() {
	if b.dir != "" {
		_ = os.RemoveAll(b.dir)
	}
}

// prepareDevStudioBuild indexes the files Go selected using the app's flags.
// A transpiled file with an opted-in source map is regenerated for the dev
// child through a Go overlay, keeping generated files in the project intact.
func prepareDevStudioBuild(dir, goFlags string, flags []string) (devStudioBuild, error) {
	args := append([]string{"list", "-deps", "-e", "-json"}, flags...)
	cmd := exec.Command("go", append(args, ".")...)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		return devStudioBuild{}, err
	}
	overlay := devStudioOverlay{Replace: make(map[string]string)}
	for _, flag := range splitDevGoFlags(goFlags) {
		name, path, ok := strings.Cut(flag, "=")
		if ok && (name == "-overlay" || name == "--overlay") {
			if !filepath.IsAbs(path) {
				path = filepath.Join(dir, path)
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return devStudioBuild{}, err
			}
			if err := json.Unmarshal(data, &overlay); err != nil {
				return devStudioBuild{}, err
			}
		}
	}
	return stageDevStudioBuild(dir, out, overlay)
}

func stageDevStudioBuild(dir string, listed []byte, overlay devStudioOverlay) (devStudioBuild, error) {
	scratch, err := os.MkdirTemp("", "gosx-motion-build-*")
	if err != nil {
		return devStudioBuild{}, err
	}
	build := devStudioBuild{dir: scratch, inputs: filepath.Join(scratch, "inputs.json")}
	success := false
	defer func() {
		if !success {
			build.cleanup()
		}
	}()
	inputs := map[string]string{}
	if overlay.Replace == nil {
		overlay.Replace = make(map[string]string)
	}
	changed := false
	generatedCount := 0
	// Go interprets relative overlay paths against the child working directory.
	for key, replacement := range overlay.Replace {
		if !filepath.IsAbs(key) {
			delete(overlay.Replace, key)
			overlay.Replace[filepath.Join(dir, key)] = replacement
		}
	}
	dec := json.NewDecoder(bytes.NewReader(listed))
	for dec.More() {
		var pkg struct {
			Dir               string
			GoFiles, CgoFiles []string
		}
		if err := dec.Decode(&pkg); err != nil {
			return devStudioBuild{}, err
		}
		if rel, err := filepath.Rel(dir, pkg.Dir); err != nil || !filepath.IsLocal(rel) {
			continue
		}
		for _, name := range append(pkg.GoFiles, pkg.CgoFiles...) {
			file := filepath.Join(pkg.Dir, name)
			read := file
			if replacement, ok := overlay.Replace[file]; ok {
				read = replacement
				if !filepath.IsAbs(read) {
					read = filepath.Join(dir, read)
				}
			}
			src, err := os.ReadFile(read)
			if err != nil {
				return devStudioBuild{}, err
			}
			if !bytes.Contains(src, []byte(studiomotion.Import)) {
				continue
			}
			authored := devMappedGSX(dir, src)
			if authored == "" {
				if read == file {
					inputs[file] = fmt.Sprintf("%x", sha256.Sum256(src))
				}
				continue
			}
			source, err := os.ReadFile(authored)
			if err != nil {
				return devStudioBuild{}, err
			}
			generated, err := transpile.Transpile(source, transpile.Options{SourceFile: authored, StudioOrigins: true})
			if err != nil {
				return devStudioBuild{}, fmt.Errorf("%s: %w", authored, err)
			}
			name := filepath.Join(scratch, fmt.Sprintf("generated-%d.go", generatedCount))
			if err := os.WriteFile(name, []byte(generated), 0600); err != nil {
				return devStudioBuild{}, err
			}
			inputs[authored] = fmt.Sprintf("%x", sha256.Sum256(source))
			overlay.Replace[file] = name
			changed = true
			generatedCount++
		}
	}
	if err := writeDevStudioJSON(build.inputs, inputs); err != nil {
		return devStudioBuild{}, err
	}
	if changed {
		build.overlay = filepath.Join(scratch, "overlay.json")
		if err := writeDevStudioJSON(build.overlay, overlay); err != nil {
			return devStudioBuild{}, err
		}
	}
	success = true
	return build, nil
}

func writeDevStudioJSON(file string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return os.WriteFile(file, data, 0600)
}

func devMappedGSX(dir string, src []byte) string {
	first, _, _ := bytes.Cut(src, []byte{'\n'})
	if path, ok := strings.CutPrefix(string(first), generatedGSXPrefix); ok {
		if quoted, ok := strings.CutSuffix(path, generatedGSXSuffix); ok {
			if authored, err := strconv.Unquote(quoted); err == nil && devStudioAuthoredPath(dir, authored) {
				return authored
			}
		}
		return ""
	}
	// Accept files generated by earlier CLI versions with origin markers.
	var path string
	for _, part := range bytes.Split(src, []byte("/*line ")) {
		marker, _, _ := bytes.Cut(part, []byte{':'})
		authored, _, _, _, ok := studiomotion.DecodeMarker(string(marker))
		if !ok {
			continue
		}
		if !devStudioAuthoredPath(dir, authored) || path != "" && path != authored {
			return ""
		}
		path = authored
	}
	return path
}

func devStudioAuthoredPath(dir, authored string) bool {
	rel, err := filepath.Rel(dir, authored)
	return err == nil && filepath.IsLocal(rel) && filepath.Ext(authored) == ".gsx"
}

package main

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
)

const gosxModuleImportPath = "m31labs.dev/gosx"

func resolveGoSXModuleRoot(projectDir string) (string, error) {
	cmd := exec.Command("go", "list", "-m", "-json", gosxModuleImportPath)
	cmd.Dir = projectDir
	// Inherit the caller's environment, go.work included: the runtime must come
	// from the same GoSX source the app's server is built from.
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("resolve %s module root: %w", gosxModuleImportPath, err)
	}
	var module struct {
		Dir     string
		Replace *struct{ Dir string }
	}
	if err := json.Unmarshal(out, &module); err != nil {
		return "", fmt.Errorf("decode GoSX module: %w", err)
	}
	if module.Replace != nil && module.Replace.Dir != "" {
		module.Dir = module.Replace.Dir
	}
	if module.Dir == "" {
		return "", fmt.Errorf("resolve %s module root: empty result", gosxModuleImportPath)
	}
	return module.Dir, nil
}

func goListDir(projectDir string, importPath string) (string, error) {
	cmd := exec.Command("go", "list", "-f", "{{.Dir}}", importPath)
	cmd.Dir = projectDir
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

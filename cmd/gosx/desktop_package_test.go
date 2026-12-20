package main

import (
	"bytes"
	"errors"
	"strings"
	"testing"
)

func TestDesktopPackageMacOSDryRunWithoutIdentityOrTools(t *testing.T) {
	var output bytes.Buffer
	err := writeMacOSPackageDryRun(&output, desktopPackageFlags{}, func(string) (string, error) {
		return "", errors.New("not installed")
	})
	if err != nil {
		t.Fatal(err)
	}
	text := output.String()
	for _, expected := range []string{"dry-run", "no signing identity", "codesign: unavailable", "signing not attempted"} {
		if !strings.Contains(text, expected) {
			t.Fatalf("dry-run output missing %q: %s", expected, text)
		}
	}
}

func TestDesktopPackageMacOSDryRunValidatesNotaryNeedsIdentity(t *testing.T) {
	var output bytes.Buffer
	err := writeMacOSPackageDryRun(&output, desktopPackageFlags{macOSNotaryProfile: "profile"}, func(string) (string, error) {
		t.Fatal("tool lookup should not run after option validation")
		return "", nil
	})
	if err == nil || !strings.Contains(err.Error(), "requires --macos-sign-identity") {
		t.Fatalf("unexpected validation error: %v", err)
	}
}

func TestDesktopPackageMacOSDryRunListsConfiguredHooks(t *testing.T) {
	var output bytes.Buffer
	err := writeMacOSPackageDryRun(&output, desktopPackageFlags{
		macOSSignIdentity:  "Developer ID Application: Example",
		macOSNotaryProfile: "release-profile",
	}, func(name string) (string, error) {
		return "/tools/" + name, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	text := output.String()
	for _, expected := range []string{"Developer ID Application: Example", "release-profile", "/tools/codesign", "/tools/xcrun"} {
		if !strings.Contains(text, expected) {
			t.Fatalf("dry-run output missing %q: %s", expected, text)
		}
	}
}

package desktop

import (
	"encoding/xml"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckAppInstallerUpdateReportsAvailableVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "app.appinstaller")
	if err := os.WriteFile(path, []byte(appInstallerFixture("1.2.3.4")), 0644); err != nil {
		t.Fatal(err)
	}
	info, err := CheckAppInstallerUpdate(path, "1.2.0.0")
	if err != nil {
		t.Fatal(err)
	}
	if !info.Available || info.AvailableVersion != "1.2.3.4" || info.PackageURI != "https://updates.example.test/app.msix" {
		t.Fatalf("unexpected update info: %#v", info)
	}
}

func TestCheckAppInstallerUpdateReadsHTTPFeed(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.Write([]byte(appInstallerFixture("1.2.3.4")))
	}))
	defer server.Close()
	info, err := CheckAppInstallerUpdate(server.URL, "1.2.3.4")
	if err != nil {
		t.Fatal(err)
	}
	if info.Available {
		t.Fatalf("did not expect equal version to be available: %#v", info)
	}
}

func TestCheckAppInstallerUpdateRejectsWrongFeedFormat(t *testing.T) {
	for _, test := range []struct {
		name         string
		feed         string
		wantXMLCause bool
	}{
		{
			name: "direct-download JSON",
			feed: `{"app":"gosx.test.app","version":"1.2.3.4","download_page":"https://updates.example.test/download"}`,
		},
		{
			name:         "malformed AppInstaller XML",
			feed:         `<AppInstaller><MainPackage`,
			wantXMLCause: true,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "update-feed")
			if err := os.WriteFile(path, []byte(test.feed), 0644); err != nil {
				t.Fatal(err)
			}
			if _, err := CheckAppInstallerUpdate(path, "1.0.0.0"); err == nil {
				t.Fatal("expected feed format error")
			} else {
				if !errors.Is(err, ErrInvalidOptions) {
					t.Errorf("error does not preserve ErrInvalidOptions: %v", err)
				}
				if !strings.Contains(err.Error(), "AppInstaller XML update feed") || !strings.Contains(err.Error(), "CheckSignedUpdate") {
					t.Errorf("error does not explain the expected feed format: %v", err)
				}
				if test.wantXMLCause {
					var syntaxErr *xml.SyntaxError
					if !errors.As(err, &syntaxErr) {
						t.Errorf("error does not preserve XML syntax cause: %v", err)
					}
				}
			}
		})
	}
}

func TestCompareUpdateVersion(t *testing.T) {
	if got, err := compareUpdateVersion("1.2.3.5", "1.2.3.4"); err != nil || got <= 0 {
		t.Fatalf("expected newer version, got %d err=%v", got, err)
	}
	if _, err := compareUpdateVersion("1.2", "1.2.3.4"); err == nil {
		t.Fatal("expected malformed version to fail")
	}
}

func appInstallerFixture(version string) string {
	return `<?xml version="1.0" encoding="utf-8"?>
<AppInstaller xmlns="http://schemas.microsoft.com/appx/appinstaller/2018" Uri="https://updates.example.test/app.appinstaller" Version="` + version + `">
  <MainPackage Name="gosx.test.app" Publisher="CN=GoSX Test" Version="` + version + `" Uri="https://updates.example.test/app.msix" ProcessorArchitecture="x64" />
</AppInstaller>`
}

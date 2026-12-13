package installerhost

import "testing"

func TestValidateDataDirectoryRejectsFilesystemRoot(t *testing.T) {
	installRoot := `C:\Games\Demo`
	if err := validateDataDirectory(`D:\`, installRoot); err == nil {
		t.Fatal("drive root on another volume accepted as player data directory")
	}
	if err := validateDataDirectory(`\\server\share`, installRoot); err == nil {
		t.Fatal("UNC share root accepted as player data directory")
	}
	if err := validateDataDirectory(`D:\Games\DemoData`, installRoot); err != nil {
		t.Fatalf("app-specific data directory on D: rejected: %v", err)
	}
}

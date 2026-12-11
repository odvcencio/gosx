package settings

import "testing"

func TestApplySettingsStoresValidSubmission(t *testing.T) {
	mu.Lock()
	currentSaved = settingsData{SiteName: "GoSX Dashboard", Theme: "light", PageSize: 25}
	mu.Unlock()
	t.Cleanup(func() {
		mu.Lock()
		currentSaved = settingsData{SiteName: "GoSX Dashboard", Theme: "light", PageSize: 25}
		mu.Unlock()
	})
	if err := applySettings(map[string]string{"siteName": " My Site ", "theme": "dark", "pageSize": "50"}); err != nil {
		t.Fatal(err)
	}
	got := savedSettings()
	if got != (settingsData{SiteName: "My Site", Theme: "dark", PageSize: 50}) {
		t.Fatalf("saved = %+v", got)
	}
	if err := applySettings(map[string]string{"siteName": "Bad", "theme": "dark", "pageSize": "5"}); err == nil {
		t.Fatal("invalid page size accepted")
	}
	if savedSettings() != got {
		t.Fatal("invalid submission overwrote saved settings")
	}
}

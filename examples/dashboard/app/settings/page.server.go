package settings

import (
	"errors"
	"log"
	"strconv"
	"strings"
	"sync"

	"m31labs.dev/gosx/action"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/server"
)

// settingsData is the loader's result for the settings form.
type settingsData struct {
	SiteName string
	Theme    string
	PageSize int
}

var (
	mu           sync.Mutex
	currentSaved = settingsData{SiteName: "GoSX Dashboard", Theme: "light", PageSize: 25}
)

func savedSettings() settingsData {
	mu.Lock()
	defer mu.Unlock()
	return currentSaved
}

// applySettings validates one submission and, only when valid, stores it.
func applySettings(form map[string]string) error {
	size, err := strconv.Atoi(strings.TrimSpace(form["pageSize"]))
	name := strings.TrimSpace(form["siteName"])
	theme := form["theme"]
	if name == "" || (theme != "light" && theme != "dark") || err != nil || size < 10 || size > 100 {
		return errors.New("check the site name, theme, and page size (10-100) and try again")
	}
	mu.Lock()
	currentSaved = settingsData{SiteName: name, Theme: theme, PageSize: size}
	mu.Unlock()
	return nil
}

func init() {
	if err := route.RegisterFileModuleHere(route.FileModuleOptions{
		Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
			return savedSettings(), nil
		},
		Metadata: func(ctx *route.RouteContext, page route.FilePage, data any) (server.Metadata, error) {
			return server.Metadata{Title: server.Title{Absolute: "Settings"}}, nil
		},
		Actions: route.FileActions{
			"saveSettings": func(ctx *action.Context) error {
				if err := applySettings(ctx.FormData); err != nil {
					return err
				}
				return ctx.Success("Settings saved.", nil)
			},
		},
	}); err != nil {
		log.Fatal(err)
	}
}

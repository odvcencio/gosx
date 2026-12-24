package editor

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	"m31labs.dev/gosx"
)

func TestNew_Defaults(t *testing.T) {
	ed := New("test-editor", Options{})
	if ed.Name != "test-editor" {
		t.Fatalf("name = %q, want %q", ed.Name, "test-editor")
	}
	if ed.Language != MarkdownPP {
		t.Fatalf("language = %q, want %q", ed.Language, MarkdownPP)
	}
	if ed.Theme != ThemeDark {
		t.Fatalf("theme = %q, want %q", ed.Theme, ThemeDark)
	}
	if ed.Document() == nil {
		t.Fatal("document should be initialized")
	}
}

func TestNew_WithContent(t *testing.T) {
	ed := New("test", Options{Content: "# Hello"})
	if ed.doc.Content() != "# Hello" {
		t.Fatalf("content = %q", ed.doc.Content())
	}
}

func TestNew_DefaultsCloneMutableOptions(t *testing.T) {
	ed := New("test", Options{})

	ed.Options.Keymap["Mod-B"] = CmdItalic
	ed.Options.Toolbar.Items[0].Label = "Changed"
	ed.Options.Panels[0] = PanelHistory

	if DefaultKeymap["Mod-B"] != CmdBold {
		t.Fatal("default keymap should not be mutated by editor options")
	}
	if DefaultToolbar.Items[0].Label != "Bold" {
		t.Fatal("default toolbar should not be mutated by editor options")
	}
	if DefaultPanels[0] != PanelPreview {
		t.Fatal("default panels should not be mutated by editor options")
	}
}

func TestRender_ProducesShell(t *testing.T) {
	ed := New("post-editor", Options{
		Content:  "# Hello",
		Label:    "Post Editor",
		Theme:    ThemeLight,
		ReadOnly: true,
	})

	html := gosx.RenderHTML(ed.Render())

	for _, want := range []string{
		`class="editor-page editor-page-native"`,
		`id="post-editor"`,
		`href="/editor/editor.css"`,
		`src="/editor/mdpp-diagrams.js"`,
		`src="/editor/native-editor.js"`,
		`id="editor-native-form"`,
		`data-editor-native="true"`,
		`data-gosx-enhance="form"`,
		`id="editor-panel-preview"`,
		`class="editor-topbar editor-native-topbar"`,
		`id="editor-title"`,
		`name="title"`,
		`id="editor-toolbar"`,
		`role="toolbar"`,
		`data-command="emoji"`,
		`data-command="scene3d"`,
		`data-command="island"`,
		`data-command="diagram"`,
		`title="Emoji"`,
		`title="Scene3D"`,
		`aria-label="Post Editor"`,
		`id="editor-content"`,
		`id="editor-preview-content"`,
		`id="editor-gallery-grid"`,
		`id="editor-outline-headings"`,
		`id="editor-scratch"`,
		`Read only`,
		`id="editor-word-count">2</strong>`,
		`id="editor-reading-time">1</strong>`,
		`readonly`,
		`# Hello`,
	} {
		if !strings.Contains(html, want) {
			t.Fatalf("rendered html missing %q: %s", want, html)
		}
	}
}

func TestRender_ComputesContentStatsAndStatuses(t *testing.T) {
	ed := New("sync-editor", Options{
		Content: "alpha beta `code` gamma\n\n```go\nfmt.Println(\"ignored\")\n```\ndelta",
		OnSave:  func(doc Document) error { return nil },
		Hub:     nil,
	})

	html := gosx.RenderHTML(ed.Render())

	for _, want := range []string{
		`id="editor-save-status" class="editor-save-status editor-save-status-saved" aria-live="polite">Saved</span>`,
		`id="editor-word-count">4</strong>`,
		`id="editor-reading-time">1</strong>`,
	} {
		if !strings.Contains(html, want) {
			t.Fatalf("rendered html missing %q: %s", want, html)
		}
	}
}

func TestRender_OffersMoodChoices(t *testing.T) {
	choices := []MoodChoice{
		{Key: "quixotic", Label: "Quixotic", Icon: "/moods/quixotic.svg", Anim: "mood-dream"},
		{Key: "calm", Label: "Calm"},
	}
	const offered = `<option value="quixotic" data-icon="/moods/quixotic.svg" data-anim="mood-dream"`
	for _, tc := range []struct {
		name string
		opts Options
		want []string
	}{
		{"chosen", Options{MoodChoices: choices, Mood: "quixotic"}, []string{
			`<select id="editor-mood" name="mood"><option value="">none</option>` + offered + ` selected>Quixotic</option><option value="calm">Calm</option></select>`,
			`<img id="editor-mood-preview" class="editor-mood-preview mood-dream" alt="" src="/moods/quixotic.svg"`,
		}},
		{"from front matter", Options{MoodChoices: choices, Content: "---\nmood: calm\n---\n"}, []string{
			offered + `>Quixotic</option><option value="calm" selected>Calm</option></select>`,
			`<img id="editor-mood-preview" class="editor-mood-preview" alt="" hidden`,
		}},
		{"none", Options{MoodChoices: choices}, []string{`<option value="" selected>none</option>`}},
		{"no longer offered", Options{MoodChoices: choices, Mood: "sleepy"}, []string{
			`<option value="calm">Calm</option><option value="sleepy" selected>sleepy</option></select>`,
		}},
		{"read only", Options{MoodChoices: choices, Mood: "calm", ReadOnly: true}, []string{
			`<select id="editor-mood" name="mood" disabled>`, `</select><input type="hidden" name="mood" value="calm"`,
		}},
		{"free text", Options{Mood: "calm"}, []string{`<input id="editor-mood" name="mood" type="text" value="calm"`}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			html := gosx.RenderHTML(New("post", tc.opts).Render())
			for _, want := range tc.want {
				if !strings.Contains(html, want) {
					t.Errorf("rendered html missing %s in %s", want, html)
				}
			}
		})
	}
}

func TestAssetHandlerServesNativeAssets(t *testing.T) {
	handler := AssetHandler()
	for _, path := range []string{"/editor.css", "/mdpp-diagrams.js", "/native-editor.js", "/collaborative-editor.js", "/code-intelligence.js"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("%s returned %d: %s", path, w.Code, w.Body.String())
		}
		if strings.TrimSpace(w.Body.String()) == "" {
			t.Fatalf("%s returned an empty body", path)
		}
		if strings.HasSuffix(path, ".js") && w.Header().Get("Content-Type") != "application/javascript; charset=utf-8" {
			t.Fatalf("%s content type = %q, want JavaScript", path, w.Header().Get("Content-Type"))
		}
	}
}

func TestAssetHandlerDoesNotExposeTypeScriptAuthorityPaths(t *testing.T) {
	w := httptest.NewRecorder()
	AssetHandler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/native-editor.ts", nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("typed authority returned %d, want 404", w.Code)
	}
}

func TestResolveTheme_BuiltinAndCustom(t *testing.T) {
	dark := ResolveTheme(ThemeDark)
	if dark.RootClass != "gosx-editor--theme-dark" {
		t.Fatalf("dark root class = %q", dark.RootClass)
	}

	custom := ResolveTheme(Theme("Solarized Night"))
	if custom.RootClass != "gosx-editor--theme-solarized-night" {
		t.Fatalf("custom root class = %q", custom.RootClass)
	}
	if custom.ColorScheme != "auto" {
		t.Fatalf("custom color scheme = %q", custom.ColorScheme)
	}
}

func TestAssetHandlerStripPrefixServesEditorScripts(t *testing.T) {
	handler := http.StripPrefix("/editor/", AssetHandler())
	for _, name := range []string{"mdpp-diagrams", "native-editor", "collaborative-editor", "code-intelligence"} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/editor/"+name+".js", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s.js status = %d, want 200", name, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
			t.Fatalf("%s.js Content-Type = %q, want javascript", name, ct)
		}
	}
}

func TestRenderTextareaLeadingNewlineCompensated(t *testing.T) {
	for _, input := range []string{"package main", "\npackage main", "\n\npackage main"} {
		ed := New("code", Options{Surface: SurfaceCode, Content: input})
		html := gosx.RenderHTML(ed.Render())
		idx := strings.Index(html, `id="editor-content"`)
		if idx < 0 {
			t.Fatalf("textarea not rendered for %q", input)
		}
		rest := html[idx:]
		start := strings.Index(rest, ">")
		end := strings.Index(rest, "</textarea>")
		if start < 0 || end < 0 {
			t.Fatalf("unterminated textarea for %q: %s", input, rest[:200])
		}
		got := rest[start+1 : end]
		want := input
		if strings.HasPrefix(input, "\n") {
			want = "\n" + input
		}
		if got != want {
			t.Fatalf("rendered textarea for %q = %q, want compensating %q", input, got, want)
		}
	}
}

func TestResolveThemeNonASCIIUppercase(t *testing.T) {
	def := ResolveTheme(Theme("écru"))
	if def.Label != "Écru" || !utf8.ValidString(def.Label) {
		t.Fatalf("label = %q valid=%v, want Écru", def.Label, utf8.ValidString(def.Label))
	}
}

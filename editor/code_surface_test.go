package editor

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

func TestCodeSurfaceUsesSourceEditingContract(t *testing.T) {
	ed := New("code", Options{
		Surface:        SurfaceCode,
		Title:          "internal/api/api.go",
		Language:       Go,
		Content:        "package api\n",
		FormAction:     "/edit",
		DiagnosticsURL: "/diagnostics",
	})
	html := gosx.RenderHTML(ed.Render())
	for _, want := range []string{
		`editor-surface-code`,
		`data-editor-surface="code"`,
		`data-editor-language="go"`,
		`data-diagnostics-url="/diagnostics"`,
		`internal/api/api.go`,
		`name="content"`,
		`data-code-command="find"`,
		`data-code-command="goto"`,
		`aria-label="Go to line"`,
		`data-code-goto-panel`,
		`data-code-goto="query"`,
		`aria-label="Line and column"`,
		`data-code-goto="go"`,
		`data-code-goto="close"`,
		`aria-label="Close go to line"`,
		`data-code-goto="status" aria-live="polite"`,
		`data-code-command="comment"`,
		`data-code-command="bracket"`,
		`data-code-find="query"`,
		`data-code-find="replacement"`,
		`data-code-find-action="replace-all"`,
	} {
		if !strings.Contains(html, want) {
			t.Fatalf("code surface missing %q in %s", want, html)
		}
	}
	if strings.Contains(html, "Untitled field note") || strings.Contains(html, "Metadata") {
		t.Fatalf("code surface leaked publishing chrome: %s", html)
	}
	for _, forbidden := range []string{"/editor/mdpp-diagrams.js", "/editor/prose-runtime.js", `data-command="bold"`, `data-metadata-action`} {
		if strings.Contains(html, forbidden) {
			t.Fatalf("code surface leaked publishing payload %q: %s", forbidden, html)
		}
	}
	if !strings.Contains(html, `class="editor-native-card editor-panel editor-panel-diagnostics"`) {
		t.Fatalf("diagnostics panel must participate in panel selection: %s", html)
	}
}

func TestMarkdownSurfaceOmitsCodeNavigation(t *testing.T) {
	html := gosx.RenderHTML(New("markdown", Options{Content: "# Note"}).Render())
	if strings.Contains(html, `data-code-command="goto"`) || strings.Contains(html, `data-code-goto-panel`) {
		t.Fatal("Markdown surface must not render code navigation")
	}
}

func TestCodeUnsavedProjection(t *testing.T) {
	for _, tc := range []struct {
		name    string
		options Options
		unsaved bool
		status  string
		class   string
	}{
		{name: "saved by default", options: Options{Surface: SurfaceCode}, status: "Saved", class: "saved"},
		{name: "recovered manual draft", options: Options{Surface: SurfaceCode, Code: &CodeOptions{Unsaved: true}}, unsaved: true, status: "Unsaved", class: "unsaved"},
		{name: "autosave retains its existing status", options: Options{Surface: SurfaceCode, AutoSaveURL: "/autosave", Code: &CodeOptions{Unsaved: true}}, unsaved: true, status: "Saved", class: "saved"},
		{name: "read only", options: Options{Surface: SurfaceCode, ReadOnly: true, Code: &CodeOptions{Unsaved: true}}, unsaved: true, status: "Read only", class: "saved"},
		{name: "publishing ignores code projection", options: Options{Code: &CodeOptions{Unsaved: true}}, status: "Saved", class: "saved"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			html := gosx.RenderHTML(New("editor", tc.options).Render())
			if got := strings.Contains(html, " data-code-unsaved"); got != tc.unsaved {
				t.Fatalf("unsaved attribute = %v, want %v", got, tc.unsaved)
			}
			start := strings.Index(html, `id="editor-save-status"`)
			if start < 0 {
				t.Fatal("missing native save status")
			}
			status := html[start : start+strings.Index(html[start:], "</span>")]
			if !strings.Contains(status, "editor-save-status-"+tc.class) || !strings.HasSuffix(status, ">"+tc.status) {
				t.Fatalf("status = %s, want %s/%s", status, tc.class, tc.status)
			}
		})
	}
}

func TestCodeSurfaceRendersDeclarativeCollaborationBinding(t *testing.T) {
	component := New("code", Options{Surface: SurfaceCode, Content: "x", Collaboration: &Collaboration{HubURL: "/gosx/hub/cells", CapabilityURL: "/api/cells/cell-1/capability", CellID: "cell-1", Path: "main.go", BinarySplices: true}})
	html := gosx.RenderHTML(component.Render())
	for _, want := range []string{"data-collaboration-hub=\"/gosx/hub/cells\"", "data-collaboration-capability-url=\"/api/cells/cell-1/capability\"", "data-collaboration-cell=\"cell-1\"", "data-collaboration-path=\"main.go\"", "data-collaboration-binary-splices", "/editor/collaborative-editor.js"} {
		if !strings.Contains(html, want) {
			t.Fatalf("missing %q in %s", want, html)
		}
	}
}

func TestCollaborationRuntimeProtectsUnacknowledgedLocalInput(t *testing.T) {
	asset, err := embeddedAssets.ReadFile("assets/collaborative-editor.ts")
	if err != nil {
		t.Fatal(err)
	}
	source := string(asset)
	for _, want := range []string{"localDirty = true", "if (localDirty) return", "localDirty = false", "grant.expiresAt", "capability rotation", "minimalSplice", "encodeSplice", "socket.send(encodeSplice(splice))", `message.event === "edit:reject"`, `message.event === "state"`, "applyState", "state.cells.find", "startAnchor", "endAnchor", "isElementAnchor", "gosx:remote-cursor", "gosx:remote-cursor-leave"} {
		if !strings.Contains(source, want) {
			t.Fatalf("collaboration runtime missing %q", want)
		}
	}
}

func TestCodeIntelligenceForwardsHostCapabilityField(t *testing.T) {
	asset, err := embeddedAssets.ReadFile("assets/code-intelligence.ts")
	if err != nil {
		t.Fatal(err)
	}
	source := string(asset)
	for _, want := range []string{`"X-Mercutio-Capability"`, `form.querySelector("[name='capability']")`} {
		if !strings.Contains(source, want) {
			t.Fatalf("server intelligence request missing %q", want)
		}
	}
}

func TestNativeEditorAssetProvidesMultiCursorEditing(t *testing.T) {
	asset, err := embeddedAssets.ReadFile("assets/native-editor.ts")
	if err != nil {
		t.Fatal(err)
	}
	source := string(asset)
	for _, want := range []string{
		`dataset.multiCursorCount`,
		`beforeinput`,
		`deleteContentBackward`,
		`event.key === "ArrowDown"`,
		`event.key === "Escape"`,
	} {
		if !strings.Contains(source, want) {
			t.Fatalf("native editor asset missing %q", want)
		}
	}
}

func TestNativeEditorAssetKeepsBlankAreaClicksInputFree(t *testing.T) {
	asset, err := embeddedAssets.ReadFile("assets/native-editor.ts")
	if err != nil {
		t.Fatal(err)
	}
	source := string(asset)
	start := strings.Index(source, "const focusBlankVisualRow =")
	if start < 0 {
		t.Fatal("native editor asset is missing blank-area click handling")
	}
	end := strings.Index(source[start:], "    const syncScroll =")
	if end < 0 {
		t.Fatal("native editor asset is missing the end of blank-area click handling")
	}
	handler := source[start : start+end]
	for _, forbidden := range []string{
		`textarea.value +=`,
		`textarea.dispatchEvent(new Event("input"`,
	} {
		if strings.Contains(handler, forbidden) {
			t.Fatalf("blank-area click handling must not mutate editor content or emit input: found %q", forbidden)
		}
	}
	for _, want := range []string{
		`textarea.focus()`,
		`textarea.setSelectionRange(textarea.value.length, textarea.value.length)`,
	} {
		if !strings.Contains(handler, want) {
			t.Fatalf("blank-area click handling missing %q", want)
		}
	}
}

func TestNativeSourceTextareaUsesConfigurableAccessibleName(t *testing.T) {
	for _, tc := range []struct {
		name string
		opts Options
		want string
	}{
		{name: "label", opts: Options{Label: "Source code"}, want: "Source code"},
		{name: "title fallback", opts: Options{Title: "main.go"}, want: "main.go"},
		{name: "default", opts: Options{}, want: "Editor"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			html := gosx.RenderHTML(New("editor", tc.opts).Render())
			textareaStart := strings.Index(html, `<textarea id="editor-content"`)
			if textareaStart < 0 {
				t.Fatalf("source textarea missing from %s", html)
			}
			tagEnd := strings.Index(html[textareaStart:], ">")
			if tagEnd < 0 {
				t.Fatalf("source textarea tag is unterminated in %s", html)
			}
			sourceTextarea := html[textareaStart : textareaStart+tagEnd+1]
			if !strings.Contains(sourceTextarea, `aria-label="`+tc.want+`"`) {
				t.Fatalf("source textarea accessible name = %q, want %q", sourceTextarea, tc.want)
			}
		})
	}
}

func TestNativeEditorAssetProvidesCodeEditingChecklist(t *testing.T) {
	asset, err := embeddedAssets.ReadFile("assets/native-editor.ts")
	if err != nil {
		t.Fatal(err)
	}
	source := string(asset)
	for _, want := range []string{
		`toggleLineComment`,
		`goToMatchingBracket`,
		`openFind`,
		`replaceFindMatch`,
		`replaceAllFindMatches`,
		`restoreLocalHistory`,
		`dataset.undoDepth`,
		`dataset.redoDepth`,
		`event.key.toLowerCase() === "f"`,
		`event.key.toLowerCase() === "h"`,
		`event.shiftKey`,
		`dataset.blockSelection`,
		`gosx:highlight-spans`,
		`startUTF16`,
		`startByte`,
	} {
		if !strings.Contains(source, want) {
			t.Fatalf("native editor asset missing %q", want)
		}
	}
}

func TestCodeSurfaceRendersCallerSuppliedHighlightSpans(t *testing.T) {
	component := New("code", Options{
		Surface: SurfaceCode,
		Content: "package main\n",
		Code: &CodeOptions{Language: "go", HighlightSource: "external", Highlights: []HighlightSpan{{
			StartByte: 0, EndByte: 7, StartUTF16: 0, EndUTF16: 7, Capture: "keyword.control",
		}}},
	})
	html := gosx.RenderHTML(component.Render())
	for _, want := range []string{`class="syntax-keyword-control"`, `data-start-byte="0"`, `data-end-byte="7"`, `data-start-utf16="0"`, `data-end-utf16="7"`, `>package</span>`} {
		if !strings.Contains(html, want) {
			t.Fatalf("external highlight contract missing %q in %s", want, html)
		}
	}
}

func TestCodeIntelligenceAssetProvidesStructuralNavigation(t *testing.T) {
	asset, err := embeddedAssets.ReadFile("assets/code-intelligence.ts")
	if err != nil {
		t.Fatal(err)
	}
	source := string(asset)
	for _, want := range []string{
		`event.key === "F12"`,
		`event.altKey && event.shiftKey`,
		`definitionAtCursor`,
		`enclosingTag`,
		`requestServerAnalysis`,
		`"X-CSRF-Token"`,
		`form.querySelector("[name='csrf_token']")`,
		`byteToUTF16Offsets`,
		`lane: "server"`,
		`form[data-code-intelligence-server]`,
		`dataset.codeIntelligenceLane`,
	} {
		if !strings.Contains(source, want) {
			t.Fatalf("code intelligence asset missing %q", want)
		}
	}
}

func TestCodeSurfaceRendersDeclarativeIntelligenceBinding(t *testing.T) {
	component := New("code", Options{
		Surface:  SurfaceCode,
		Language: Go,
		Content:  "package main\n",
		CodeIntelligence: &CodeIntelligence{
			Language:          "go",
			ServerURL:         "/api/analyze",
			WasmExecURL:       "/intelligence/wasm_exec.js",
			RuntimeURL:        "/intelligence/gotreesitter.wasm",
			GrammarURL:        "/intelligence/go.bin",
			HighlightQueryURL: "/intelligence/go-highlights.scm",
			TagsQueryURL:      "/intelligence/go-tags.scm",
		},
	})
	html := gosx.RenderHTML(component.Render())
	for _, want := range []string{
		`data-code-intelligence-language="go"`,
		`data-code-intelligence-server="/api/analyze"`,
		`data-code-intelligence-runtime="/intelligence/gotreesitter.wasm"`,
		`data-code-intelligence-grammar="/intelligence/go.bin"`,
		`data-code-intelligence-highlights="/intelligence/go-highlights.scm"`,
		`data-code-intelligence-tags="/intelligence/go-tags.scm"`,
		`/editor/code-intelligence.js`,
	} {
		if !strings.Contains(html, want) {
			t.Fatalf("missing %q in %s", want, html)
		}
	}
}

func TestCodeSurfaceDefaults(t *testing.T) {
	ed := New("code", Options{Surface: SurfaceCode})
	if ed.Language != PlainText {
		t.Fatalf("language = %q, want %q", ed.Language, PlainText)
	}
	if len(ed.Options.Panels) != len(DefaultCodePanels) {
		t.Fatalf("panels = %#v, want %#v", ed.Options.Panels, DefaultCodePanels)
	}
	if len(ed.Options.Toolbar.Items) != 0 {
		t.Fatalf("code surface must not inherit Markdown toolbar: %#v", ed.Options.Toolbar.Items)
	}
}

func TestCodeOptionsRenderTypedRuntimeContract(t *testing.T) {
	ed := New("code", Options{Surface: SurfaceCode, Code: &CodeOptions{Language: "go", InsertSpaces: true, Gutter: true, ExternalUndo: true}})
	html := gosx.RenderHTML(ed.Render())
	for _, want := range []string{
		`data-editor-language="go"`,
		`data-code-tab-width="4"`,
		`data-code-highlight-source="external"`,
		`data-code-insert-spaces`,
		`data-code-gutter`,
		`data-code-external-undo`,
	} {
		if !strings.Contains(html, want) {
			t.Fatalf("CodeOptions missing %q in %s", want, html)
		}
	}
}

func TestReadOnlyCodeToolbarDisablesMutatingCommands(t *testing.T) {
	ed := New("code", Options{Surface: SurfaceCode, ReadOnly: true, AutoSaveURL: "/save", Content: "x"})
	html := gosx.RenderHTML(ed.Render())
	for _, want := range []string{
		`data-code-command="comment" aria-label="Toggle line comment" disabled`,
		`data-code-find-action="replace" disabled`,
		`data-code-find-action="replace-all" disabled`,
	} {
		if !strings.Contains(html, want) {
			t.Fatalf("read-only toolbar missing %q in %s", want, html)
		}
	}
	for _, want := range []string{`data-code-command="find"`, `data-code-command="goto"`, `data-code-command="bracket"`} {
		if !strings.Contains(html, want) {
			t.Fatalf("read-only toolbar lost navigation %q", want)
		}
	}
}

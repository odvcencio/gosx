package editor

import (
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"

	"m31labs.dev/gosx"
)

func (e *Editor) renderInitialHighlights() gosx.Node {
	if e.Options.Surface != SurfaceCode || e.Options.Code == nil || len(e.Options.Code.Highlights) == 0 {
		return gosx.Fragment()
	}
	source := e.doc.Content()
	spans := append([]HighlightSpan(nil), e.Options.Code.Highlights...)
	sort.SliceStable(spans, func(i, j int) bool {
		if spans[i].StartByte != spans[j].StartByte {
			return spans[i].StartByte < spans[j].StartByte
		}
		return spans[i].EndByte < spans[j].EndByte
	})
	nodes := make([]gosx.Node, 0, len(spans)*2+1)
	cursor := 0
	for _, span := range spans {
		start := max(cursor, min(len(source), span.StartByte))
		end := max(start, min(len(source), span.EndByte))
		if start > cursor {
			nodes = append(nodes, gosx.Text(source[cursor:start]))
		}
		if end > start {
			nodes = append(nodes, gosx.El("span", gosx.Attrs(
				gosx.Attr("class", "syntax-"+highlightCaptureClass(span.Capture)),
				gosx.Attr("data-start-byte", strconv.Itoa(span.StartByte)),
				gosx.Attr("data-end-byte", strconv.Itoa(span.EndByte)),
				gosx.Attr("data-start-utf16", strconv.Itoa(span.StartUTF16)),
				gosx.Attr("data-end-utf16", strconv.Itoa(span.EndUTF16)),
			), gosx.Text(source[start:end])))
		}
		cursor = end
	}
	if cursor < len(source) {
		nodes = append(nodes, gosx.Text(source[cursor:]))
	}
	return gosx.Fragment(nodes...)
}

func highlightCaptureClass(capture string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(capture)) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	if b.Len() == 0 {
		return "plain"
	}
	return b.String()
}

func (e *Editor) renderNativeForm() gosx.Node {
	children := []gosx.Node{
		gosx.El("input", gosx.Attrs(
			gosx.Attr("type", "hidden"),
			gosx.Attr("name", "csrf_token"),
			gosx.Attr("value", e.Options.CSRFToken),
		)),
	}
	children = append(children, e.renderNativePanelRadios()...)
	for _, key := range sortedKeys(e.Options.ExtraFields) {
		children = append(children, gosx.El("input", gosx.Attrs(
			gosx.Attr("type", "hidden"),
			gosx.Attr("name", key),
			gosx.Attr("value", e.Options.ExtraFields[key]),
		)))
	}
	children = append(children, e.renderNativeTopbar(), e.renderNativeBody())

	attrs := gosx.Attrs(
		gosx.Attr("id", "editor-native-form"),
		gosx.Attr("class", "editor-native-form"),
		gosx.Attr("method", "POST"),
		gosx.Attr("action", e.Options.FormAction),
		gosx.Attr("data-editor-native", "true"),
		gosx.Attr("data-gosx-form", "true"),
		gosx.Attr("data-gosx-form-state", "idle"),
		gosx.Attr("data-gosx-enhance", "form"),
		gosx.Attr("data-gosx-enhance-layer", "bootstrap"),
		gosx.Attr("data-gosx-fallback", "native-form"),
		gosx.Attr("data-gosx-loading", e.Options.LoadingText),
	)
	attrs = appendStringAttr(attrs, "data-autosave-url", e.Options.AutoSaveURL)
	attrs = appendStringAttr(attrs, "data-preview-url", e.Options.PreviewURL)
	attrs = appendStringAttr(attrs, "data-diagnostics-url", e.Options.DiagnosticsURL)
	attrs = appendStringAttr(attrs, "data-upload-url", e.Options.UploadURL)
	attrs = appendStringAttr(attrs, "data-images-url", e.Options.ImagesURL)
	attrs = appendStringAttr(attrs, "data-editor-surface", string(e.Options.Surface))
	attrs = appendStringAttr(attrs, "data-editor-language", string(e.Options.Language))
	if e.Options.ReadOnly {
		attrs = append(attrs, gosx.BoolAttr("data-readonly"))
	}
	if collaboration := e.Options.Collaboration; collaboration != nil {
		attrs = appendStringAttr(attrs, "data-collaboration-hub", collaboration.HubURL)
		attrs = appendStringAttr(attrs, "data-collaboration-capability-url", collaboration.CapabilityURL)
		attrs = appendStringAttr(attrs, "data-collaboration-cell", collaboration.CellID)
		attrs = appendStringAttr(attrs, "data-collaboration-path", collaboration.Path)
		attrs = appendStringAttr(attrs, "data-collaboration-edit-event", defaultCollaborationEvent(collaboration.EditEvent, "edit"))
		attrs = appendStringAttr(attrs, "data-collaboration-update-event", defaultCollaborationEvent(collaboration.UpdateEvent, "cell:update"))
		attrs = appendStringAttr(attrs, "data-collaboration-cursor-event", defaultCollaborationEvent(collaboration.CursorEvent, "presence:cursor"))
		attrs = appendStringAttr(attrs, "data-collaboration-focus-event", defaultCollaborationEvent(collaboration.FocusEvent, "presence:focus"))
		if collaboration.BinarySplices {
			attrs = appendStringAttr(attrs, "data-collaboration-binary-splices", "true")
		}
	}
	if intelligence := e.Options.CodeIntelligence; intelligence != nil {
		attrs = appendStringAttr(attrs, "data-code-intelligence-language", fallback(intelligence.Language, string(e.Options.Language)))
		attrs = appendStringAttr(attrs, "data-code-intelligence-server", intelligence.ServerURL)
		attrs = appendStringAttr(attrs, "data-code-intelligence-wasm-exec", intelligence.WasmExecURL)
		attrs = appendStringAttr(attrs, "data-code-intelligence-runtime", intelligence.RuntimeURL)
		attrs = appendStringAttr(attrs, "data-code-intelligence-grammar", intelligence.GrammarURL)
		attrs = appendStringAttr(attrs, "data-code-intelligence-highlights", intelligence.HighlightQueryURL)
		attrs = appendStringAttr(attrs, "data-code-intelligence-tags", intelligence.TagsQueryURL)
	}
	if code := e.Options.Code; e.Options.Surface == SurfaceCode && code != nil {
		attrs = append(attrs,
			gosx.Attr("data-code-tab-width", strconv.Itoa(code.TabWidth)),
			gosx.Attr("data-code-highlight-source", code.HighlightSource),
		)
		if code.InsertSpaces {
			attrs = append(attrs, gosx.BoolAttr("data-code-insert-spaces"))
		}
		if code.Gutter {
			attrs = append(attrs, gosx.BoolAttr("data-code-gutter"))
		}
		if code.ExternalUndo {
			attrs = append(attrs, gosx.BoolAttr("data-code-external-undo"))
		}
		if code.Unsaved {
			attrs = append(attrs, gosx.BoolAttr("data-code-unsaved"))
		}
	}

	return gosx.El("form", attrs, gosx.Fragment(children...))
}

func defaultCollaborationEvent(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}

func (e *Editor) renderNativePanelRadios() []gosx.Node {
	nodes := []gosx.Node{
		gosx.El("input", gosx.Attrs(
			gosx.Attr("id", "editor-panel-none"),
			gosx.Attr("class", "editor-panel-radio"),
			gosx.Attr("type", "radio"),
			gosx.Attr("name", "editor_panel"),
			gosx.Attr("value", ""),
		)),
	}
	active := PanelPreview
	if len(e.Options.Panels) > 0 {
		active = e.Options.Panels[0]
	}
	for _, panel := range e.Options.Panels {
		attrs := gosx.Attrs(
			gosx.Attr("id", nativePanelRadioID(panel)),
			gosx.Attr("class", "editor-panel-radio"),
			gosx.Attr("type", "radio"),
			gosx.Attr("name", "editor_panel"),
			gosx.Attr("value", string(panel)),
		)
		if panel == active {
			attrs = append(attrs, gosx.BoolAttr("checked"))
		}
		nodes = append(nodes, gosx.El("input", attrs))
	}
	return nodes
}

func (e *Editor) renderNativeTopbar() gosx.Node {
	if e.Options.Surface == SurfaceCode {
		return e.renderNativeCodeTopbar()
	}
	return gosx.El(
		"header",
		gosx.Attrs(gosx.Attr("class", "editor-topbar editor-native-topbar")),
		gosx.El(
			"a",
			gosx.Attrs(
				gosx.Attr("class", "editor-topbar-back"),
				gosx.Attr("href", e.Options.BackHref),
			),
			gosx.Text("Back"),
		),
		gosx.El(
			"label",
			gosx.Attrs(gosx.Attr("class", "editor-title-field")),
			gosx.El("span", gosx.Attrs(gosx.Attr("class", "editor-field-label")), gosx.Text("Title")),
			gosx.El("input", e.nativeInputAttrs("editor-title", "title", "text", "Untitled field note", e.titleValue(), true)),
		),
		gosx.El(
			"nav",
			gosx.Attrs(
				gosx.Attr("class", "editor-segments"),
				gosx.Attr("aria-label", "Editor panels"),
			),
			gosx.Fragment(e.renderNativePanelSegments()...),
		),
		gosx.El(
			"div",
			gosx.Attrs(gosx.Attr("class", "editor-actions editor-native-actions")),
			gosx.El(
				"span",
				gosx.Attrs(
					gosx.Attr("id", "editor-save-status"),
					gosx.Attr("class", "editor-save-status editor-save-status-saved"),
					gosx.Attr("aria-live", "polite"),
				),
				gosx.Text(e.saveStatusText()),
			),
			gosx.Fragment(e.renderNativeFormButtons(e.Options.Buttons)...),
		),
	)
}

func (e *Editor) renderNativeCodeTopbar() gosx.Node {
	return gosx.El(
		"header",
		gosx.Attrs(gosx.Attr("class", "editor-topbar editor-native-topbar editor-code-topbar")),
		gosx.El("div", gosx.Attrs(gosx.Attr("class", "editor-code-identity")),
			gosx.El("strong", gosx.Attrs(gosx.Attr("class", "editor-code-path")), gosx.Text(e.titleValue())),
			gosx.El("span", gosx.Attrs(gosx.Attr("class", "editor-code-language")), gosx.Text(string(e.Options.Language))),
		),
		gosx.El("nav", gosx.Attrs(gosx.Attr("class", "editor-segments"), gosx.Attr("aria-label", "Editor panels")), gosx.Fragment(e.renderNativePanelSegments()...)),
		gosx.El("div", gosx.Attrs(gosx.Attr("class", "editor-actions editor-native-actions")),
			gosx.El("span", gosx.Attrs(gosx.Attr("id", "editor-save-status"), gosx.Attr("class", "editor-save-status editor-save-status-"+e.saveStatusClass()), gosx.Attr("aria-live", "polite")), gosx.Text(e.saveStatusText())),
			gosx.Fragment(e.renderNativeFormButtons(e.Options.Buttons)...),
		),
	)
}

func (e *Editor) renderNativePanelSegments() []gosx.Node {
	nodes := make([]gosx.Node, 0, len(e.Options.Panels))
	for _, panel := range e.Options.Panels {
		nodes = append(nodes, gosx.El(
			"label",
			gosx.Attrs(
				gosx.Attr("class", "editor-segment editor-segment-"+string(panel)),
				gosx.Attr("for", nativePanelRadioID(panel)),
			),
			gosx.Text(panelTitle(panel)),
		))
	}
	return nodes
}

func (e *Editor) renderNativeBody() gosx.Node {
	sourceAttrs := e.nativeTextareaAttrs("editor-content", "content", "editor-source", e.Options.Placeholder, 0)
	sourceAttrs = append(sourceAttrs, gosx.Attr("aria-label", e.ariaLabel()))

	return gosx.El(
		"section",
		gosx.Attrs(
			gosx.Attr("class", "editor-native-body"),
			gosx.Attr("aria-label", e.ariaLabel()),
		),
		gosx.El(
			"div",
			gosx.Attrs(gosx.Attr("class", "editor-native-main")),
			e.renderNativeToolbar(),
			gosx.El(
				"div",
				gosx.Attrs(gosx.Attr("class", "editor-source-shell")),
				gosx.El("div", gosx.Attrs(
					gosx.Attr("class", "editor-line-numbers"),
					gosx.Attr("id", "editor-line-numbers"),
					gosx.Attr("aria-hidden", "true"),
				)),
				gosx.El(
					"pre",
					gosx.Attrs(
						gosx.Attr("class", "editor-highlight-layer"),
						gosx.Attr("aria-hidden", "true"),
					),
					gosx.El("code", gosx.Attrs(gosx.Attr("id", "editor-highlight-content")), e.renderInitialHighlights()),
				),
				gosx.El(
					"textarea",
					sourceAttrs,
					gosx.Text(textareaContent(e.doc.Content())),
				),
			),
		),
		gosx.El(
			"aside",
			gosx.Attrs(
				gosx.Attr("class", "editor-native-sidebar"),
				gosx.Attr("aria-label", "Post settings"),
			),
			gosx.Fragment(e.renderNativePanels()...),
		),
	)
}

func (e *Editor) renderNativeToolbar() gosx.Node {
	if e.Options.Surface == SurfaceCode {
		return gosx.El("div", gosx.Attrs(
			gosx.Attr("class", "editor-toolbar editor-code-toolbar"),
			gosx.Attr("id", "editor-toolbar"),
			gosx.Attr("role", "toolbar"),
			gosx.Attr("aria-label", "Code editing"),
		),
			gosx.El("button", gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-command", "find"), gosx.Attr("aria-label", "Find and replace")), gosx.Text("Find")),
			gosx.El("button", gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-command", "goto"), gosx.Attr("aria-label", "Go to line")), gosx.Text("Go to line")),
			gosx.El("button", append(gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-command", "comment"), gosx.Attr("aria-label", "Toggle line comment")), e.readOnlyDisabledAttr()...), gosx.Text("Comment")),
			gosx.El("button", gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-command", "bracket"), gosx.Attr("aria-label", "Go to matching bracket")), gosx.Text("Bracket")),
			gosx.El("div", gosx.Attrs(gosx.Attr("class", "editor-code-goto"), gosx.BoolAttr("data-code-goto-panel"), gosx.Attr("role", "group"), gosx.Attr("aria-label", "Go to line"), gosx.BoolAttr("hidden")),
				gosx.El("input", gosx.Attrs(gosx.Attr("type", "text"), gosx.Attr("data-code-goto", "query"), gosx.Attr("aria-label", "Line and column"), gosx.Attr("placeholder", "line:column"), gosx.Attr("autocomplete", "off"), gosx.Attr("spellcheck", "false"))),
				gosx.El("button", gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-goto", "go")), gosx.Text("Go")),
				gosx.El("button", gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-goto", "close"), gosx.Attr("aria-label", "Close go to line")), gosx.Text("×")),
				gosx.El("span", gosx.Attrs(gosx.Attr("data-code-goto", "status"), gosx.Attr("aria-live", "polite"))),
			),
			gosx.El("div", gosx.Attrs(gosx.Attr("class", "editor-code-find"), gosx.Attr("role", "search"), gosx.BoolAttr("hidden")),
				gosx.El("input", gosx.Attrs(gosx.Attr("type", "search"), gosx.Attr("data-code-find", "query"), gosx.Attr("aria-label", "Find"), gosx.Attr("placeholder", "Find"), gosx.Attr("autocomplete", "off"))),
				gosx.El("input", gosx.Attrs(gosx.Attr("type", "text"), gosx.Attr("data-code-find", "replacement"), gosx.Attr("aria-label", "Replace"), gosx.Attr("placeholder", "Replace"), gosx.Attr("autocomplete", "off"))),
				gosx.El("span", gosx.Attrs(gosx.Attr("class", "editor-code-find-status"), gosx.Attr("aria-live", "polite")), gosx.Text("0 / 0")),
				gosx.El("button", gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-find-action", "previous"), gosx.Attr("aria-label", "Previous match")), gosx.Text("↑")),
				gosx.El("button", gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-find-action", "next"), gosx.Attr("aria-label", "Next match")), gosx.Text("↓")),
				gosx.El("button", append(gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-find-action", "replace")), e.readOnlyDisabledAttr()...), gosx.Text("Replace")),
				gosx.El("button", append(gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-find-action", "replace-all")), e.readOnlyDisabledAttr()...), gosx.Text("All")),
				gosx.El("button", gosx.Attrs(gosx.Attr("type", "button"), gosx.Attr("data-code-find-action", "close"), gosx.Attr("aria-label", "Close find and replace")), gosx.Text("×")),
			),
		)
	}
	groups := [][]Command{
		{CmdBold, CmdItalic, CmdStrike, CmdCode, CmdLink, CmdImage, CmdEmoji},
		{CmdH1, CmdH2, CmdH3},
		{CmdList, CmdOrderedList, CmdTaskList, CmdBlockquote},
		{CmdNote, CmdWarning, CmdMath, CmdFootnote, CmdHR},
		{CmdScene3D, CmdIsland, CmdDiagram},
	}
	children := make([]gosx.Node, 0, len(groups)*2)
	for _, group := range groups {
		items := e.toolbarItems(group)
		if len(items) == 0 {
			continue
		}
		if len(children) > 0 {
			children = append(children, gosx.El("div", gosx.Attrs(gosx.Attr("class", "toolbar-sep"))))
		}
		children = append(children, gosx.El(
			"div",
			gosx.Attrs(gosx.Attr("class", nativeToolbarGroupClass(group))),
			gosx.Fragment(e.renderToolbarButtons(items)...),
		))
	}
	return gosx.El(
		"div",
		gosx.Attrs(
			gosx.Attr("class", "editor-toolbar"),
			gosx.Attr("id", "editor-toolbar"),
			gosx.Attr("role", "toolbar"),
			gosx.Attr("aria-label", "Formatting"),
		),
		gosx.Fragment(children...),
	)
}

func (e *Editor) renderNativePanels() []gosx.Node {
	nodes := make([]gosx.Node, 0, len(e.Options.Panels)+1)
	for _, panel := range e.Options.Panels {
		switch panel {
		case PanelPreview:
			nodes = append(nodes, e.renderNativePreviewPanel())
		case PanelMetadata:
			nodes = append(nodes, e.renderNativeMetadataPanel())
		case PanelImages:
			nodes = append(nodes, e.renderNativeImagesPanel())
		case PanelOutline:
			nodes = append(nodes, e.renderNativeOutlinePanel())
		case PanelDiagnostics:
			nodes = append(nodes, e.renderNativeDiagnosticsPanel())
		case PanelScratch:
			nodes = append(nodes, e.renderNativeScratchPanel())
		case PanelHistory:
			nodes = append(nodes, e.renderNativeHistoryPanel())
		}
	}
	return nodes
}

func (e *Editor) renderNativeDiagnosticsPanel() gosx.Node {
	return gosx.El("section", gosx.Attrs(
		gosx.Attr("class", "editor-native-card editor-panel editor-panel-diagnostics"),
		gosx.Attr("data-editor-panel", string(PanelDiagnostics)),
	),
		gosx.El("h2", gosx.Text("Diagnostics")),
		gosx.El("div", gosx.Attrs(gosx.Attr("id", "editor-diagnostics"), gosx.Attr("aria-live", "polite")), gosx.Text("No diagnostics.")),
	)
}

func (e *Editor) renderNativePreviewPanel() gosx.Node {
	content := []gosx.Node{}
	switch {
	case strings.TrimSpace(e.Options.InitialPreviewHTML) != "":
		content = append(content, gosx.RawHTML(e.Options.InitialPreviewHTML))
	case strings.TrimSpace(e.doc.Content()) == "":
		content = append(content, gosx.El("p", gosx.Attrs(gosx.Attr("class", "editor-preview-empty")), gosx.Text(fallback(e.Options.InitialPreviewPlaceholder, "No content yet."))))
	default:
		content = append(content, gosx.El("p", gosx.Attrs(gosx.Attr("class", "editor-preview-empty")), gosx.Text(fallback(e.Options.InitialPreviewPlaceholder, "Preview updates after the next edit."))))
	}
	return gosx.El(
		"section",
		gosx.Attrs(gosx.Attr("class", "editor-native-card editor-panel editor-panel-preview")),
		gosx.El(
			"div",
			gosx.Attrs(gosx.Attr("class", "editor-native-heading-row")),
			gosx.El("h2", nil, gosx.Text("Preview")),
			gosx.El(
				"span",
				gosx.Attrs(gosx.Attr("class", "meta-status-badge meta-status-"+string(e.Options.Status))),
				gosx.Text(string(e.Options.Status)),
			),
		),
		gosx.El(
			"div",
			gosx.Attrs(
				gosx.Attr("class", "editor-preview-content"),
				gosx.Attr("id", "editor-preview-content"),
			),
			gosx.Fragment(content...),
		),
	)
}

func (e *Editor) renderNativeMetadataPanel() gosx.Node {
	return gosx.El(
		"section",
		gosx.Attrs(gosx.Attr("class", "editor-native-card editor-panel editor-panel-metadata")),
		gosx.El("h2", nil, gosx.Text("Metadata")),
		e.renderNativeStats(),
		e.renderNativeLabelInput("Slug", "slug", "text", e.Options.Slug, "optional-slug"),
		e.renderNativeLabelTextarea("Excerpt", "excerpt", e.Options.Excerpt, "Brief description...", 4),
		e.renderNativeLabelInput("Tags", "tags", "text", e.Options.Tags, "tools, notes"),
		e.renderNativeLabelInput("Cover image", "cover_image", "url", e.Options.CoverImage, "https://..."),
		e.renderNativeMoodField(),
		e.renderNativeLabelInput("Music", "music", "url", e.Options.Music, "https://youtube.com/watch?v=..."),
		e.renderNativeLabelInput("Publish at", "publish_at", "datetime-local", e.Options.PublishAt, ""),
		gosx.El(
			"div",
			gosx.Attrs(gosx.Attr("class", "editor-native-button-row")),
			gosx.Fragment(e.renderNativeFormButtons(e.Options.ScheduleButtons)...),
		),
	)
}

func (e *Editor) renderNativeStats() gosx.Node {
	words := e.wordCount()
	minutes := e.readingTime()
	return gosx.El(
		"div",
		gosx.Attrs(
			gosx.Attr("class", "editor-meta-stats"),
			gosx.Attr("aria-label", "Document statistics"),
		),
		gosx.El(
			"span",
			gosx.Attrs(gosx.Attr("class", "editor-meta-stat")),
			gosx.El("strong", gosx.Attrs(gosx.Attr("id", "editor-word-count")), gosx.Text(fmt.Sprintf("%d", words))),
			gosx.El("span", gosx.Attrs(gosx.Attr("id", "editor-word-label")), gosx.Text(wordLabel(words))),
		),
		gosx.El(
			"span",
			gosx.Attrs(gosx.Attr("class", "editor-meta-stat")),
			gosx.El("strong", gosx.Attrs(gosx.Attr("id", "editor-reading-time")), gosx.Text(fmt.Sprintf("%d", minutes))),
			gosx.El("span", gosx.Attrs(gosx.Attr("id", "editor-reading-label")), gosx.Text("min read")),
		),
	)
}

func (e *Editor) renderNativeImagesPanel() gosx.Node {
	uploadAttrs := gosx.Attrs(
		gosx.Attr("type", "button"),
		gosx.Attr("class", "editor-button editor-button-secondary editor-upload-button"),
		gosx.Attr("data-command", string(CmdImage)),
	)
	if e.Options.ReadOnly {
		uploadAttrs = append(uploadAttrs, gosx.BoolAttr("disabled"))
	}
	return gosx.El(
		"section",
		gosx.Attrs(gosx.Attr("class", "editor-native-card editor-panel editor-panel-images")),
		gosx.El(
			"div",
			gosx.Attrs(gosx.Attr("class", "editor-native-heading-row")),
			gosx.El("h2", nil, gosx.Text("Images")),
			gosx.El(
				"button",
				uploadAttrs,
				gosx.Text("Upload"),
			),
		),
		gosx.El(
			"div",
			gosx.Attrs(
				gosx.Attr("id", "editor-gallery-grid"),
				gosx.Attr("class", "editor-gallery-grid"),
			),
			gosx.El("p", gosx.Attrs(gosx.Attr("class", "editor-preview-empty")), gosx.Text("Open this panel to load uploaded images.")),
		),
	)
}

func (e *Editor) renderNativeOutlinePanel() gosx.Node {
	return gosx.El(
		"section",
		gosx.Attrs(gosx.Attr("class", "editor-native-card editor-panel editor-panel-outline")),
		gosx.El("h2", nil, gosx.Text("Outline")),
		gosx.El(
			"nav",
			gosx.Attrs(
				gosx.Attr("id", "editor-outline-headings"),
				gosx.Attr("class", "editor-outline-headings"),
				gosx.Attr("aria-label", "Document outline"),
			),
			gosx.El("p", gosx.Attrs(gosx.Attr("class", "editor-preview-empty")), gosx.Text("Start writing to see your outline.")),
		),
	)
}

func (e *Editor) renderNativeScratchPanel() gosx.Node {
	return gosx.El(
		"section",
		gosx.Attrs(gosx.Attr("class", "editor-native-card editor-panel editor-panel-scratch")),
		gosx.El("h2", nil, gosx.Text("Scratch")),
		e.renderNativeLabelTextarea("Private notes", "scratch", e.Options.Scratch, "Notes, links, ideas...", 12),
	)
}

func (e *Editor) renderNativeHistoryPanel() gosx.Node {
	return gosx.El(
		"section",
		gosx.Attrs(gosx.Attr("class", "editor-native-card editor-panel editor-panel-history")),
		gosx.El("h2", nil, gosx.Text("History")),
		gosx.El("p", gosx.Attrs(gosx.Attr("class", "editor-preview-empty")), gosx.Text("History starts after the first save.")),
	)
}

func (e *Editor) renderNativeLabelInput(label, name, typ, value, placeholder string) gosx.Node {
	return gosx.El(
		"label",
		nil,
		gosx.El("span", nil, gosx.Text(label)),
		gosx.El("input", e.nativeInputAttrs("editor-"+name, name, typ, placeholder, value, false)),
	)
}

// renderNativeMoodField offers Options.MoodChoices in a dropdown. Without
// choices the mood is free text.
func (e *Editor) renderNativeMoodField() gosx.Node {
	if len(e.Options.MoodChoices) == 0 {
		return e.renderNativeLabelInput("Mood", "mood", "text", e.Options.Mood, "caffeinated")
	}
	choices := append([]MoodChoice{{Label: "none"}}, e.Options.MoodChoices...)
	current := slices.IndexFunc(choices, func(c MoodChoice) bool { return c.Key == e.Options.Mood })
	if current < 0 {
		// Saving the post must not drop a mood that is no longer offered.
		current = len(choices)
		choices = append(choices, MoodChoice{Key: e.Options.Mood})
	}

	options := make([]gosx.Node, len(choices))
	for i, choice := range choices {
		attrs := gosx.Attrs(gosx.Attr("value", choice.Key))
		attrs = appendStringAttr(attrs, "data-icon", choice.Icon)
		attrs = appendStringAttr(attrs, "data-anim", choice.Anim)
		if i == current {
			attrs = append(attrs, gosx.BoolAttr("selected"))
		}
		options[i] = gosx.El("option", attrs, gosx.Text(fallback(choice.Label, choice.Key)))
	}

	// native-editor.ts updates the preview when the choice changes.
	preview := gosx.Attrs(
		gosx.Attr("id", "editor-mood-preview"),
		gosx.Attr("class", strings.TrimSpace("editor-mood-preview "+choices[current].Anim)),
		gosx.Attr("alt", ""),
	)
	if icon := choices[current].Icon; icon != "" {
		preview = append(preview, gosx.Attr("src", icon))
	} else {
		preview = append(preview, gosx.BoolAttr("hidden"))
	}
	// A form does not send a disabled dropdown, and there is no read-only one.
	sent := gosx.Text("")
	if e.Options.ReadOnly {
		sent = gosx.El("input", gosx.Attrs(gosx.Attr("type", "hidden"), gosx.Attr("name", "mood"), gosx.Attr("value", e.Options.Mood)))
	}
	return gosx.El(
		"label",
		nil,
		gosx.El("span", nil, gosx.Text("Mood")),
		gosx.El(
			"select",
			append(gosx.Attrs(gosx.Attr("id", "editor-mood"), gosx.Attr("name", "mood")), e.readOnlyDisabledAttr()...),
			gosx.Fragment(options...),
		),
		sent,
		gosx.El("img", preview),
	)
}

func (e *Editor) renderNativeLabelTextarea(label, name, value, placeholder string, rows int) gosx.Node {
	return gosx.El(
		"label",
		nil,
		gosx.El("span", nil, gosx.Text(label)),
		gosx.El("textarea", e.nativeTextareaAttrs("editor-"+name, name, "", placeholder, rows), gosx.Text(textareaContent(value))),
	)
}

func (e *Editor) nativeInputAttrs(id, name, typ, placeholder, value string, required bool) gosx.AttrList {
	attrs := gosx.Attrs(
		gosx.Attr("id", id),
		gosx.Attr("name", name),
		gosx.Attr("type", typ),
		gosx.Attr("value", value),
	)
	attrs = appendStringAttr(attrs, "placeholder", placeholder)
	if required {
		attrs = append(attrs, gosx.BoolAttr("required"))
	}
	if e.Options.ReadOnly {
		attrs = append(attrs, gosx.BoolAttr("readonly"))
	}
	return attrs
}

func (e *Editor) nativeTextareaAttrs(id, name, className, placeholder string, rows int) gosx.AttrList {
	attrs := gosx.Attrs(
		gosx.Attr("id", id),
		gosx.Attr("name", name),
		gosx.Attr("wrap", "soft"),
		gosx.Attr("spellcheck", "false"),
		gosx.Attr("autocomplete", "off"),
		gosx.Attr("autocorrect", "off"),
		gosx.Attr("autocapitalize", "off"),
	)
	attrs = appendStringAttr(attrs, "class", className)
	attrs = appendStringAttr(attrs, "placeholder", placeholder)
	if rows > 0 {
		attrs = append(attrs, gosx.Attr("rows", fmt.Sprintf("%d", rows)))
	}
	if e.Options.ReadOnly {
		attrs = append(attrs, gosx.BoolAttr("readonly"))
	}
	return attrs
}

func (e *Editor) renderNativeFormButtons(buttons []FormButton) []gosx.Node {
	nodes := make([]gosx.Node, 0, len(buttons))
	for _, button := range buttons {
		if strings.TrimSpace(button.Label) == "" {
			continue
		}
		className := fallback(button.Class, "editor-button editor-button-secondary")
		attrs := gosx.Attrs(
			gosx.Attr("type", "submit"),
			gosx.Attr("class", className),
		)
		attrs = appendStringAttr(attrs, "name", button.Name)
		attrs = appendStringAttr(attrs, "value", button.Value)
		if e.Options.ReadOnly {
			attrs = append(attrs, gosx.BoolAttr("disabled"))
		}
		nodes = append(nodes, gosx.El("button", attrs, gosx.Text(button.Label)))
	}
	return nodes
}

// textareaContent compensates for the HTML parser consuming the first
// newline immediately after a <textarea> start tag.
func textareaContent(value string) string {
	if strings.HasPrefix(value, "\n") || strings.HasPrefix(value, "\r\n") {
		return "\n" + value
	}
	return value
}

func (e *Editor) readOnlyDisabledAttr() gosx.AttrList {
	if e.Options.ReadOnly {
		return gosx.Attrs(gosx.BoolAttr("disabled"))
	}
	return nil
}

func appendStringAttr(attrs gosx.AttrList, name, value string) gosx.AttrList {
	if strings.TrimSpace(value) == "" {
		return attrs
	}
	return append(attrs, gosx.Attr(name, value))
}

func nativePanelRadioID(panel Panel) string {
	return "editor-panel-" + string(panel)
}

func nativeToolbarGroupClass(commands []Command) string {
	for _, command := range commands {
		switch command {
		case CmdNote, CmdWarning, CmdMath, CmdFootnote, CmdHR, CmdScene3D, CmdIsland, CmdDiagram:
			return "toolbar-group toolbar-mdpp"
		}
	}
	return "toolbar-group"
}

func wordLabel(words int) string {
	if words == 1 {
		return "word"
	}
	return "words"
}

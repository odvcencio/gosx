package editor

import (
	"regexp"
	"sort"
	"strings"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/editor/textmodel"
)

// Editor is the component descriptor returned by New.
type Editor struct {
	Name     string
	Language Lang
	Theme    Theme
	Options  Options
	doc      Document
}

// New creates an editor component with the given options.
func New(name string, opts Options) *Editor {
	if opts.Surface != SurfaceCode {
		opts.applyFrontMatter()
	}
	opts.defaults()

	var doc Document = textmodel.NewDocument(opts.Content)

	return &Editor{
		Name:     name,
		Language: opts.Language,
		Theme:    opts.Theme,
		Options:  opts,
		doc:      doc,
	}
}

// Document returns the editor's active document implementation.
func (e *Editor) Document() Document {
	if e == nil {
		return nil
	}
	return e.doc
}

// Render returns the server-rendered editor shell.
func (e *Editor) Render() gosx.Node {
	if e == nil {
		return gosx.Fragment()
	}

	return gosx.El(
		"div",
		gosx.Attrs(
			gosx.Attr("class", e.pageClass()),
			gosx.Attr("id", e.Name),
		),
		gosx.Fragment(e.renderAssetTags()...),
		e.renderNativeForm(),
	)
}

func (e *Editor) pageClass() string {
	className := "editor-page editor-page-native"
	if e.Options.Surface == SurfaceCode {
		className += " editor-surface-code"
	}
	return className
}

func (e *Editor) renderToolbarButtons(items []ToolbarItem) []gosx.Node {
	nodes := make([]gosx.Node, 0, len(items))
	for _, item := range items {
		attrs := gosx.Attrs(
			gosx.Attr("type", "button"),
			gosx.Attr("data-command", string(item.Command)),
			gosx.Attr("title", item.Label),
			gosx.Attr("aria-label", item.Label),
		)
		if e.Options.ReadOnly {
			attrs = append(attrs, gosx.BoolAttr("disabled"))
		}
		nodes = append(nodes, gosx.El("button", attrs, gosx.Text(toolbarButtonLabel(item.Command, item.Label))))
	}
	return nodes
}

func (e *Editor) renderScratchPanel() gosx.Node {
	return gosx.El("div",
		gosx.Attrs(
			gosx.Attr("id", "editor-scratch-panel"),
			gosx.Attr("class", "editor-scratch-panel"),
			gosx.Attr("role", "complementary"),
			gosx.Attr("aria-label", "Scratch notes"),
		),
		e.renderPanelHeader("Scratch", "btn-scratch-close"),
		gosx.El("div",
			gosx.Attrs(
				gosx.Attr("id", "scratch-editor"),
				gosx.Attr("class", "scratch-editor"),
				gosx.Attr("contenteditable", "true"),
				gosx.Attr("data-placeholder", "Notes, links, ideas..."),
			),
			gosx.Text(e.Options.Scratch),
		),
		gosx.El("textarea",
			gosx.Attrs(
				gosx.Attr("id", "scratch-raw"),
				gosx.Attr("name", "scratch"),
				gosx.Attr("class", "scratch-hidden"),
				gosx.Attr("aria-hidden", "true"),
			),
			gosx.Text(textareaContent(e.Options.Scratch)),
		),
	)
}

func (e *Editor) renderPanelHeader(title, buttonID string) gosx.Node {
	return gosx.El(
		"div",
		gosx.Attrs(gosx.Attr("class", "meta-panel-header")),
		gosx.El("h3", gosx.Attrs(gosx.Attr("class", "meta-panel-title")), gosx.Text(title)),
		gosx.El(
			"button",
			gosx.Attrs(
				gosx.Attr("type", "button"),
				gosx.Attr("id", buttonID),
				gosx.Attr("class", "meta-close-btn"),
			),
			gosx.Text("×"),
		),
	)
}

func (e *Editor) renderAssetTags() []gosx.Node {
	var nodes []gosx.Node
	if strings.TrimSpace(e.Options.StylesheetURL) != "" {
		nodes = append(nodes, gosx.El("link", gosx.Attrs(
			gosx.Attr("rel", "stylesheet"),
			gosx.Attr("href", e.Options.StylesheetURL),
		)))
	}
	if e.Options.Surface != SurfaceCode && strings.TrimSpace(e.Options.DiagramScriptURL) != "" {
		nodes = append(nodes, gosx.El("script", gosx.Attrs(
			gosx.Attr("src", e.Options.DiagramScriptURL),
			gosx.Attr("defer", "defer"),
		)))
	}
	if strings.TrimSpace(e.Options.ScriptURL) != "" {
		nodes = append(nodes, gosx.El("script", gosx.Attrs(
			gosx.Attr("src", e.Options.ScriptURL),
			gosx.Attr("defer", "defer"),
		)))
	}
	if e.Options.Collaboration != nil {
		nodes = append(nodes, gosx.El("script", gosx.Attrs(gosx.Attr("src", "/editor/collaborative-editor.js"), gosx.Attr("defer", "defer"))))
	}
	if e.Options.CodeIntelligence != nil {
		nodes = append(nodes, gosx.El("script", gosx.Attrs(gosx.Attr("src", "/editor/code-intelligence.js"), gosx.Attr("defer", "defer"))))
	}
	return nodes
}

func (e *Editor) titleValue() string {
	if title := strings.TrimSpace(e.Options.Title); title != "" {
		return title
	}
	return ""
}

func (e *Editor) ariaLabel() string {
	if label := strings.TrimSpace(e.Options.Label); label != "" {
		return label
	}
	if title := strings.TrimSpace(e.Options.Title); title != "" {
		return title
	}
	return "Editor"
}

func (e *Editor) saveStatusText() string {
	if e.Options.ReadOnly {
		return "Read only"
	}
	if e.Options.Surface == SurfaceCode && e.Options.AutoSaveURL == "" && e.Options.Code != nil && e.Options.Code.Unsaved {
		return "Unsaved"
	}
	return "Saved"
}

func (e *Editor) saveStatusClass() string {
	if e.Options.ReadOnly {
		return "saved"
	}
	if e.Options.Surface == SurfaceCode && e.Options.AutoSaveURL == "" && e.Options.Code != nil && e.Options.Code.Unsaved {
		return "unsaved"
	}
	return "saved"
}

func (e *Editor) toolbarItems(commands []Command) []ToolbarItem {
	index := make(map[Command]ToolbarItem, len(e.Options.Toolbar.Items))
	for _, item := range e.Options.Toolbar.Items {
		index[item.Command] = item
	}

	items := make([]ToolbarItem, 0, len(commands))
	for _, command := range commands {
		item, ok := index[command]
		if ok {
			items = append(items, item)
		}
	}
	return items
}

func toolbarButtonLabel(command Command, fallbackLabel string) string {
	switch command {
	case CmdBold:
		return "B"
	case CmdItalic:
		return "I"
	case CmdStrike:
		return "S"
	case CmdCode:
		return "Code"
	case CmdLink:
		return "Link"
	case CmdImage:
		return "Img"
	case CmdEmoji:
		return "Emoji"
	case CmdH1:
		return "H1"
	case CmdH2:
		return "H2"
	case CmdH3:
		return "H3"
	case CmdList:
		return "• List"
	case CmdOrderedList:
		return "1. List"
	case CmdTaskList:
		return "Task"
	case CmdBlockquote:
		return "> Quote"
	case CmdNote:
		return "Note"
	case CmdWarning:
		return "Warn"
	case CmdMath:
		return "Math"
	case CmdFootnote:
		return "[^]"
	case CmdHR:
		return "—"
	case CmdScene3D:
		return "Scene"
	case CmdIsland:
		return "Island"
	case CmdDiagram:
		return "Diagram"
	default:
		return fallbackLabel
	}
}

func panelTitle(panel Panel) string {
	switch panel {
	case PanelPreview:
		return "Preview"
	case PanelMetadata:
		return "Metadata"
	case PanelImages:
		return "Images"
	case PanelHistory:
		return "History"
	case PanelOutline:
		return "Outline"
	case PanelDiagnostics:
		return "Diagnostics"
	case PanelScratch:
		return "Scratch"
	default:
		return humanizeLabel(string(panel))
	}
}

func sortedKeys(values map[string]string) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func fallback(value, defaultValue string) string {
	if strings.TrimSpace(value) == "" {
		return defaultValue
	}
	return value
}

var (
	fencedCodeRE = regexp.MustCompile("(?s)```.*?```")
	inlineCodeRE = regexp.MustCompile("`[^`]+`")
)

func (e *Editor) wordCount() int {
	if e.Options.WordCount > 0 {
		return e.Options.WordCount
	}
	content := fencedCodeRE.ReplaceAllString(e.doc.Content(), " ")
	content = inlineCodeRE.ReplaceAllString(content, " ")
	return len(strings.Fields(content))
}

func (e *Editor) readingTime() int {
	if e.Options.ReadingTime > 0 {
		return e.Options.ReadingTime
	}
	return readingTimeMinutes(e.wordCount())
}

func readingTimeMinutes(words int) int {
	if words <= 0 {
		return 0
	}
	return (words + 224) / 225
}

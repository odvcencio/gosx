package route

import (
	"slices"

	"m31labs.dev/gosx/server"
)

// loadMark is the state of the page before one Load of its chain of files. The
// layouts load first, from the outside in, and the page last.
type loadMark struct {
	layouts []fileLayoutModule
	// at is the position of the layout that loads next, or len(layouts).
	at    int
	taken bool
	state server.PageCheckpoint
}

// styledFiles are the files whose stylesheets and metadata the page has added.
type styledFiles struct {
	root, page string
	layouts    []string
	assets     *fileCSSAssets
}

// markLoad notes the state before the Load at this position.
func (ctx *RouteContext) markLoad(layouts []fileLayoutModule, at int) {
	ctx.lastMark = loadMark{layouts: layouts, at: at, taken: true, state: ctx.Checkpoint()}
	if at < len(layouts) {
		ctx.layoutMarks = append(ctx.layoutMarks, ctx.lastMark)
	}
}

// dropFailedPage takes back what a file page registered since its Load began.
// The error answer must not send it. A route written in Go keeps what its
// handler registered before it failed.
func (ctx *RouteContext) dropFailedPage() {
	if ctx != nil && ctx.lastMark.taken {
		ctx.dropSince(ctx.lastMark.state, len(ctx.styled.layouts))
	}
}

// dropFailedLayout does so for a layout and everything inside it. What the
// layouts around it loaded stays.
func (ctx *RouteContext) dropFailedLayout(file string) {
	if ctx == nil {
		return
	}
	var state server.PageCheckpoint
	for _, mark := range append(slices.Clip(ctx.layoutMarks), ctx.lastMark) {
		at := slices.IndexFunc(mark.layouts, func(lm fileLayoutModule) bool { return lm.page.FilePath == file })
		if at >= 0 && at <= mark.at {
			state = mark.state
			break
		}
	}
	ctx.dropSince(state, max(0, slices.Index(ctx.styled.layouts, file)))
}

// dropSince goes back to state and adds again what belongs to the files and to
// the app, not to the failed part: stylesheets, the metadata of the outer
// layouts, and what the head decorators add.
func (ctx *RouteContext) dropSince(state server.PageCheckpoint, outer int) {
	ctx.Restore(state)
	if files := ctx.styled; files.page != "" {
		addRouteFileCSSHead(ctx, FilePage{Root: files.root, FilePath: files.page, Layouts: files.layouts, cssAssets: files.assets})
		addFileMetadata(ctx, files.layouts[:outer]...)
	}
	if ctx.decoratedBy != nil {
		ctx.decoratedBy.decoratePageContext(ctx)
	}
}

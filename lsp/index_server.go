package lsp

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	sellsp "m31labs.dev/selena/lsp"
)

// LSP error codes.
const (
	codeInvalidParams    = -32602
	codeInternalError    = -32603
	codeRequestFailed    = -32803
	codeRequestCancelled = -32800
	codeContentModified  = -32801
)

type initializeParams struct {
	RootURI          string `json:"rootUri"`
	RootPath         string `json:"rootPath"`
	WorkspaceFolders []struct {
		URI string `json:"uri"`
	} `json:"workspaceFolders"`
	Capabilities struct {
		Workspace struct {
			DidChangeWatchedFiles struct {
				DynamicRegistration bool `json:"dynamicRegistration"`
			} `json:"didChangeWatchedFiles"`
		} `json:"workspace"`
		Window struct {
			WorkDoneProgress bool `json:"workDoneProgress"`
		} `json:"window"`
	} `json:"capabilities"`
}

func (s *server) initializeWorkspace(raw json.RawMessage) {
	var params initializeParams
	_ = json.Unmarshal(raw, &params)
	var roots []string
	add := func(path string) {
		if filepath.IsAbs(path) {
			roots = append(roots, path)
		}
	}
	for _, folder := range params.WorkspaceFolders {
		add(URIToPath(folder.URI))
	}
	if len(roots) == 0 && params.RootURI != "" {
		add(URIToPath(params.RootURI))
	}
	if len(roots) == 0 {
		add(params.RootPath)
	}
	// A rename has to see the whole module, also when a subfolder is open.
	for i, root := range roots {
		roots[i] = findModuleDir(filepath.Join(root, "x"))
	}
	s.watchFiles = params.Capabilities.Workspace.DidChangeWatchedFiles.DynamicRegistration
	s.workDoneProgress = params.Capabilities.Window.WorkDoneProgress
	s.progressDelay = 500 * time.Millisecond
	if len(roots) > 0 {
		s.index = newWSIndex(roots)
		s.index.rescan = !s.watchFiles
	}
}

// startIndexing asks the client for file events and parses the workspace in
// the background.
func (s *server) startIndexing() error {
	if s.watchFiles {
		if err := writeMessage(s.writer, map[string]any{
			"jsonrpc": "2.0", "id": "gosx-watch", "method": "client/registerCapability",
			"params": map[string]any{"registrations": []any{map[string]any{
				"id": "gosx-watch", "method": "workspace/didChangeWatchedFiles",
				"registerOptions": map[string]any{"watchers": []any{
					map[string]any{"globPattern": "**/*.{go,gsx}"},
					map[string]any{"globPattern": "**/{go.mod,go.sum,go.work}"},
				}},
			}}},
		}); err != nil {
			return err
		}
	}
	if index := s.index; index != nil {
		open := s.openBuffers()
		go func() {
			index.mu.Lock()
			defer index.mu.Unlock()
			index.refresh(open, false)
		}()
	}
	return nil
}

func (s *server) openBuffers() map[string]string {
	open := make(map[string]string, len(s.docs))
	for uri, text := range s.docs {
		if strings.HasPrefix(uri, "file:") {
			open[filepath.Clean(URIToPath(uri))] = text
		}
	}
	return open
}

// workspaceFor returns the index covering path. A client that sent no root
// gets the module holding the document.
func (s *server) workspaceFor(path string) *wsIndex {
	if s.index == nil && path != "" {
		root := findModuleDir(path)
		s.index = newWSIndex([]string{root})
		s.index.rescan = true
	}
	return s.index
}

// runIndexed answers a request on its own goroutine, so indexing never holds
// up typing. The request loop writes the reply.
func (s *server) runIndexed(req request, path string, force bool, run func(*wsIndex) (any, int, error)) error {
	index := s.workspaceFor(path)
	if index == nil {
		return s.respond(req.ID, nil)
	}
	if s.indexResults == nil {
		s.indexResults = make(chan func() error)
		s.indexDone = make(chan struct{})
	}
	ctx, cancel := context.WithCancel(context.Background())
	id := string(req.ID)
	if s.indexCancels == nil {
		s.indexCancels = map[string]context.CancelFunc{}
	}
	s.indexCancels[id] = cancel
	report := s.progressReporter(ctx, req)
	open := s.openBuffers()
	versions := make(map[string]int, len(s.docVersions))
	for uri, version := range s.docVersions {
		versions[uri] = version
	}
	s.indexPending++
	results, done := s.indexResults, s.indexDone
	go func() {
		result, code, err := func() (result any, code int, err error) {
			index.mu.Lock()
			defer index.mu.Unlock()
			defer func() {
				if failure := recover(); failure != nil {
					code, err = codeInternalError, fmt.Errorf("lsp: %v", failure)
				}
			}()
			if ctx.Err() != nil {
				return nil, 0, nil
			}
			index.ctx, index.report = ctx, report.step
			defer func() { index.ctx, index.report = nil, nil }()
			index.refresh(open, force)
			return run(index)
		}()
		report.end()
		reply := func() error {
			s.indexPending--
			if ctx.Err() != nil {
				return nil // already answered as cancelled
			}
			delete(s.indexCancels, id)
			cancel()
			if edit, ok := result.(*workspaceEdit); ok && edit != nil {
				for uri := range edit.Changes {
					if documentChanged(s.docVersions, versions, uri) {
						return s.respondError(req.ID, codeContentModified, "cannot rename: a document changed, try again")
					}
				}
			}
			if err != nil {
				return s.respondError(req.ID, code, err.Error())
			}
			return s.respond(req.ID, result)
		}
		select {
		case results <- reply:
		case <-done:
		}
	}()
	return nil
}

// documentChanged reports whether the document that uri names changed between
// two version maps. Clients escape paths differently, so compare paths.
func documentChanged(now, was map[string]int, uri string) bool {
	path := filepath.Clean(URIToPath(uri))
	for _, versions := range []map[string]int{now, was} {
		for other := range versions {
			if filepath.Clean(URIToPath(other)) == path && now[other] != was[other] {
				return true
			}
		}
	}
	return false
}

// cancelRequest answers a cancelled request at once; its goroutine stops at
// the next package.
func (s *server) cancelRequest(raw json.RawMessage) error {
	var params struct {
		ID json.RawMessage `json:"id"`
	}
	if json.Unmarshal(raw, &params) != nil {
		return nil
	}
	cancel := s.indexCancels[string(params.ID)]
	if cancel == nil {
		return nil
	}
	delete(s.indexCancels, string(params.ID))
	cancel()
	return s.respondError(params.ID, codeRequestCancelled, "cancelled")
}

type progressReporter struct {
	step func(done, total int)
	end  func()
}

// progressReporter sends $/progress for a request that takes long enough to
// notice. It uses the request's token, or asks the client for one.
func (s *server) progressReporter(ctx context.Context, req request) progressReporter {
	var params struct {
		Token json.RawMessage `json:"workDoneToken"`
	}
	_ = json.Unmarshal(req.Params, &params)
	token, create := params.Token, false
	if len(token) == 0 {
		if !s.workDoneProgress {
			return progressReporter{step: func(int, int) {}, end: func() {}}
		}
		s.progressSeq++
		token, create = json.RawMessage(fmt.Sprintf(`"gosx-progress-%d"`, s.progressSeq)), true
	}
	results, done := s.indexResults, s.indexDone
	send := func(messages ...map[string]any) {
		write := func() error {
			for _, message := range messages {
				message["jsonrpc"] = "2.0"
				if err := writeMessage(s.writer, message); err != nil {
					return err
				}
			}
			return nil
		}
		select {
		case results <- write:
		case <-done:
		}
	}
	progress := func(value map[string]any) map[string]any {
		return map[string]any{"method": "$/progress", "params": map[string]any{"token": token, "value": value}}
	}
	start := time.Now()
	var began bool
	var last time.Time
	return progressReporter{
		step: func(checked, total int) {
			if ctx.Err() != nil || time.Since(start) < s.progressDelay || time.Since(last) < 100*time.Millisecond {
				return
			}
			last = time.Now()
			// Dependencies are checked too, so the count can pass total.
			value := map[string]any{"kind": "report", "message": fmt.Sprintf("%d packages checked", checked)}
			if total > 0 {
				value["percentage"] = min(99, checked*100/total)
			}
			if !began {
				began = true
				begin := progress(map[string]any{"kind": "begin", "title": "GoSX: searching the workspace", "cancellable": true, "percentage": 0})
				if create {
					send(map[string]any{"id": token, "method": "window/workDoneProgress/create", "params": map[string]any{"token": token}}, begin)
				} else {
					send(begin)
				}
			}
			send(progress(value))
		},
		end: func() {
			if began {
				send(progress(map[string]any{"kind": "end"}))
			}
		},
	}
}

func (s *server) waitIndexRequests() error {
	for s.indexPending > 0 {
		if err := (<-s.indexResults)(); err != nil {
			return err
		}
	}
	return nil
}

type renameParams struct {
	textDocumentPositionParams
	NewName string `json:"newName"`
}

type referenceParams struct {
	textDocumentPositionParams
	Context struct {
		IncludeDeclaration bool `json:"includeDeclaration"`
	} `json:"context"`
}

type codeActionParams struct {
	TextDocument struct {
		URI string `json:"uri"`
	} `json:"textDocument"`
	Context struct {
		Diagnostics []Diagnostic `json:"diagnostics"`
	} `json:"context"`
}

func (s *server) handleWorkspace(req request) error {
	switch req.Method {
	case "workspace/didChangeWatchedFiles":
		var params struct {
			Changes []struct {
				URI string `json:"uri"`
			} `json:"changes"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return nil
		}
		for _, change := range params.Changes {
			s.touchIndex(change.URI)
		}
		return nil
	case "workspace/symbol":
		var params struct {
			Query string `json:"query"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, codeInvalidParams, err.Error())
		}
		return s.runIndexed(req, "", false, func(w *wsIndex) (any, int, error) {
			return w.workspaceSymbols(params.Query), 0, nil
		})
	case "textDocument/codeAction":
		var params codeActionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, codeInvalidParams, err.Error())
		}
		uri := params.TextDocument.URI
		source, ok := s.docs[uri]
		if !ok || !strings.EqualFold(filepath.Ext(URIToPath(uri)), ".gsx") {
			return s.respond(req.ID, []codeAction{})
		}
		return s.respond(req.ID, codeActions(uri, source, params.Context.Diagnostics))
	}

	var params renameParams
	var refs referenceParams
	if err := json.Unmarshal(req.Params, &params); err != nil {
		return s.respondError(req.ID, codeInvalidParams, err.Error())
	}
	_ = json.Unmarshal(req.Params, &refs)
	uri, pos := params.TextDocument.URI, params.Position
	if sellsp.IsSelena(uri) {
		return s.respond(req.ID, nil)
	}
	path := URIToPath(uri)
	switch req.Method {
	case "textDocument/references":
		return s.runIndexed(req, path, false, func(w *wsIndex) (any, int, error) {
			return w.references(path, pos, refs.Context.IncludeDeclaration), 0, nil
		})
	case "textDocument/documentHighlight":
		return s.runIndexed(req, path, false, func(w *wsIndex) (any, int, error) {
			return w.highlights(path, pos), 0, nil
		})
	case "textDocument/signatureHelp":
		return s.runIndexed(req, path, false, func(w *wsIndex) (any, int, error) {
			return w.signatureHelp(path, pos), 0, nil
		})
	case "textDocument/prepareRename":
		return s.runIndexed(req, path, true, func(w *wsIndex) (any, int, error) {
			result, err := w.prepareRename(path, pos)
			return result, codeRequestFailed, err
		})
	default: // textDocument/rename
		return s.runIndexed(req, path, true, func(w *wsIndex) (any, int, error) {
			result, err := w.rename(path, pos, params.NewName)
			return result, codeRequestFailed, err
		})
	}
}

func (s *server) touchIndex(uri string) {
	if s.index != nil && strings.HasPrefix(uri, "file:") {
		s.index.touch(URIToPath(uri))
	}
}

// routedPath reports whether the file router may bind names in this file.
func routedPath(path string) bool {
	stem, ok := strings.CutSuffix(path, ".gsx")
	if !ok {
		return false
	}
	switch filepath.Base(stem) {
	case "page", "layout", "not-found", "error":
		return true
	}
	_, err := os.Stat(stem + ".server.go")
	return err == nil
}

// routedDefinition prefers the index, which knows where the router's names and
// the page's data come from.
func (s *server) routedDefinition(req request, path string, pos Position, fallback *Location) error {
	return s.runIndexed(req, path, false, func(w *wsIndex) (any, int, error) {
		if found := w.definition(path, pos); found != nil {
			return found, 0, nil
		}
		return fallback, 0, nil
	})
}

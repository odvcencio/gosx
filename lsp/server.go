package lsp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/fsnotify/fsnotify"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/strictcomponent"
	sellsp "m31labs.dev/selena/lsp"
)

const (
	textDocumentSyncFull        = 1
	textDocumentSyncIncremental = 2
	maxLSPMessageBytes          = 32 << 20
)

type request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *responseError  `json:"error,omitempty"`
}

// successResponse always serializes result, including null for shutdown.
type successResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result"`
}

type responseError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type server struct {
	docs              map[string]string
	docVersions       map[string]int
	semanticSnapshots map[string]semanticSnapshot
	schemaDirs        map[string]*goSchemaDir
	goBuffers         map[string]strictcomponent.GoSchemaFile
	watcher           *fsnotify.Watcher
	// selena serves .sel documents: Selena compiler diagnostics, hover,
	// completion and definition (m31labs.dev/selena/lsp).
	selena              *sellsp.Session
	writer              io.Writer
	shutdownRequested   bool
	exited              bool
	projectCheckCancels map[string]context.CancelFunc
	projectCheckSeq     map[string]uint64
	projectCheckResults chan projectCheckResult
	projectAnalyzer     func(context.Context, string) []Diagnostic
	// The workspace index answers references, rename and friends on other
	// goroutines; their replies return here to be written in turn.
	index        *wsIndex
	watchFiles   bool
	indexResults chan func() error
	indexDone    chan struct{}
	indexPending int
	indexCancels map[string]context.CancelFunc
	// Progress is reported for requests that outlast progressDelay.
	workDoneProgress bool
	progressDelay    time.Duration
	progressSeq      int
}

type projectCheckResult struct {
	uri         string
	version     int
	hasVersion  bool
	sequence    uint64
	diagnostics []Diagnostic
}

type semanticSnapshot struct {
	version     int
	source      string
	index       sourceIndex
	diagnostics []Diagnostic
	schemaState string
}

type textDocumentItem struct {
	URI     string `json:"uri"`
	Text    string `json:"text"`
	Version int    `json:"version"`
}

type versionedTextDocumentIdentifier struct {
	URI     string `json:"uri"`
	Version int    `json:"version"`
}

type didOpenParams struct {
	TextDocument textDocumentItem `json:"textDocument"`
}

type textChange struct {
	Range *Range `json:"range,omitempty"`
	Text  string `json:"text"`
}

type didChangeParams struct {
	TextDocument   versionedTextDocumentIdentifier `json:"textDocument"`
	ContentChanges []textChange                    `json:"contentChanges"`
}

// applyTextChanges applies LSP content changes in order. Positions are UTF-16
// code units, as required by LSP; a change without a range replaces the whole
// document. hasSource prevents applying a ranged edit to an unknown document.
// Invalid or out-of-bounds ranges reject the update without changing source.
func applyTextChanges(source string, hasSource bool, changes []textChange) (string, bool) {
	for _, change := range changes {
		if change.Range == nil {
			source, hasSource = change.Text, true
			continue
		}
		if !hasSource {
			return source, false
		}
		start := positionOffset(source, change.Range.Start)
		end := positionOffset(source, change.Range.End)
		if positionForOffset(source, start) != change.Range.Start ||
			positionForOffset(source, end) != change.Range.End || start > end {
			return source, false
		}
		source = source[:start] + change.Text + source[end:]
	}
	return source, hasSource
}

type didCloseParams struct {
	TextDocument struct {
		URI string `json:"uri"`
	} `json:"textDocument"`
}

type didSaveParams struct {
	TextDocument struct {
		URI string `json:"uri"`
	} `json:"textDocument"`
}

type formattingParams struct {
	TextDocument struct {
		URI string `json:"uri"`
	} `json:"textDocument"`
}

type documentSymbolParams struct {
	TextDocument struct {
		URI string `json:"uri"`
	} `json:"textDocument"`
}

type textDocumentPositionParams struct {
	TextDocument struct {
		URI string `json:"uri"`
	} `json:"textDocument"`
	Position Position `json:"position"`
}

type textEdit struct {
	Range   Range  `json:"range"`
	NewText string `json:"newText"`
}

// Serve runs a minimal LSP server over stdio.
func Serve(stdin io.Reader, stdout io.Writer) error {
	watcher, _ := fsnotify.NewWatcher()
	var events <-chan fsnotify.Event
	var watchErrors <-chan error
	if watcher != nil {
		defer watcher.Close()
		events, watchErrors = watcher.Events, watcher.Errors
	}
	s := &server{
		docs:                make(map[string]string),
		docVersions:         make(map[string]int),
		semanticSnapshots:   make(map[string]semanticSnapshot),
		schemaDirs:          make(map[string]*goSchemaDir),
		goBuffers:           make(map[string]strictcomponent.GoSchemaFile),
		watcher:             watcher,
		selena:              sellsp.NewSession(sellsp.Options{}),
		writer:              stdout,
		projectCheckCancels: make(map[string]context.CancelFunc),
		projectCheckSeq:     make(map[string]uint64),
		projectCheckResults: make(chan projectCheckResult, 16),
		indexResults:        make(chan func() error),
		indexDone:           make(chan struct{}),
	}
	defer close(s.indexDone)

	type message struct {
		payload []byte
		err     error
	}
	requests := make(chan message)
	nextRequest := make(chan struct{}, 1)
	done := make(chan struct{})
	defer close(done)
	defer s.cancelProjectChecks()
	go func() {
		reader := bufio.NewReader(stdin)
		for {
			payload, err := readMessage(reader)
			select {
			case requests <- message{payload: payload, err: err}:
			case <-done:
				return
			}
			if err != nil {
				return
			}
			// Wait for dispatch before reading again, since an exit
			// request may leave stdin open.
			select {
			case <-nextRequest:
			case <-done:
				return
			}
		}
	}()

	// Serialize file notifications, document changes, and protocol writes.
	for !s.exited {
		select {
		case update := <-requests:
			if update.err == io.EOF {
				return s.waitIndexRequests()
			}
			if update.err != nil {
				return update.err
			}
			var req request
			if json.Unmarshal(update.payload, &req) == nil {
				if err := s.handle(req); err != nil {
					return err
				}
			}
			if !s.exited {
				nextRequest <- struct{}{}
			}
		case reply := <-s.indexResults:
			if err := reply(); err != nil {
				return err
			}
		case result := <-s.projectCheckResults:
			if err := s.publishProjectCheckResult(result); err != nil {
				return err
			}
		case event, ok := <-events:
			if !ok {
				events = nil
			} else if !s.shutdownRequested {
				if err := s.handleSchemaEvent(event); err != nil {
					return err
				}
			}
		case _, ok := <-watchErrors:
			if !ok {
				watchErrors = nil
			} else if !s.shutdownRequested {
				if err := s.refreshSchemaDirs(); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (s *server) handle(req request) error {
	if s.shutdownRequested && req.Method != "exit" {
		return s.respondError(req.ID, -32600, "server is shutting down")
	}
	switch req.Method {
	case "":
		return nil // the client's answer to one of our requests
	case "$/cancelRequest":
		return s.cancelRequest(req.Params)
	case "initialize":
		s.initializeWorkspace(req.Params)
		return s.respond(req.ID, map[string]any{
			"capabilities": map[string]any{
				// An object, not the bare TextDocumentSyncKind int this used
				// to be: a client only ever sends textDocument/didSave when
				// the server's own capabilities advertise "save" support
				// (gosx#249) -- the whole-project checks (form action,
				// required-control reachability, data-loader keys; see
				// AnalyzeProject) need file I/O the per-keystroke didChange
				// path must never pay, so didSave is their one cadence into
				// the editor. "includeText: false" is deliberate:
				// AnalyzeProject reads the file back off disk itself (it
				// already needs disk access for the *.server.go siblings and
				// public/*.css a save-time check reads), so the save
				// notification's own body does not need to carry the text
				// too.
				"textDocumentSync": map[string]any{
					"openClose": true,
					"change":    textDocumentSyncIncremental,
					"save":      map[string]any{"includeText": false},
				},
				"documentFormattingProvider": true,
				"documentSymbolProvider":     true,
				"hoverProvider":              true,
				"definitionProvider":         true,
				// Completion answers for .sel and .gsx documents.
				"completionProvider":        map[string]any{"triggerCharacters": []string{".", ":", "<", "-", " "}},
				"referencesProvider":        true,
				"documentHighlightProvider": true,
				"workspaceSymbolProvider":   true,
				"renameProvider":            map[string]any{"prepareProvider": true},
				"signatureHelpProvider":     map[string]any{"triggerCharacters": []string{"(", ","}},
				"codeActionProvider":        map[string]any{"codeActionKinds": []string{"quickfix"}},
			},
			"serverInfo": map[string]any{
				"name":    "gosx-lsp",
				"version": gosx.Version,
			},
		})
	case "initialized":
		return s.startIndexing()
	case "$/setTrace", "workspace/didChangeConfiguration":
		return nil
	case "textDocument/references", "textDocument/documentHighlight", "textDocument/signatureHelp",
		"textDocument/prepareRename", "textDocument/rename", "textDocument/codeAction",
		"workspace/symbol", "workspace/didChangeWatchedFiles":
		return s.handleWorkspace(req)
	case "shutdown":
		s.shutdownRequested = true
		if err := s.waitProjectChecks(); err != nil {
			return err
		}
		if err := s.waitIndexRequests(); err != nil {
			return err
		}
		return s.respond(req.ID, nil)
	case "exit":
		s.exited = true
		return nil
	case "textDocument/didOpen":
		var params didOpenParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, -32602, err.Error())
		}
		uri := params.TextDocument.URI
		s.setDocumentVersion(uri, params.TextDocument.Version)
		if sellsp.IsSelena(uri) {
			s.docs[uri] = params.TextDocument.Text
			return s.publishSelena(uri, params.TextDocument.Text)
		}
		if path, ok := goDocumentPath(uri); ok {
			if err := s.updateGoBuffer(path, &params.TextDocument.Text); err != nil {
				return err
			}
			s.docs[uri] = params.TextDocument.Text
			return nil
		}
		s.docs[uri] = params.TextDocument.Text
		if isGoURI(uri) {
			return nil
		}
		s.openSchemaDir(uri)
		return s.publishDiagnostics(uri)
	case "textDocument/didChange":
		var params didChangeParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, -32602, err.Error())
		}
		if len(params.ContentChanges) == 0 {
			return nil
		}
		uri := params.TextDocument.URI
		source, exists := s.docs[uri]
		text, ok := applyTextChanges(source, exists, params.ContentChanges)
		if !ok {
			return nil
		}
		s.setDocumentVersion(uri, params.TextDocument.Version)
		if sellsp.IsSelena(uri) {
			s.docs[uri] = text
			return s.publishSelena(uri, text)
		}
		if path, ok := goDocumentPath(uri); ok {
			if err := s.updateGoBuffer(path, &text); err != nil {
				return err
			}
			s.docs[uri] = text
			return nil
		}
		s.docs[uri] = text
		if isGoURI(uri) {
			return nil
		}
		return s.publishDiagnostics(uri)
	case "textDocument/didSave":
		var params didSaveParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, -32602, err.Error())
		}
		if sellsp.IsSelena(params.TextDocument.URI) {
			return nil // didChange already published the compiler's diagnostics
		}
		s.touchIndex(params.TextDocument.URI)
		if path, ok := goDocumentPath(params.TextDocument.URI); ok {
			return s.updateGoFile(path)
		}
		if isGoURI(params.TextDocument.URI) {
			return nil
		}
		return s.scheduleProjectDiagnostics(params.TextDocument.URI)
	case "textDocument/didClose":
		var params didCloseParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, -32602, err.Error())
		}
		s.cancelProjectDiagnostic(params.TextDocument.URI)
		s.touchIndex(params.TextDocument.URI)
		if path, ok := goDocumentPath(params.TextDocument.URI); ok {
			if err := s.updateGoFile(path); err != nil {
				return err
			}
			if err := s.updateGoBuffer(path, nil); err != nil {
				return err
			}
			delete(s.docs, params.TextDocument.URI)
			s.clearDocumentSnapshot(params.TextDocument.URI)
			delete(s.docVersions, params.TextDocument.URI)
			return nil
		}
		delete(s.docs, params.TextDocument.URI)
		s.clearDocumentSnapshot(params.TextDocument.URI)
		delete(s.docVersions, params.TextDocument.URI)
		s.closeSchemaDir(params.TextDocument.URI)
		s.selena.Close(params.TextDocument.URI)
		return s.notify("textDocument/publishDiagnostics", map[string]any{
			"uri":         params.TextDocument.URI,
			"diagnostics": []Diagnostic{},
		})
	case "textDocument/formatting":
		var params formattingParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, -32602, err.Error())
		}
		source, ok := s.docs[params.TextDocument.URI]
		if !ok {
			return s.respond(req.ID, []textEdit{})
		}
		formatted, err := FormatSource([]byte(source))
		if err != nil {
			return s.respondError(req.ID, -32603, err.Error())
		}
		return s.respond(req.ID, []textEdit{{
			Range: Range{
				Start: Position{Line: 0, Character: 0},
				End:   documentEndPosition(source),
			},
			NewText: string(formatted),
		}})
	case "textDocument/documentSymbol":
		var params documentSymbolParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, -32602, err.Error())
		}
		source, ok := s.docs[params.TextDocument.URI]
		if !ok {
			return s.respond(req.ID, []DocumentSymbol{})
		}
		idx, _ := s.indexDocument(params.TextDocument.URI, source)
		return s.respond(req.ID, idx.documentSymbols())
	case "textDocument/hover":
		var params textDocumentPositionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, -32602, err.Error())
		}
		if sellsp.IsSelena(params.TextDocument.URI) {
			return s.respond(req.ID, s.selena.Hover(params.TextDocument.URI, sellsp.Position(params.Position)))
		}
		source, ok := s.docs[params.TextDocument.URI]
		if !ok {
			return s.respond(req.ID, nil)
		}
		idx, _ := s.indexDocument(params.TextDocument.URI, source)
		return s.respond(req.ID, idx.hoverAt(URIToPath(params.TextDocument.URI), []byte(source), params.Position))
	case "textDocument/definition":
		var params textDocumentPositionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, -32602, err.Error())
		}
		if sellsp.IsSelena(params.TextDocument.URI) {
			return s.respond(req.ID, s.selena.Definition(params.TextDocument.URI, sellsp.Position(params.Position)))
		}
		source, ok := s.docs[params.TextDocument.URI]
		if !ok {
			return s.respond(req.ID, nil)
		}
		idx, _ := s.indexDocument(params.TextDocument.URI, source)
		uri := params.TextDocument.URI
		location := idx.definitionAt(uri, URIToPath(uri), []byte(source), params.Position)
		if routedPath(URIToPath(uri)) {
			return s.routedDefinition(req, URIToPath(uri), params.Position, location)
		}
		return s.respond(req.ID, location)
	case "textDocument/completion":
		var params textDocumentPositionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return s.respondError(req.ID, -32602, err.Error())
		}
		if sellsp.IsSelena(params.TextDocument.URI) {
			return s.respond(req.ID, s.selena.Completion(params.TextDocument.URI, sellsp.Position(params.Position)))
		}
		source, ok := s.docs[params.TextDocument.URI]
		if !ok {
			return s.respond(req.ID, []CompletionItem{})
		}
		uri := params.TextDocument.URI
		return s.respond(req.ID, s.completeDocumentWithSnapshot(uri, source, params.Position))
	default:
		return s.respondError(req.ID, -32601, "method not found: "+req.Method)
	}
}

// publishSelena analyzes a .sel document with the Selena language server and
// publishes the compiler's diagnostics.
func (s *server) publishSelena(uri, text string) error {
	return s.notify("textDocument/publishDiagnostics", map[string]any{
		"uri":         uri,
		"diagnostics": s.selena.Update(uri, text),
	})
}

func (s *server) indexDocument(uri, source string) (sourceIndex, []Diagnostic) {
	version := s.docVersions[uri]
	schemaState := s.documentSchemaState(uri)
	if snapshot, ok := s.semanticSnapshots[uri]; ok && snapshot.version == version && snapshot.source == source && snapshot.schemaState == schemaState {
		return snapshot.index, snapshot.diagnostics
	}
	idx, diags := indexSourceWithSchemas(URIToPath(uri), []byte(source), s.schemaLookup(uri))
	if s.semanticSnapshots == nil {
		s.semanticSnapshots = make(map[string]semanticSnapshot)
	}
	s.semanticSnapshots[uri] = semanticSnapshot{version: version, source: source, index: idx, diagnostics: diags, schemaState: schemaState}
	return idx, diags
}

func (s *server) documentSchemaState(uri string) string {
	dir, ok := gsxDocumentDir(uri)
	if !ok {
		return ""
	}
	cache := s.schemaDirs[dir]
	if cache == nil {
		return ""
	}
	return fmt.Sprintf("%#v|%v", cache.packages, cache.err)
}

func (s *server) setDocumentVersion(uri string, version int) {
	if s.docVersions == nil {
		s.docVersions = make(map[string]int)
	}
	if s.docVersions[uri] != version {
		s.cancelProjectDiagnostic(uri)
		s.clearDocumentSnapshot(uri)
	}
	s.docVersions[uri] = version
}

func (s *server) clearDocumentSnapshot(uri string) {
	delete(s.semanticSnapshots, uri)
}

func (s *server) completeDocumentWithSnapshot(uri, source string, pos Position) []CompletionItem {
	dir, _ := gsxDocumentDir(uri)
	var cache *siblingCache
	if d := s.schemaDirs[dir]; d != nil {
		cache = d.siblings
	}
	var open map[string]string
	for otherURI, text := range s.docs {
		if otherURI == uri {
			continue
		}
		if otherDir, ok := gsxDocumentDir(otherURI); ok && otherDir == dir {
			if open == nil {
				open = make(map[string]string)
			}
			open[URIToPath(otherURI)] = text
		}
	}
	idx, _ := s.indexDocument(uri, source)
	if snapshot, ok := s.semanticSnapshots[uri]; ok && snapshot.index.completionStructs == nil {
		snapshot.index.completionStructs = structsFromMap(source)
		s.semanticSnapshots[uri] = snapshot
		idx = snapshot.index
	}
	return completeWithIndexAndSiblings(URIToPath(uri), []byte(source), pos, s.schemaLookup(uri), cache, open, idx)
}

func (s *server) publishDiagnostics(uri string) error {
	_, diags := s.indexDocument(uri, s.docs[uri])
	return s.notify("textDocument/publishDiagnostics", map[string]any{
		"uri":         uri,
		"diagnostics": diags,
	})
}

// publishProjectDiagnostics republishes uri's full diagnostic set on save:
// the same fast, no-I/O pass publishDiagnostics already runs on every
// keystroke, plus AnalyzeProject's whole-project findings (gosx#249),
// which read the file back off disk (the just-written save, not the
// in-memory buffer) since they also need its "*.server.go" siblings and
// the project's public/*.css. A publishDiagnostics call from a later
// keystroke replaces this combined set with the fast half alone -- the
// project findings go stale until the next save, a deliberate trade
// against re-running file I/O on every keystroke.
func (s *server) scheduleProjectDiagnostics(uri string) error {
	if s.projectCheckCancels == nil {
		s.projectCheckCancels = make(map[string]context.CancelFunc)
	}
	if s.projectCheckSeq == nil {
		s.projectCheckSeq = make(map[string]uint64)
	}
	if s.projectCheckResults == nil {
		s.projectCheckResults = make(chan projectCheckResult, 16)
	}
	s.cancelProjectDiagnostic(uri)
	version, hasVersion := s.docVersions[uri]
	sequence := s.projectCheckSeq[uri]
	ctx, cancel := context.WithCancel(context.Background())
	s.projectCheckCancels[uri] = cancel
	path := URIToPath(uri)
	if dir, ok := gsxDocumentDir(uri); ok && s.schemaDirs[dir] != nil {
		// Keep the save-time schema refresh, but run the expensive project check
		// outside the serialized request loop.
		s.schemaDirs[dir].reload(dir)
	}
	analyze := s.projectAnalyzer
	if analyze == nil {
		analyze = AnalyzeProjectContext
	}
	go func() {
		diagnostics := analyze(ctx, path)
		result := projectCheckResult{uri: uri, version: version, hasVersion: hasVersion, sequence: sequence, diagnostics: diagnostics}
		select {
		case s.projectCheckResults <- result:
		case <-ctx.Done():
		}
	}()
	return nil
}

func (s *server) cancelProjectDiagnostic(uri string) {
	if cancel := s.projectCheckCancels[uri]; cancel != nil {
		cancel()
		delete(s.projectCheckCancels, uri)
	}
	if s.projectCheckSeq == nil {
		s.projectCheckSeq = make(map[string]uint64)
	}
	s.projectCheckSeq[uri]++
}

func (s *server) cancelProjectChecks() {
	for uri, cancel := range s.projectCheckCancels {
		cancel()
		delete(s.projectCheckCancels, uri)
	}
}

// waitProjectChecks gives already-scheduled saves a chance to publish before
// shutdown responds. Normal request dispatch never waits for these checks.
func (s *server) waitProjectChecks() error {
	if len(s.projectCheckCancels) == 0 {
		return nil
	}
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for len(s.projectCheckCancels) > 0 {
		select {
		case result := <-s.projectCheckResults:
			if err := s.publishProjectCheckResult(result); err != nil {
				return err
			}
		case <-timer.C:
			s.cancelProjectChecks()
			return nil
		}
	}
	return nil
}

func (s *server) publishProjectCheckResult(result projectCheckResult) error {
	if s.projectCheckSeq[result.uri] != result.sequence {
		return nil
	}
	version, hasVersion := s.docVersions[result.uri]
	if version != result.version || hasVersion != result.hasVersion {
		return nil
	}
	if cancel := s.projectCheckCancels[result.uri]; cancel != nil {
		cancel()
		delete(s.projectCheckCancels, result.uri)
	}
	source, open := s.docs[result.uri]
	if !open {
		return nil
	}
	_, diagnostics := s.indexDocument(result.uri, source)
	diagnostics = append(diagnostics, result.diagnostics...)
	return s.notify("textDocument/publishDiagnostics", map[string]any{
		"uri":         result.uri,
		"diagnostics": diagnostics,
	})
}

func (s *server) notify(method string, params any) error {
	payload := map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
		"params":  params,
	}
	return writeMessage(s.writer, payload)
}

func (s *server) respond(id json.RawMessage, result any) error {
	return writeMessage(s.writer, successResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
	})
}

func (s *server) respondError(id json.RawMessage, code int, message string) error {
	if len(id) == 0 {
		return nil
	}
	return writeMessage(s.writer, response{
		JSONRPC: "2.0",
		ID:      id,
		Error: &responseError{
			Code:    code,
			Message: message,
		},
	})
}

func readMessage(r *bufio.Reader) ([]byte, error) {
	contentLength := -1
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return nil, err
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			break
		}
		parts := strings.SplitN(line, ":", 2)
		if len(parts) != 2 {
			continue
		}
		if strings.EqualFold(parts[0], "Content-Length") {
			if _, err := fmt.Sscanf(strings.TrimSpace(parts[1]), "%d", &contentLength); err != nil {
				return nil, err
			}
		}
	}

	if contentLength < 0 {
		return nil, io.ErrUnexpectedEOF
	}
	if contentLength > maxLSPMessageBytes {
		return nil, fmt.Errorf("lsp: Content-Length %d exceeds max %d", contentLength, maxLSPMessageBytes)
	}

	payload := make([]byte, contentLength)
	if _, err := io.ReadFull(r, payload); err != nil {
		return nil, err
	}
	return payload, nil
}

func documentEndPosition(source string) Position {
	line, col := 0, 0
	for _, r := range source {
		if r == '\n' {
			line++
			col = 0
		} else if r >= 0x10000 {
			col += 2
		} else {
			col++
		}
	}
	return Position{Line: line, Character: col}
}

func writeMessage(w io.Writer, payload any) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "Content-Length: %d\r\n\r\n", len(data)); err != nil {
		return err
	}
	_, err = w.Write(data)
	return err
}

func isGoURI(uri string) bool { return strings.HasSuffix(uri, ".go") }

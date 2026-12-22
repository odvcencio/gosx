# GoSX VS Code Extension

This extension provides:

- native GSX language registration for `.gsx` files
- TextMate syntax highlighting
- `gosx lsp` language-server integration for diagnostics, formatting, hover,
  completion, go to definition, find references, rename, workspace symbols,
  signature help, document highlight and quick fixes

Rename edits `.gsx` and `.go` files together. It refuses when the result would
not type check or would change what a reference means, and it never edits
generated files. Unsaved `.gsx` and `.go` changes are included.

Usage:

1. Install dependencies in this folder: `npm install`
2. Open this folder in VS Code
3. Run the extension in a development host

The extension starts the GoSX language server by launching:

```bash
gosx lsp
```

If `gosx` is not on your `PATH`, set `gosx.languageServer.path` in VS Code settings.

`extension.js` is generated from `extension.ts`. Edit the TypeScript, then run
`make build-bootstrap` from the repository root.

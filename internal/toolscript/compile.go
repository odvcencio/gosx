// Package toolscript compiles embedded TypeScript for tools and test binaries.
// Runtime packages must use built runtime assets instead of importing this package.
package toolscript

import (
	"fmt"
	"strings"

	"github.com/evanw/esbuild/pkg/api"
)

// Compile strips TypeScript from a standalone browser script. Invalid embedded
// source is a programming error, so diagnostics panic before script injection.
func Compile(source, name string) string {
	result := api.Transform(source, api.TransformOptions{
		Loader: api.LoaderTS, Sourcefile: name, Target: api.ES2022,
		TsconfigRaw: `{"compilerOptions":{"useDefineForClassFields":true}}`,
	})
	if len(result.Errors) != 0 {
		messages := api.FormatMessages(result.Errors, api.FormatMessagesOptions{Kind: api.ErrorMessage})
		panic(fmt.Sprintf("compile tool script %s: %s", name, strings.Join(messages, "\n")))
	}
	return string(result.Code)
}

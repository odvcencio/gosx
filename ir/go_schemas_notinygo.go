//go:build !tinygo

package ir

import (
	"go/build"
	"path/filepath"

	"m31labs.dev/gosx/internal/strictcomponent"
)

func readGoStructSchemas(path, packageName string) (GoStructSchemas, error) {
	return readGoStructSchemasWithContext(path, packageName, build.Default)
}

func readGoStructSchemasWithContext(path, packageName string, ctx build.Context) (GoStructSchemas, error) {
	files, err := strictcomponent.ReadGoSchemaDirWithContext(ctx, filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	return strictcomponent.MergeGoSchemaFiles(files, nil)[packageName], nil
}

// FieldAliases applies the strict component's HTML attribute spelling rules
// to explicitly declared exported Go field names.
func FieldAliases(types map[string]string) map[string]string {
	fields := make(map[string]string, len(types))
	for field := range types {
		fields[field] = field
		alias := lowerCamelInitialism(field)
		if prior, exists := fields[alias]; exists && prior != field {
			fields[alias] = ""
		} else if !exists {
			fields[alias] = field
		}
	}
	return fields
}

package ir

import (
	"path/filepath"

	"m31labs.dev/gosx/internal/strictcomponent"
)

// GoStructSchemas contains the exported, explicitly declared fields of
// companion Go structs. Field types are spelled as in the declaration.
type GoStructSchemas map[string]map[string]string

func readGoStructSchemas(path, packageName string) (GoStructSchemas, error) {
	files, err := strictcomponent.ReadGoSchemaDir(filepath.Dir(path))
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

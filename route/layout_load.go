package route

import (
	"maps"
	"path/filepath"
	"reflect"
	"strings"
)

type fileLayoutModule struct {
	page   FilePage
	module FileModule
}

func resolvePageLayoutModules(registry *FileModuleRegistry, root string, layouts []string) []fileLayoutModule {
	if len(layouts) == 0 {
		return nil
	}
	out := make([]fileLayoutModule, 0, len(layouts))
	for _, layoutFile := range layouts {
		abs, err := filepath.Abs(layoutFile)
		if err != nil {
			abs = layoutFile
		}
		out = append(out, fileLayoutModule{
			page:   layoutFilePage(root, abs),
			module: resolveLayoutModule(registry, root, abs),
		})
	}
	return out
}

func routeDataToMap(v any) map[string]any {
	if v == nil {
		return nil
	}
	rv := reflect.ValueOf(v)
	for rv.Kind() == reflect.Ptr || rv.Kind() == reflect.Interface {
		if rv.IsNil() {
			return nil
		}
		rv = rv.Elem()
	}
	switch rv.Kind() {
	case reflect.Map:
		if rv.Type().Key().Kind() != reflect.String {
			return nil
		}
		out := make(map[string]any, rv.Len())
		iter := rv.MapRange()
		for iter.Next() {
			out[iter.Key().String()] = iter.Value().Interface()
		}
		return out
	case reflect.Struct:
		rt := rv.Type()
		out := make(map[string]any, rt.NumField())
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			if f.PkgPath != "" {
				continue
			}
			val := rv.Field(i).Interface()
			if f.Anonymous {
				for k, subVal := range routeDataToMap(val) {
					if _, exists := out[k]; !exists {
						out[k] = subVal
					}
				}
			}
			out[f.Name] = val
			if tag := f.Tag.Get("json"); tag != "" {
				name := strings.Split(tag, ",")[0]
				if name != "" && name != "-" {
					if _, exists := out[name]; !exists {
						out[name] = val
					}
				}
			}
		}
		return out
	}
	return nil
}

func mergeRouteLoadData(base, overlay any) any {
	if overlay == nil {
		return base
	}
	if base == nil {
		return overlay
	}
	baseMap := routeDataToMap(base)
	overlayMap := routeDataToMap(overlay)
	if baseMap == nil {
		return overlay
	}
	if overlayMap == nil {
		return base
	}
	merged := make(map[string]any, len(baseMap)+len(overlayMap))
	maps.Copy(merged, baseMap)
	maps.Copy(merged, overlayMap)
	return merged
}

func forwardStrictStructProps(base, target any) any {
	if target == nil {
		return base
	}
	if base == nil {
		return target
	}
	baseMap := routeDataToMap(base)
	if len(baseMap) == 0 {
		return target
	}
	rv := reflect.ValueOf(target)
	wasPtr := false
	for rv.Kind() == reflect.Ptr {
		if rv.IsNil() {
			return target
		}
		wasPtr = true
		rv = rv.Elem()
	}
	if rv.Kind() == reflect.Map {
		return mergeRouteLoadData(base, target)
	}
	if rv.Kind() != reflect.Struct {
		return target
	}
	var explicit map[string]bool
	if ep, ok := target.(interface{ ExplicitFields() map[string]bool }); ok {
		explicit = ep.ExplicitFields()
	}
	cp := reflect.New(rv.Type()).Elem()
	cp.Set(rv)
	rt := rv.Type()
	for i := 0; i < rt.NumField(); i++ {
		f := rt.Field(i)
		if f.PkgPath != "" {
			continue
		}
		if explicit[f.Name] {
			continue
		}
		fv := cp.Field(i)
		if !fv.CanSet() || !fv.IsZero() {
			continue
		}
		raw, ok := baseMap[f.Name]
		if !ok || raw == nil {
			continue
		}
		val := reflect.ValueOf(raw)
		if f.Type.Kind() == reflect.Ptr && val.Type().Kind() != reflect.Ptr {
			elem := f.Type.Elem()
			if val.Type().AssignableTo(elem) {
				ptr := reflect.New(elem)
				ptr.Elem().Set(val)
				fv.Set(ptr)
			} else if val.Type().ConvertibleTo(elem) {
				ptr := reflect.New(elem)
				ptr.Elem().Set(val.Convert(elem))
				fv.Set(ptr)
			}
			continue
		}
		if val.Type().AssignableTo(f.Type) {
			fv.Set(val)
		} else if val.Type().ConvertibleTo(f.Type) {
			fv.Set(val.Convert(f.Type))
		}
	}
	if wasPtr {
		ptr := reflect.New(rv.Type())
		ptr.Elem().Set(cp)
		return ptr.Interface()
	}
	return cp.Interface()
}

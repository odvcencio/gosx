package selenabuild

import (
	"fmt"
	"reflect"

	"m31labs.dev/selena/ir"
	"m31labs.dev/selena/result"
)

// CapabilityDiagnostic describes a capability that prevents a target backend
// from emitting a module.
type CapabilityDiagnostic struct {
	Target  result.Target
	Feature string
	Message string
}

// CapabilityNegotiationReport contains the requirements found in a module and
// target-specific limitations. Unsupported targets are reported rather than
// failing the whole negotiation so callers can still use supported outputs.
type CapabilityNegotiationReport struct {
	Capabilities       BackendCapabilities
	Targets            []result.Target
	UnsupportedTargets []result.Target
	Diagnostics        []CapabilityDiagnostic
}

// InspectModuleCapabilities infers backend requirements from the types,
// resources, and expressions stored in a Selena module. The recursive walk
// covers module uniforms (including array uniforms), stage inputs and outputs,
// fragment outputs, and stage/function expression bodies without depending on
// a particular IR declaration layout.
func InspectModuleCapabilities(m ir.Module) BackendCapabilities {
	return inspectTypedValue(m)
}

// EmitWithCapabilityNegotiation analyzes a module before selecting targets.
// Selena's GLSL family does not support subgroup operations or sampling from
// texture binding arrays, so those combinations are returned as diagnostics.
// Unknown targets are errors; unsupported known targets are non-fatal and are
// listed in the report.
func EmitWithCapabilityNegotiation(m ir.Module, targets []result.Target) (CapabilityNegotiationReport, error) {
	return capabilityNegotiationReport(InspectModuleCapabilities(m), targets)
}

func capabilityNegotiationReport(caps BackendCapabilities, targets []result.Target) (CapabilityNegotiationReport, error) {
	allTargets := result.AllTargets()
	requested := append([]result.Target(nil), targets...)
	for _, target := range requested {
		if !containsTarget(allTargets, target) {
			return CapabilityNegotiationReport{}, fmt.Errorf("selena: unknown target %q", target)
		}
	}

	report := CapabilityNegotiationReport{
		Capabilities:       caps,
		Targets:            requested,
		UnsupportedTargets: make([]result.Target, 0),
		Diagnostics:        make([]CapabilityDiagnostic, 0),
	}
	needsTextureArray := containsString(caps.RequiredWebGPUFeatures, "texture-binding-array")
	needsSubgroups := containsString(caps.RequiredWebGPUFeatures, "subgroups")
	for _, target := range requested {
		if target != result.TargetGLSL && target != result.TargetGLES {
			continue
		}
		unsupported := false
		if needsTextureArray {
			unsupported = true
			report.Diagnostics = append(report.Diagnostics, CapabilityDiagnostic{
				Target: target, Feature: "texture-binding-array",
				Message: fmt.Sprintf("target %s does not support sampling from texture binding arrays", target),
			})
		}
		if needsSubgroups {
			unsupported = true
			report.Diagnostics = append(report.Diagnostics, CapabilityDiagnostic{
				Target: target, Feature: "subgroups",
				Message: fmt.Sprintf("target %s does not support subgroup operations", target),
			})
		}
		if unsupported && !containsTarget(report.UnsupportedTargets, target) {
			report.UnsupportedTargets = append(report.UnsupportedTargets, target)
		}
	}
	return report, nil
}

func containsTarget(targets []result.Target, target result.Target) bool {
	for _, candidate := range targets {
		if candidate == target {
			return true
		}
	}
	return false
}

func containsString(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}

// typedCapabilityScan inspects the complete value graph of the Selena IR. The
// pinned IR represents some expressions as interface values and others through
// module-owned type tables; reflection follows both representations while
// avoiding cycles in pointer-linked types.
type typedCapabilityScan struct {
	f16         bool
	subgroups   bool
	sampleArray bool
	arrays      []ir.ResourceArray
	visited     map[uintptr]struct{}
}

func inspectTypedValue(value any) BackendCapabilities {
	scan := typedCapabilityScan{visited: make(map[uintptr]struct{})}
	scan.visit(reflect.ValueOf(value))
	// SampleArray is an expression over a texture binding array. It can occur
	// even when an IR producer has not attached a separate ResourceArray record.
	if scan.sampleArray {
		scan.arrays = append(scan.arrays, ir.ResourceArray{
			Kind: ir.ResourceTexture2D, DescriptorIndexing: true,
		})
	}
	var caps ir.Capability
	if scan.f16 {
		caps |= ir.CapabilityF16
	}
	if scan.subgroups {
		caps |= ir.CapabilitySubgroups
	}
	return NegotiateCapabilities(caps, scan.arrays)
}

func (scan *typedCapabilityScan) visit(value reflect.Value) {
	if !value.IsValid() {
		return
	}
	if value.CanInterface() {
		if typed, ok := value.Interface().(interface{ IsHalf() bool }); ok && typed.IsHalf() {
			scan.f16 = true
		}
		typ := value.Type()
		for typ.Kind() == reflect.Pointer {
			typ = typ.Elem()
		}
		if typ.PkgPath() == "m31labs.dev/selena/ir" {
			switch typ.Name() {
			case "SubgroupOp":
				scan.subgroups = true
			case "SampleArray":
				scan.sampleArray = true
			}
		}
		if resourceArray, ok := value.Interface().(ir.ResourceArray); ok {
			scan.arrays = append(scan.arrays, resourceArray)
		}
	}

	switch value.Kind() {
	case reflect.Interface:
		if !value.IsNil() {
			scan.visit(value.Elem())
		}
	case reflect.Pointer:
		if value.IsNil() {
			return
		}
		ptr := value.Pointer()
		if _, ok := scan.visited[ptr]; ok {
			return
		}
		scan.visited[ptr] = struct{}{}
		scan.visit(value.Elem())
	case reflect.Struct:
		for i := 0; i < value.NumField(); i++ {
			field := value.Type().Field(i)
			if field.PkgPath == "" {
				scan.visit(value.Field(i))
			}
		}
	case reflect.Slice, reflect.Array:
		for i := 0; i < value.Len(); i++ {
			scan.visit(value.Index(i))
		}
	case reflect.Map:
		iter := value.MapRange()
		for iter.Next() {
			scan.visit(iter.Key())
			scan.visit(iter.Value())
		}
	}
}

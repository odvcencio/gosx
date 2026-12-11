package new

import "m31labs.dev/gosx/route"

// FieldProps binds a native control to one named field in a route action.
type FieldProps struct {
	ID          string
	Name        string
	Label       string
	Kind        string
	Placeholder string
	Value       string
	Error       string
	Invalid     bool
	Required    bool
}

func bindField(form route.FormState, field FieldProps) FieldProps {
	if value, submitted := form.Values[field.Name]; submitted {
		field.Value = value
	}
	field.Error = form.FieldErrors[field.Name]
	field.Invalid = field.Error != ""
	return field
}

type SelectFieldProps struct {
	Field   FieldProps
	Options []SelectOption
}

type SelectOption struct {
	Value    string
	Label    string
	Selected bool
}

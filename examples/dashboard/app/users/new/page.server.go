package new

import (
	"log"
	"slices"
	"strings"

	"m31labs.dev/gosx/action"
	"m31labs.dev/gosx/examples/dashboard/app/users"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/server"
)

type NewUserProps struct {
	Form         route.FormState
	Name         FieldProps
	Email        FieldProps
	Role         SelectFieldProps
	HasCSRFToken bool
	HasMessage   bool
}

var userRoles = [...]SelectOption{
	{Value: "viewer", Label: "Viewer"},
	{Value: "editor", Label: "Editor"},
	{Value: "admin", Label: "Admin"},
}

func init() {
	if err := route.RegisterFileModuleHere(route.FileModuleOptions{
		Load: func(ctx *route.RouteContext, _ route.FilePage) (any, error) {
			form := ctx.FormState("createUser")
			selected := form.Values["role"]
			if !validRole(selected) {
				selected = userRoles[0].Value
			}
			roles := slices.Clone(userRoles[:])
			for i := range roles {
				roles[i].Selected = roles[i].Value == selected
			}
			return NewUserProps{
				Form: form,
				Name: bindField(form, FieldProps{
					ID: "new-user-name", Name: "name", Label: "Name", Kind: "text",
					Placeholder: "Full name", Required: true,
				}),
				Email: bindField(form, FieldProps{
					ID: "new-user-email", Name: "email", Label: "Email", Kind: "email",
					Placeholder: "email@example.com", Required: true,
				}),
				Role: SelectFieldProps{
					Field:   bindField(form, FieldProps{ID: "new-user-role", Name: "role", Label: "Role", Required: true}),
					Options: roles,
				},
				HasCSRFToken: form.CSRFToken != "",
				HasMessage:   form.Message != "",
			}, nil
		},
		Metadata: func(ctx *route.RouteContext, page route.FilePage, data any) (server.Metadata, error) {
			return server.Metadata{Title: server.Title{Absolute: "New User"}}, nil
		},
		Actions: route.FileActions{
			"createUser": func(ctx *action.Context) error {
				name := strings.TrimSpace(ctx.FormData["name"])
				email := strings.TrimSpace(ctx.FormData["email"])
				fieldErrors := map[string]string{}
				if name == "" {
					fieldErrors["name"] = "Name is required."
				}
				if email == "" {
					fieldErrors["email"] = "Email is required."
				}
				if !validRole(ctx.FormData["role"]) {
					fieldErrors["role"] = "Choose a role from the list."
				}
				if len(fieldErrors) > 0 {
					return action.Validation("Please correct the highlighted fields.", fieldErrors, ctx.FormData)
				}
				users.AddUser(name, email, ctx.FormData["role"])
				ctx.Redirect("/users")
				return nil
			},
		},
	}); err != nil {
		log.Fatal(err)
	}
}

func validRole(value string) bool {
	return slices.ContainsFunc(userRoles[:], func(role SelectOption) bool {
		return role.Value == value
	})
}

package new

import "m31labs.dev/gosx/route"

component Page(props: NewUserProps) {
	return <>
		<h1>New User</h1>
		<div class="card">
			<form method="post" action={props.Form.ActionURL}>
				<If cond={props.HasCSRFToken}>
					<input type="hidden" name="csrf_token" value={props.Form.CSRFToken} />
				</If>
				<TextField {...props.Name} />
				<TextField {...props.Email} />
				<SelectField {...props.Role} />
				<If cond={props.HasMessage}>
					<p class="form-status">{props.Form.Message}</p>
				</If>
				<button type="submit" class="btn btn-primary">Create User</button>
				<a href="/users" class="btn btn-cancel">Cancel</a>
			</form>
		</div>
	</>
}

component TextField(props: FieldProps) {
	return <div class="form-group">
		<label for={props.ID}>{props.Label}</label>
		<input
			id={props.ID}
			type={props.Kind}
			name={props.Name}
			placeholder={props.Placeholder}
			required={props.Required}
			value={props.Value}
			aria-invalid={props.Invalid ? "true" : nil}
			aria-describedby={props.Invalid ? props.ID + "-error" : nil}
		 />
		<FieldError {...props} />
	</div>
}

component SelectField(props: SelectFieldProps) {
	return <div class="form-group">
		<label for={props.Field.ID}>{props.Field.Label}</label>
		<select
			id={props.Field.ID}
			name={props.Field.Name}
			required={props.Field.Required}
			aria-invalid={props.Field.Invalid ? "true" : nil}
			aria-describedby={props.Field.Invalid ? props.Field.ID + "-error" : nil}
		>
			<Each of={props.Options} as="option">
				<option value={option.Value} selected={option.Selected}>{option.Label}</option>
			</Each>
		</select>
		<FieldError {...props.Field} />
	</div>
}

component FieldError(props: FieldProps) {
	return <If cond={props.Invalid}>
		<p id={props.ID + "-error"} class="form-error">{props.Error}</p>
	</If>
}

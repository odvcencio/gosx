package app

func Page() Node {
	return <dl>
		<dt>Name</dt>
		<dd>{data.user.name}</dd>
		<dt>City</dt>
		<dd title={data.user.address.city}>{data.user.address.city}</dd>
		<dt>Missing</dt>
		<dd data-x={data.user.nope}>{data.user.nope}</dd>
		<dt>Struct field</dt>
		<dd>{data.typed.Label}</dd>
		<dt>Total</dt>
		<dd>{data.total}</dd>
		<dt>Active</dt>
		<dd hidden={data.active} aria-hidden={data.active}>{data.active}</dd>
	</dl>
}

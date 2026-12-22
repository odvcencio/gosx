package app

func Page() Node {
	return <table>
		<tbody>
			<Each of={data.rows} as="row" index="i">
				<tr data-index={i} class={row.tone}>
					<td>{row.name}</td>
					<td>{row.count}</td>
					<td><a href={row.href} title={row.name}>Open</a></td>
				</tr>
			</Each>
		</tbody>
	</table>
}

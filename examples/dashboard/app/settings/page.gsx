package settings

func Page() Node {
	return <>
		<h1>Settings</h1>
		<div class="card">
			<h3>Application Settings</h3>
			<form method="post" action={actionPath("saveSettings")}>
				<div class="form-group">
					<label>Site Name</label>
					<input type="text" name="siteName" value={data.SiteName}></input>
				</div>
				<div class="form-group">
					<label>Theme</label>
					<select name="theme">
						<option value="light" selected={data.Theme == "light"}>Light</option>
						<option value="dark" selected={data.Theme == "dark"}>Dark</option>
					</select>
				</div>
				<div class="form-group">
					<label>Items per page</label>
					<input type="number" name="pageSize" value={data.PageSize} min="10" max="100"></input>
				</div>
				<If cond={action.message != ""}>
					<p class="form-status">{action.message}</p>
				</If>
				<button type="submit" class="btn btn-primary">Save Settings</button>
			</form>
		</div>
	</>
}

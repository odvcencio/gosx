package docs

func Page() Node {
	return <div class="docs-index">
		<section id="search" class="docs-search" aria-label="Search guides and demos">
			<form class="docs-search__form" method="get" action="/docs" role="search">
				<label for="docs-query" class="visually-hidden">Search guides and demos</label>
				<input
					id="docs-query"
					name="q"
					type="search"
					value={data.query}
					placeholder="Search guides and demos"
					maxlength="80"
					autocomplete="off"
				 />
				<button type="submit">Search</button>
			</form>
			<If cond={data.hasQuery}>
				<div class="docs-search__summary">
					<p role="status">{data.resultSummary}</p>
					<a href="/docs" data-gosx-link="true">Clear search</a>
				</div>
			</If>
			<If cond={data.hasDemos}>
				<section class="docs-matches" aria-label="Live demos">
					<h2>Live demos</h2>
					<div class="docs-examples">
						<Each of={data.demos} as="demo">
							<a href={"/demos/" + demo.Slug} data-gosx-native="true">
								<img src={demo.PosterPath} width="480" height="270" loading="lazy" alt="" />
								<span>{demo.Title}</span>
							</a>
						</Each>
					</div>
				</section>
			</If>
			<If cond={data.hasResults}>
				<section class="docs-matches" aria-label="Matching guides">
					<h2>Guides</h2>
					<ol class="docs-results">
						<Each of={data.results} as="result">
							<li class="docs-result">
								<a href={result.href} data-gosx-link="true">
									<small>{result.section}</small>
									<strong>{result.title}</strong>
									<span>{result.description}</span>
								</a>
								<details>
									<summary>Source and keywords</summary>
									<code>{result.source}</code>
									<p>{result.keywords}</p>
								</details>
							</li>
						</Each>
					</ol>
				</section>
			</If>
			<If cond={data.noResults}>
				<p class="docs-search__empty">
					Try fewer words, search for <a href="/docs?q=components">components</a> or
					<a href="/docs?q=scene3d">Scene3D</a>, or <a href="#browse">browse every guide</a>.
				</p>
			</If>
		</section>
		<If cond={data.startHere}>
			<section class="docs-start" aria-labelledby="start-here">
				<h2 id="start-here">Start here</h2>
				<div class="docs-start__paths">
					<a href="/docs/getting-started" data-gosx-link="true">
						<strong>Install GoSX</strong>
						<span>Run a starter app in three commands.</span>
					</a>
					<a href="/docs/your-first-app" data-gosx-link="true">
						<strong>Build your first app</strong>
						<span>Add a counter, a live hub and a 3D scene.</span>
					</a>
				</div>
				<div class="docs-examples">
					<a href="/docs/guides/smoke" data-gosx-link="true">
						<img src="/demos/posters/eulerian.webp" width="640" height="360" alt="" />
						<strong>Simulate smoke</strong>
						<span class="docs-example__outcome">Turn a Go fluid simulation into a moving plume.</span>
					</a>
					<a href="/docs/guides/deformables" data-gosx-link="true">
						<img src="/demos/posters/deformable.webp" width="640" height="360" alt="" />
						<strong>Explore cloth and contact</strong>
						<span class="docs-example__outcome">Drop fabric onto a moving collider.</span>
					</a>
				</div>
				<a class="docs-featured" href="/docs/scene3d-performance" data-gosx-link="true">
					<img src="/demos/posters/beacon.webp" width="640" height="360" alt="" />
					<span>
						<strong>Profile Blackglass Coast</strong>
						<span>Trace a frame from Go commands to the GPU.</span>
					</span>
				</a>
			</section>
		</If>
		<section id="browse" class="docs-directory" aria-labelledby="docs-directory-title">
			<h2 id="docs-directory-title">All guides</h2>
			<Each of={data.directorySections} as="section">
				<section class="docs-directory__section" aria-labelledby={section.id}>
					<h3 id={section.id}>{section.title}</h3>
					<ul>
						<Each of={section.entries} as="entry">
							<li>
								<a href={entry.href} data-gosx-link="true">
									<strong>{entry.title}</strong>
									<span>{entry.description}</span>
								</a>
							</li>
						</Each>
					</ul>
				</section>
			</Each>
		</section>
	</div>
}

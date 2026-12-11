package docs

func Layout() Node {
	return <div>
		<a class="skip-link" href="#docs-content">Skip to documentation</a>
		<section class={docsSectionClassName}>
			<div class="docs-grid">
				<aside class="docs-rail" aria-label="Documentation navigation">
					<input
						type="checkbox"
						id="docs-guide-toggle"
						class="docs-guide-toggle visually-hidden"
						aria-label="Show the guide index"
					 />
					<label for="docs-guide-toggle" class="docs-guide-summary">Guide index</label>
					<nav class="docs-guide-navigation" aria-label="All documentation guides">
						<a href="/docs" data-gosx-link="true" class={docsIndexClassName} aria-current={docsIndexCurrent}>
							<span>All guides</span>
						</a>
						<Each of={docsNavigation} as="section">
							<section class="docs-guide-group" aria-label={section.title}>
								<h2>{section.title}</h2>
								<Each of={section.entries} as="entry">
									<a
										href={entry.href}
										data-gosx-link="true"
										class={entry.className}
										aria-current={entry.ariaCurrent}
									>{entry.title}</a>
								</Each>
							</section>
						</Each>
					</nav>
				</aside>
				<aside class="docs-outline" aria-label="Page outline">
					<input
						type="checkbox"
						id="docs-outline-toggle"
						class="docs-outline-toggle visually-hidden"
						aria-label="Show page outline"
					 />
					<label for="docs-outline-toggle" class="docs-guide-summary">On this page</label>
					<nav id="toc" class="docs-page-toc" aria-label="On this page">
						<p>On this page</p>
						<Each of={data.toc} as="entry">
							<a href={entry.href} class="toc-link">{entry.label}</a>
						</Each>
						<a class="toc-top" href="#docs-content">Back to top ↑</a>
					</nav>
				</aside>
				<article id="docs-content" class="docs-content prose" tabindex="-1">
					<header class="docs-header">
						<h1 class="docs-header__title">{data.title}</h1>
						<p class="docs-header__description">{data.description}</p>
						<If cond={docsLiveDemo != nil}>
							<a
								class="docs-header__live"
								href={docsLiveDemo.href}
								data-gosx-native={docsLiveDemo.native}
								data-gosx-link="true"
							>
								<span class="docs-header__live-kicker">See it live</span>
								<span class="docs-header__live-title">{docsLiveDemo.title}</span>
								<span aria-hidden="true">↗</span>
							</a>
						</If>
					</header>
					<Slot />
					<footer class="docs-footer">
						<a class="docs-return" href="#docs-content">Back to top ↑</a>
						<If cond={docsSourceURL != nil}>
							<a href={docsSourceURL} rel="noopener" class="docs-footer__source">
								<span>Page source</span>
								<code>{docsSourcePath}</code>
							</a>
						</If>
						<If cond={docsPrevious != nil}>
							<a
								href={docsPrevious.href}
								data-gosx-link="true"
								class="docs-footer__link docs-footer__link--prev"
							>
								{docsPrevious.label}
							</a>
						</If>
						<If cond={docsNext != nil}>
							<a href={docsNext.href} data-gosx-link="true" class="docs-footer__link docs-footer__link--next">
								{docsNext.label}
							</a>
						</If>
					</footer>
				</article>
			</div>
		</section>
	</div>
}

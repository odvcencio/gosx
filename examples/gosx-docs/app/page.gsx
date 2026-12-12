package docs

func Page() Node {
	return <div class="home">
		<section class="hero" aria-labelledby="home-title">
			<div class="hero__scene" aria-hidden="true" inert>
				<Scene3D {...data.heroScene} />
			</div>
			<div class="home-inner hero__content">
				<div>
					<h1 id="home-title" class="chrome-text">GoSX</h1>
					<p class="hero__tagline">Build the web in Go.</p>
					<p class="hero__intro">
						Render HTML on the server. Add interactive components, shared state or a 3D scene where you need them.
					</p>
					<div class="hero__actions">
						<a href="/docs/getting-started" data-gosx-link="true" class="btn btn--gold">Get started</a>
						<a href="/docs" data-gosx-link="true" class="btn btn--ghost">Browse guides</a>
					</div>
				</div>
				<div class="hero__quickstart">
					<h2>Run your first app</h2>
					{CodeBlock("bash", data.commands)}
					<a href="/demos/playground" data-gosx-native="true">Try the compiler in your browser ↗</a>
				</div>
			</div>
		</section>
		<section class="home-inner home-section" aria-labelledby="live-title">
			<header class="home-heading">
				<h2 id="live-title">Scene3D in action</h2>
				<a href="/demos" data-gosx-link="true">All demos →</a>
			</header>
			<div class="home-scenes">
				<Each of={data.scenes} as="scene">
					<article>
						<a class="home-scene" href={scene.href} data-gosx-native="true">
							<img src={scene.poster} width="960" height="600" loading="lazy" decoding="async" alt="" />
							<h3>{scene.title} <span aria-hidden="true">↗</span></h3>
						</a>
						<p>{scene.description}</p>
						<a href={scene.guide} data-gosx-link="true">{scene.lesson} →</a>
					</article>
				</Each>
			</div>
		</section>
		<section class="home-inner home-section" aria-labelledby="learn-title">
			<header class="home-heading">
				<h2 id="learn-title">Learn by building</h2>
				<a href="/docs#search">Search the docs →</a>
			</header>
			<Each of={data.projects} as="project">
				<div class="home-project">
					<h3><a href={project.guide} data-gosx-link="true">{project.title}</a></h3>
					<p>{project.description}</p>
					<a href={project.href} data-gosx-native="true">{project.example} ↗</a>
				</div>
			</Each>
		</section>
	</div>
}

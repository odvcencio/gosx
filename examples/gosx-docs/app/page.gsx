package docs

func Page() Node {
	return <div class="home">
		<section class="hero" aria-labelledby="home-title">
			<div class="hero__scene" aria-hidden="true" inert>
				<span class="hero__orbit" aria-hidden="true">
					<span class="hero__orbit-planet"></span>
					<span class="hero__orbit-track hero__orbit-track--a"></span>
					<span class="hero__orbit-track hero__orbit-track--b"></span>
					<span class="hero__orbit-ring"></span>
					<span class="hero__orbit-moon hero__orbit-moon--turquoise"></span>
					<span class="hero__orbit-moon hero__orbit-moon--ivory"></span>
					<span class="hero__orbit-star hero__orbit-star--a"></span>
					<span class="hero__orbit-star hero__orbit-star--b"></span>
					<span class="hero__orbit-star hero__orbit-star--c"></span>
					<span class="hero__orbit-star hero__orbit-star--d"></span>
				</span>
				<Scene3D {...data.heroScene} />
			</div>
			<div class="home-inner hero__content">
				<div class="hero__copy">
					<h1 id="home-title" class="chrome-text">GoSX</h1>
					<p class="hero__tagline">Build a form. Or a solar system.</p>
					<p class="hero__intro">
						GoSX is a web framework for Go. Render HTML on the server, wire up a shared editor, or put a planet in orbit.
					</p>
					<div class="hero__actions">
						<a href="/docs/getting-started" data-gosx-link="true" class="btn btn--gold">Get started</a>
						<a href="/demos" data-gosx-link="true" class="btn btn--ghost">Explore demos</a>
					</div>
					<p class="hero__guides"><a href="/docs" data-gosx-link="true">Browse guides →</a></p>
				</div>
			</div>
			<a class="hero__caption" href="/docs/scene3d" data-gosx-link="true">Built with <span>Scene3D</span> ↗</a>
		</section>
		<section class="home-inner hero__quickstart" aria-labelledby="quickstart-title">
			<h2 id="quickstart-title">Run your first app</h2>
			{CodeBlock("bash", data.commands)}
			<a href="/demos/playground" data-gosx-native="true">Try the compiler in your browser ↗</a>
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

package counter

type PageProps struct {
	Count    int
	PrevHref string
	NextHref string
	CanPrev  bool
	CanNext  bool
}

component Page(props: PageProps) {
	return <main class="container">
		<p class="eyebrow">GoSX / no client JavaScript</p>
		<h1>Counter</h1>
		<p>Each link is a full page load. The count lives in the URL, and the loader reads it on every request.</p>
		<nav aria-label="Examples">
			<a href="/">Home</a>
			<a href="/counter">Counter</a>
		</nav>
		<section class="panel">
			<div class="counter">
				<If cond={props.CanPrev}><a href={props.PrevHref} aria-label="Subtract one">[ - ]</a></If><If cond={props.CanPrev == false}><span aria-disabled="true">[ - ]</span></If>
				<span class="count">{props.Count}</span>
				<If cond={props.CanNext}><a href={props.NextHref} aria-label="Add one">[ + ]</a></If><If cond={props.CanNext == false}><span aria-disabled="true">[ + ]</span></If>
			</div>
		</section>
	</main>
}

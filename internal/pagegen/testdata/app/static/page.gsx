package app

func Page() Node {
	return <article class="prose">
		<h1>A mostly static page &amp; its "quotes"</h1>
		<p>The first paragraph has <strong>strong</strong> and <em>emphasised</em> words.</p>
		<p>The second paragraph links <a href="/rows">to the table</a>.</p>
		<ul>
			<li>One</li>
			<li>Two</li>
			<li>Three</li>
		</ul>
		<img src="/a.png" alt="A" />
		<input type="checkbox" checked />
		<footer>Written for the tests.</footer>
	</article>
}

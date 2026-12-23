package app

func Local(props any) Node {
	return <div title={props.title} class={props.title}>
		<h2>{props.title}</h2>
		{children}
	</div>
}

func Page() Node {
	return <main title="back\slash &amp; 'quoted'" data-static="é ü &lt;tag&gt;">
		<p>{data.v}</p>
		<p title={data.v} data-x={data.v} class={data.v} style={data.v}>attributes</p>
		<a href={data.v} ping={data.v}>link</a>
		<img src={data.v} srcset={data.v} alt={data.v} />
		<form action={data.v} method="post"><input value={data.v} formaction={data.v} /></form>
		<p {...data.spread}>spread</p>
		<a {...data.spread}>spread link</a>
		<Link href={data.v} class={data.v} {...data.spread}>managed link</Link>
		<Form action={data.v}><button>send</button></Form>
		<ActionForm actionName={data.v}></ActionForm>
		<Each of={data.list} as="item" index="i"><i data-i={i} title={item}>{item}</i></Each>
		<If when={data.v} fallback={data.v}><b>{data.v}</b></If>
		<Local title={data.v}><em>{data.v}</em></Local>
		<script type="application/json">{data.v}</script>
		<style>{data.v}</style>
		<textarea>{data.v}</textarea>
		<template><p>{data.v}</p></template>
		{data.node}
	</main>
}

package markup

// ViewTransitionName sets the CSS View Transitions name for an element. The
// browser's native view-transition machinery reads this CSS property directly.
func ViewTransitionName(name string) Attribute {
	return Attr("style", "view-transition-name: "+name)
}

// ViewTransitionClass sets the CSS View Transitions class for an element.
func ViewTransitionClass(class string) Attribute {
	return Attr("style", "view-transition-class: "+class)
}

// SoftNavViewTransition opts a managed navigation link into a same-document
// View Transition, matching navigation.ts's data-gosx-view-transition flag.
func SoftNavViewTransition() Attribute {
	return BoolAttr("data-gosx-view-transition")
}

// PrefetchOnHover opts a managed link into intent prefetching. The navigation
// host uses intent for pointer/keyboard intent and respects coarse pointers.
func PrefetchOnHover() Attribute {
	return Attr("data-gosx-prefetch", "intent")
}

// PrefetchOnVisible opts a managed link into render-time prefetching, the
// navigation host's eager mode for links discovered as the page is rendered.
func PrefetchOnVisible() Attribute {
	return Attr("data-gosx-prefetch", "render")
}

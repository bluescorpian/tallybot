<script lang="ts">
	import { Select as SelectPrimitive } from "bits-ui";
	import { cn, type WithoutChild } from "$lib/utils.js";
	import type { WithoutChildrenOrChild } from "$lib/utils.js";
	import SelectPortal from "./select-portal.svelte";
	import SelectScrollDownButton from "./select-scroll-down-button.svelte";
	import SelectScrollUpButton from "./select-scroll-up-button.svelte";
	import type { ComponentProps } from "svelte";

	let {
		ref = $bindable(null),
		class: className,
		sideOffset = 4,
		portalProps,
		children,
		preventScroll = true,
		// clear of the titlebar, which is drawn over everything
		collisionPadding = { top: 52, right: 8, bottom: 8, left: 8 },
		...restProps
	}: WithoutChild<SelectPrimitive.ContentProps> & {
		portalProps?: WithoutChildrenOrChild<ComponentProps<typeof SelectPortal>>;
	} = $props();
</script>

<SelectPortal {...portalProps}>
	<!-- Off: bits-ui otherwise makes the whole content user-select: text while the pointer
	     is down, defeating the app's selection policy (docs/design.md, "Text selection"). -->
	<SelectPrimitive.Content
		bind:ref
		preventOverflowTextSelection={false}
		{sideOffset}
		{preventScroll}
		{collisionPadding}
		data-slot="select-content"
		class={cn(
			"text-popover-foreground data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 ring-foreground/5 dark:ring-foreground/10 min-w-36 rounded-lg shadow-lg ring-1 duration-100 z-50 max-h-[min(18rem,var(--bits-select-content-available-height))] p-1 origin-(--bits-select-content-transform-origin) overflow-x-hidden overflow-y-auto animate-none! relative bg-popover **:data-[slot$=-item]:focus:bg-foreground/10 **:data-[slot$=-item]:data-highlighted:bg-foreground/10 **:data-[slot$=-separator]:bg-foreground/5 **:data-[slot$=-trigger]:focus:bg-foreground/10 **:data-[slot$=-trigger]:aria-expanded:bg-foreground/10! **:data-[variant=destructive]:focus:bg-foreground/10! **:data-[variant=destructive]:text-accent-foreground! **:data-[variant=destructive]:**:text-accent-foreground!",
			className
		)}
		{...restProps}
	>
		<SelectScrollUpButton />
		<!-- The arrows float over the list (they would shrink it mid-scroll otherwise); the scroll
		     padding keeps the highlighted row clear of them. -->
		<SelectPrimitive.Viewport
			class={cn(
				"h-(--bits-select-anchor-height) w-full min-w-[calc(var(--bits-select-anchor-width)-0.5rem)] scroll-py-7"
			)}
		>
			{@render children?.()}
		</SelectPrimitive.Viewport>
		<SelectScrollDownButton />
	</SelectPrimitive.Content>
</SelectPortal>

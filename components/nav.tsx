"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useApp, useNeedsKey } from "./app-context";
import { ThemeSwitch } from "./theme-switch";
import { Button, cx } from "./ui";

const LINKS: { href: string; label: string; short?: string }[] = [
	{ href: "/", label: "Capture" },
	{ href: "/bank", label: "Experience bank", short: "Bank" },
	{ href: "/graph", label: "Graph" },
	{ href: "/essays", label: "Essays" },
	{ href: "/settings", label: "Settings" },
];

function isActive(pathname: string, href: string): boolean {
	return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

/** The top bar: wordmark, five destinations, and the model in use. On narrow
 *  screens the destinations get a row of their own; --bar-height is the first
 *  row, and the whole bar on wide ones. */
export function Nav() {
	const pathname = usePathname();
	const { view, loadError, refresh } = useApp();
	const needsKey = useNeedsKey();

	return (
		<>
			<header className="sticky top-0 z-(--z-sticky-nav) border-b border-rule bg-paper/95 backdrop-blur-sm">
				<div className="container flex flex-wrap items-center gap-x-6 lg:h-(--bar-height) lg:flex-nowrap">
					<Link href="/" className="flex h-(--bar-height) shrink-0 items-center gap-2 font-display text-lg font-semibold tracking-tight no-underline" aria-label="EssayHarness, home">
						<img src="/logo.svg" alt="" width={28} height={28} className="rounded-md" />
						EssayHarness
					</Link>
					<nav aria-label="Main" className="order-last w-full pb-2 lg:order-none lg:w-auto lg:flex-1 lg:pb-0">
						<ul className="flex flex-wrap items-center gap-1 lg:flex-nowrap">
							{LINKS.map((link) => {
								const active = isActive(pathname, link.href);
								return (
									<li key={link.href}>
										<Link
											href={link.href}
											aria-current={active ? "page" : undefined}
											className={cx(
												"block rounded-(--radius-input) px-2 py-1.5 text-sm whitespace-nowrap sm:px-3 no-underline transition-colors duration-(--dur-micro)",
												active ? "bg-accent-wash text-accent" : "text-ink-2 hover:bg-paper-3 hover:text-ink active:bg-paper-3",
											)}
										>
											{link.short ? (
												<>
													<span className="sm:hidden">{link.short}</span>
													<span className="max-sm:hidden">{link.label}</span>
												</>
											) : (
												link.label
											)}
										</Link>
									</li>
								);
							})}
						</ul>
					</nav>
					<div className="ml-auto shrink-0">
						<ThemeSwitch />
					</div>
					{view && !loadError && !needsKey && (
						<span className="mono hidden max-w-[16rem] min-w-0 truncate text-xs text-muted lg:block" title={`The writing model: ${view.settings.mainModel.model}`}>
							{view.settings.mainModel.model}
						</span>
					)}
				</div>
			</header>
			{loadError ? (
				<div role="alert" className="border-b border-rule bg-error-wash text-sm text-error">
					<div className="container flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
						{loadError}
						<Button size="sm" onClick={() => void refresh()}>
							Try again
						</Button>
					</div>
				</div>
			) : needsKey ? (
				<div className="border-b border-rule bg-warn-wash text-sm">
					<div className="container py-2">
						<Link href="/settings" className="link text-warn">
							Add an API key to start writing
						</Link>
					</div>
				</div>
			) : null}
		</>
	);
}

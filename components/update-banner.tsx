"use client";

import { useEffect, useState } from "react";
import type { UpdateInfo } from "@/lib/types";
import { Button } from "./ui";

const DISMISS_KEY = "eh-update-dismissed";

/** A slim notice under the top bar when a newer EssayHarness is out.
 * Dismissing hides it for that version only; the next release re-shows it.
 * In the desktop app the download button hands the installer to the app
 * itself, which saves it and offers to open it when it arrives. */
export function UpdateBanner() {
	const [info, setInfo] = useState<UpdateInfo | null>(null);
	const [dismissed, setDismissed] = useState(true);

	useEffect(() => {
		let live = true;
		fetch("/api/update-check")
			.then((r) => r.json())
			.then(({ update }: { update: UpdateInfo }) => {
				if (!live || !update.updateAvailable || !update.latest) return;
				setInfo(update);
				setDismissed(window.localStorage.getItem(DISMISS_KEY) === update.latest);
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, []);

	if (!info || dismissed) return null;

	const dismiss = () => {
		window.localStorage.setItem(DISMISS_KEY, info.latest ?? "");
		setDismissed(true);
	};

	return (
		<div className="border-b border-rule bg-accent-wash">
			<div className="container flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5 text-sm">
				<p className="text-ink">
					<strong>EssayHarness {info.latest} is available.</strong>
					{info.current ? <span className="text-muted"> You have {info.current}.</span> : null}
				</p>
				<span className="flex items-center gap-3">
					{/* The installer link stays in this window, where the desktop app catches the download. Pages open outside it. */}
					<a
						href={info.downloadUrl ?? info.releaseUrl ?? "#"}
						{...(info.downloadUrl ? {} : { target: "_blank", rel: "noreferrer" })}
						className="font-medium text-accent-deep underline"
					>
						{info.downloadUrl ? "Download the update" : "See the release"}
					</a>
					{info.downloadUrl && info.releaseUrl ? (
						<a href={info.releaseUrl} target="_blank" rel="noreferrer" className="text-muted underline">
							What changed
						</a>
					) : null}
					<Button variant="ghost" size="sm" onClick={dismiss}>
						Dismiss
					</Button>
				</span>
			</div>
		</div>
	);
}

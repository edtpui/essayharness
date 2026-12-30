"use client";

import { useEffect, useState } from "react";
import type { UpdateInfo } from "@/lib/types";
import { Button } from "./ui";

/** The Settings home for updates: the running version, a check button, and
 * the download when one is waiting. The automatic check behind the top-bar
 * notice runs on its own; this is the by-hand version. */
export function UpdateSection() {
	const [info, setInfo] = useState<UpdateInfo | null>(null);
	const [checking, setChecking] = useState(false);

	useEffect(() => {
		fetch("/api/update-check")
			.then((r) => r.json())
			.then(({ update }: { update: UpdateInfo }) => setInfo(update))
			.catch(() => {});
	}, []);

	const check = async () => {
		setChecking(true);
		try {
			const res = await fetch("/api/update-check?force=1");
			const { update } = (await res.json()) as { update: UpdateInfo };
			setInfo(update);
		} catch {
			/* the previous result stays on screen */
		} finally {
			setChecking(false);
		}
	};

	return (
		<div className="panel px-3 py-3 text-sm">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
				<p className="text-ink">
					You are running <strong>EssayHarness {info?.current ?? "…"}</strong>
					{info?.latest ? <span className="text-muted">. The newest release is {info.latest}.</span> : null}
				</p>
				<Button size="sm" busy={checking} onClick={check}>
					Check for updates
				</Button>
			</div>
			{info?.updateAvailable ? (
				<p className="mt-2 text-ink">
					Version {info.latest} is ready.{" "}
					{/* The installer link stays in this window, where the desktop app catches the download. Pages open outside it. */}
					<a
						href={info.downloadUrl ?? info.releaseUrl ?? "#"}
						{...(info.downloadUrl ? {} : { target: "_blank", rel: "noreferrer" })}
						className="font-medium text-accent-deep underline"
					>
						{info.downloadUrl ? "Download the update" : "See the release"}
					</a>
					{info.downloadUrl ? <span className="text-muted"> Installing it keeps your experience bank, essays, and settings.</span> : null}
				</p>
			) : info?.error ? (
				<p className="mt-2 text-muted">{info.error}</p>
			) : info?.latest ? (
				<p className="mt-2 text-muted">You are up to date.</p>
			) : null}
		</div>
	);
}

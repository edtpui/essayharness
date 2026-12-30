"use client";

import { useState } from "react";
import { api, messageOf } from "@/lib/api";
import type { TrashItem } from "@/lib/types";
import { Notice } from "./ui";

export type Deleted = Pick<TrashItem, "collection" | "id" | "title">;

/** Offers to bring back what was just deleted. */
export function UndoDelete({ item, onDone, className }: { item: Deleted; onDone: (restored: boolean) => void; className?: string }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const undo = async () => {
		setBusy(true);
		setError(null);
		try {
			await api("/api/trash/restore", { body: { collection: item.collection, id: item.id } });
			onDone(true);
		} catch (err) {
			setError(messageOf(err));
			setBusy(false);
		}
	};

	return (
		<Notice tone={error ? "error" : "info"} className={className}>
			{error ?? `Deleted "${item.title}".`}{" "}
			<button type="button" className="underline" onClick={undo} disabled={busy}>
				{error ? "Try again" : "Undo"}
			</button>{" "}
			<button type="button" className="ml-2 underline" onClick={() => onDone(false)}>
				Dismiss
			</button>
		</Notice>
	);
}

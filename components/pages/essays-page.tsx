"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, messageOf } from "@/lib/api";
import { NEW_BRIEF_KEY } from "@/lib/brief";
import { takeDeleted, type DeletedEssay } from "@/lib/deleted-essay";
import { drafts } from "@/lib/drafts";
import type { Essay, Limit } from "@/lib/types";
import { formatDate, formatLimit } from "@/lib/text";
import { BriefForm } from "../brief-form";
import { Badge, Button, EmptyState, Notice, PageHeader } from "../ui";
import { UndoDelete } from "../undo-delete";

interface EssaySummary {
	id: string;
	title: string;
	scholarship: string;
	limit: Limit | null;
	questions: number;
	updatedAt: string;
	planned: boolean;
	openQuestions: number;
	versions: number;
	latestLength: { count: number; unit: "words" | "characters"; over: boolean } | null;
}

export function EssaysPage() {
	const router = useRouter();
	const [list, setList] = useState<EssaySummary[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [unreadable, setUnreadable] = useState<string[]>([]);
	const [creating, setCreating] = useState(false);
	const [deleted, setDeleted] = useState<DeletedEssay | null>(null);

	const load = useCallback(async () => {
		try {
			const data = await api<{ essays: EssaySummary[]; unreadable?: string[] }>("/api/essays");
			setList(data.essays);
			setUnreadable(data.unreadable ?? []);
			if (data.essays.length === 0) setCreating(true);
			setError(null);
		} catch (err) {
			setError(messageOf(err));
		}
	}, []);

	useEffect(() => {
		void load();
		const gone = takeDeleted();
		if (gone) setDeleted(gone);
		// An application left half filled in is still there to finish.
		if (drafts.get(NEW_BRIEF_KEY)) setCreating(true);
	}, [load]);

	return (
		<>
			<PageHeader
				title="Essays"
				description="One entry per application. If an application asks several questions, add them all to one entry and work on them in the same chat."
				actions={
					!creating && (
						<Button variant="primary" data-tour="essays" onClick={() => setCreating(true)}>
							New application
						</Button>
					)
				}
			/>
			{error && <Notice className="mb-4">{error}</Notice>}
			{deleted && (
				<UndoDelete
					item={{ collection: "essays", ...deleted }}
					className="mb-4"
					onDone={(restored) => {
						setDeleted(null);
						if (restored) void load();
					}}
				/>
			)}
			{unreadable.length > 0 && (
				<Notice tone="warn" className="mb-4">
					{unreadable.length === 1 ? "One essay file is damaged and can't be shown" : `${unreadable.length} essay files are damaged and can't be shown`}: {unreadable.join(", ")}. Nothing was deleted from your data folder.
				</Notice>
			)}
			{creating && (
				<div data-tour="essays" className="mb-8 panel p-4">
					<h2 className="mb-3 text-md font-semibold">New application</h2>
					<BriefForm
						draftKey={NEW_BRIEF_KEY}
						submitLabel="Create application"
						onSubmit={async (input) => {
							const { essay } = await api<{ essay: Essay }>("/api/essays", { body: input });
							router.push(`/essays/${essay.id}`);
						}}
						onCancel={list && list.length > 0 ? () => setCreating(false) : undefined}
					/>
				</div>
			)}
			{list === null ? (
				<p className="text-sm text-muted">Loading…</p>
			) : list.length === 0 ? (
				!creating && <EmptyState>No essays yet.</EmptyState>
			) : (
				<ul className="divide-y divide-rule panel">
					{list.map((e) => (
						<li key={e.id}>
							<Link href={`/essays/${e.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 hover:bg-paper-2">
								<div className="min-w-0 flex-1">
									<p className="text-sm font-medium">{e.title}</p>
									<p className="text-xs text-muted">
										{[e.scholarship, e.questions > 1 ? `${e.questions} questions` : formatLimit(e.limit), `updated ${formatDate(e.updatedAt)}`].filter(Boolean).join(", ")}
									</p>
								</div>
								<div className="flex items-center gap-2 text-xs">
									{!e.planned && <Badge>Not planned</Badge>}
									{e.openQuestions > 0 && <Badge tone="warn">{e.openQuestions} open question{e.openQuestions === 1 ? "" : "s"}</Badge>}
									{e.latestLength ? (
										<Badge tone={e.latestLength.over ? "danger" : "ok"}>
											v{e.versions}, {e.latestLength.count} {e.latestLength.unit}
										</Badge>
									) : (
										e.planned && <Badge>No draft yet</Badge>
									)}
								</div>
							</Link>
						</li>
					))}
				</ul>
			)}
		</>
	);
}

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { api, messageOf } from "@/lib/api";
import { addPhrase, afterCaptureSaved, drafts, parseCapture, storedCapture, undoDiscard, type CaptureDraft } from "@/lib/drafts";
import { isReviewing, isSorting, savedNotice, unreadableText, unsortedCount, unsortedText, uploadEach, type UploadItem } from "@/lib/notes";
import type { EntryView, Experience, Interview } from "@/lib/types";
import { formatDateTime, truncate } from "@/lib/text";
import { useSortingNeedsKey } from "../app-context";
import { DictationField, type DictationControl } from "../dictation";
import { ChevronIcon } from "../icons";
import { Badge, Button, EmptyState, Notice, PageHeader, Section, TextArea, cx } from "../ui";
import { UndoDelete, type Deleted } from "../undo-delete";
import { useRecordEdit, useStoredDraft } from "../use-local-draft";

const STARTERS = [
	"Tell me about a time you faced a real setback. What happened, and what did you do next?",
	"Who has shaped who you are? Tell one specific story about them.",
	"Describe a time you took the lead on something without being asked.",
	"What community do you belong to, and what have you done for it?",
	"What do you want to study, and when did you first get pulled toward it?",
	"Walk me through your responsibilities outside school: work, family, caregiving.",
	"What achievement are you proudest of? What did it take?",
	"Tell me about a mistake or failure and what changed afterwards.",
	"Where do you want to be in ten years, and why does it matter to you?",
	"What about your background or identity do people not see at first?",
	"What problem in your community would you most like to help solve?",
	"Have financial circumstances shaped your education or your choices? How?",
];

const DRAFT_KEY = "capture-draft-v1";

/** The note last discarded, kept until the offer to undo runs out. */
const DISCARDED_KEY = "capture-discarded-v1";
const UNDO_DISCARD_MS = 15_000;

/** Changes the stored draft itself, so it also works for a phrase that arrives after leaving the page. */
function changeDraft(change: (draft: CaptureDraft) => CaptureDraft) {
	drafts.set(DRAFT_KEY, storedCapture(change(parseCapture(drafts.get(DRAFT_KEY)))));
}

export function CapturePage() {
	const rawDraft = useStoredDraft(DRAFT_KEY);
	const draft = useMemo(() => parseCapture(rawDraft), [rawDraft]);
	const discarded = useStoredDraft(DISCARDED_KEY);
	const dictation = useRef<DictationControl>(null);
	const [saving, setSaving] = useState<null | "save" | "discard">(null);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [savedId, setSavedId] = useState<string | null>(null);
	const [entries, setEntries] = useState<EntryView[] | null>(null);
	const [titles, setTitles] = useState<Record<string, string>>({});
	const [unreadable, setUnreadable] = useState<string[]>([]);
	const [interview, setInterview] = useState<Interview | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [sortError, setSortError] = useState<string | null>(null);
	const [sortingAll, setSortingAll] = useState(false);
	const [deleted, setDeleted] = useState<Deleted | null>(null);
	const boxRef = useRef<HTMLDivElement>(null);
	const needsKey = useSortingNeedsKey();

	useEffect(() => {
		if (!discarded) return;
		const timer = setTimeout(() => drafts.set(DISCARDED_KEY, null), UNDO_DISCARD_MS);
		return () => clearTimeout(timer);
	}, [discarded]);

	// Answers are applied in the order they were asked for: a slow poll must not undo a newer change.
	const asked = useRef(0);
	const applied = useRef(0);

	const load = useCallback(async () => {
		const turn = ++asked.current;
		try {
			const [e, x, iv] = await Promise.all([
				api<{ entries: EntryView[]; unreadable: string[] }>("/api/entries"),
				api<{ experiences: Experience[]; unreadable: string[] }>("/api/experiences"),
				api<{ interview: Interview }>("/api/interview"),
			]);
			if (turn < applied.current) return;
			applied.current = turn;
			setEntries(e.entries);
			setTitles(Object.fromEntries(x.experiences.map((exp) => [exp.id, exp.title])));
			setUnreadable([...e.unreadable, ...x.unreadable]);
			setInterview(iv.interview);
			setLoadError(null);
		} catch (err) {
			setLoadError(messageOf(err));
		}
	}, []);

	const showEntry = useCallback((entry: EntryView) => {
		applied.current = ++asked.current;
		setEntries((list) => (list?.some((e) => e.id === entry.id) ? list.map((e) => (e.id === entry.id ? entry : e)) : [entry, ...(list ?? [])]));
	}, []);

	// Keep statuses fresh while anything is being worked on, and once more when it ends.
	const busy = (entries ?? []).some((e) => isSorting(e) || isReviewing(e));
	useEffect(() => {
		void load();
		if (!busy) return;
		const timer = setInterval(() => void load(), 3000);
		return () => clearInterval(timer);
	}, [busy, load]);

	const sortAll = async () => {
		setSortingAll(true);
		setSortError(null);
		try {
			await api("/api/entries/sort-pending", { method: "POST" });
		} catch (err) {
			setSortError(messageOf(err));
		} finally {
			await load();
			setSortingAll(false);
		}
	};

	const save = async () => {
		setSaving("save");
		setSaveError(null);
		setSavedId(null);
		try {
			await dictation.current?.finish();
			if (dictation.current?.failed) throw new Error("Part of your recording has not been transcribed yet. Choose Try again or Discard it under the box, then save.");
			const submitted = parseCapture(drafts.get(DRAFT_KEY));
			if (!submitted.text.trim()) return;
			const { entry } = await api<{ entry: EntryView }>("/api/entries", {
				body: {
					text: submitted.text,
					source: submitted.interviewQuestionId ? "interview" : submitted.dictated ? "dictation" : "typed",
					prompt: submitted.prompt || undefined,
					interviewQuestionId: submitted.interviewQuestionId,
				},
			});
			// Anything added while it was being saved stays in the box.
			changeDraft((d) => afterCaptureSaved(d, submitted));
			showEntry(entry);
			setSavedId(entry.id);
		} catch (err) {
			setSaveError(messageOf(err));
		} finally {
			setSaving(null);
		}
	};

	const discard = async () => {
		setSaving("discard");
		// First everything said so far arrives, so that Undo brings back all of it.
		await dictation.current?.finish();
		drafts.set(DISCARDED_KEY, drafts.get(DRAFT_KEY));
		drafts.set(DRAFT_KEY, null);
		setSaveError(null);
		setSaving(null);
	};

	const undo = () => {
		changeDraft((d) => undoDiscard(d, parseCapture(discarded)));
		drafts.set(DISCARDED_KEY, null);
	};

	const savedEntry = entries?.find((e) => e.id === savedId);
	const saved = savedEntry && savedNotice(savedEntry);
	const unsorted = unsortedCount(entries ?? []);

	const choosePrompt = (prompt: string, interviewQuestionId: string | null = null) => {
		changeDraft((d) => ({ ...d, prompt, interviewQuestionId }));
		boxRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
		boxRef.current?.querySelector("textarea")?.focus();
	};

	return (
		<>
			<PageHeader
				title="Capture"
				description="Talk through anything: a story, a job, a setback, a person, a goal. Notes are saved on this computer and sorted into your experience bank, which every essay draws from."
			/>

			<div ref={boxRef} data-tour="capture" className="mb-8 scroll-mt-6 panel p-4">
				{draft.prompt && (
					<div className="mb-3 flex items-start justify-between gap-3 rounded-md bg-accent-wash px-3 py-2 text-sm text-accent">
						<p>
							<span className="font-medium">Answering: </span>
							{draft.prompt}
						</p>
						<button type="button" className="shrink-0 text-xs underline" onClick={() => changeDraft((d) => ({ ...d, prompt: "", interviewQuestionId: null }))}>
							Clear
						</button>
					</div>
				)}
				<DictationField
					value={draft.text}
					onChange={(text) => changeDraft((d) => ({ ...d, text }))}
					onPhrase={(phrase) => changeDraft((d) => addPhrase(d, phrase))}
					queueKey={DRAFT_KEY}
					controlRef={dictation}
					rows={9}
					placeholder="Press Dictate and tell it the way you'd tell a friend: what happened, what you did, how it felt, what changed. Rambling is fine."
					aria-label="Your note"
					footer={
						<>
							{draft.text && (
								<Button variant="ghost" onClick={discard} busy={saving === "discard"} disabled={saving !== null}>
									Discard
								</Button>
							)}
							<Button variant="primary" onClick={save} busy={saving === "save"} disabled={!draft.text.trim() || saving !== null}>
								Save note
							</Button>
						</>
					}
				/>
				{saveError && <Notice className="mt-3">{saveError}</Notice>}
				{discarded && (
					<Notice tone="info" className="mt-3">
						Discarded.{" "}
						<button type="button" className="underline" onClick={undo}>
							Undo
						</button>
					</Notice>
				)}
				{saved && (
					<Notice tone={saved.tone} className="mt-3">
						{saved.text}
						{saved.tone === "error" && (
							<>
								{" "}
								<Link href="/settings" className="underline">
									Open Settings
								</Link>
							</>
						)}
					</Notice>
				)}
				{needsKey && !saved && (
					<Notice tone="warn" className="mt-3">
						Your notes are saved without an API key, but sorting them into your bank needs one.{" "}
						<Link href="/settings" className="underline">
							Add a key in Settings
						</Link>
					</Notice>
				)}
			</div>

			{loadError && <Notice className="mb-6">{loadError}</Notice>}
			{unreadable.length > 0 && (
				<Notice tone="warn" className="mb-6">
					{unreadableText(unreadable)}
				</Notice>
			)}

			<div data-tour="prompts" className="grid gap-x-8 lg:grid-cols-2">
				<InterviewSection interview={interview} onAnswer={choosePrompt} onChange={setInterview} />
				<Section title="Starting points" description="Pick one to answer, or just talk.">
					<ul className="divide-y divide-rule panel">
						{STARTERS.map((s) => (
							<li key={s} className="flex items-center gap-3 px-3 py-2">
								<p className="min-w-0 flex-1 text-sm">{s}</p>
								<Button size="sm" variant="ghost" onClick={() => choosePrompt(s)} aria-label={`Answer: ${s}`}>
									Answer
								</Button>
							</li>
						))}
					</ul>
				</Section>
			</div>

			<ImportSection onImported={load} />

			<Section title="Notes" description="Everything you've captured. Edit or re-sort a note, or delete it.">
				{unsorted > 0 && (
					<div className="mb-3 flex flex-wrap items-center gap-3 text-sm">
						<span>{unsortedText(unsorted)}</span>
						<Button size="sm" onClick={sortAll} busy={sortingAll}>
							Sort {unsorted === 1 ? "it" : "them"}
						</Button>
					</div>
				)}
				{sortError && <Notice className="mb-3">{sortError}</Notice>}
				{deleted && (
					<UndoDelete
						key={deleted.id}
						item={deleted}
						className="mb-3"
						onDone={(restored) => {
							setDeleted(null);
							if (restored) void load();
						}}
					/>
				)}
				{entries === null ? (
					<p className="text-sm text-muted">Loading…</p>
				) : entries.length === 0 ? (
					<EmptyState>No notes yet. Dictate your first story above.</EmptyState>
				) : (
					<ul className="divide-y divide-rule panel">
						{entries.map((entry) => (
							<EntryRow
								key={entry.id}
								entry={entry}
								titles={titles}
								onEntry={showEntry}
								onDeleted={(item) => {
									setDeleted(item);
									void load();
								}}
							/>
						))}
					</ul>
				)}
			</Section>
		</>
	);
}

function InterviewSection({
	interview,
	onAnswer,
	onChange,
}: {
	interview: Interview | null;
	onAnswer: (prompt: string, interviewQuestionId: string) => void;
	onChange: (interview: Interview) => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const open = interview?.questions.filter((q) => q.status === "open") ?? [];

	const ask = async () => {
		setBusy(true);
		setError(null);
		try {
			onChange((await api<{ interview: Interview }>("/api/interview", { body: { count: 5 } })).interview);
		} catch (err) {
			setError(messageOf(err));
		} finally {
			setBusy(false);
		}
	};

	const skip = async (id: string) => {
		try {
			onChange((await api<{ interview: Interview }>(`/api/interview/${id}`, { method: "PATCH", body: { status: "skipped" } })).interview);
		} catch (err) {
			setError(messageOf(err));
		}
	};

	return (
		<Section
			title="Interview me"
			description="The agent reads your bank and asks about what's missing."
			actions={
				<Button size="sm" onClick={ask} busy={busy}>
					{open.length ? "Ask more" : "Ask me questions"}
				</Button>
			}
		>
			{error && <Notice className="mb-3">{error}</Notice>}
			{open.length === 0 ? (
				<EmptyState>{busy ? "Reading your bank…" : "No open questions. Ask for some when you're ready."}</EmptyState>
			) : (
				<ul className="divide-y divide-rule panel">
					{open.map((q) => (
						<li key={q.id} className="px-3 py-2.5">
							<div className="mb-1 flex items-center gap-2">{q.theme && <Badge tone="accent">{q.theme}</Badge>}</div>
							<p className="text-sm">{q.question}</p>
							{q.why && <p className="mt-0.5 text-xs text-muted">{q.why}</p>}
							<div className="mt-2 flex gap-2">
								<Button size="sm" variant="primary" onClick={() => onAnswer(q.question, q.id)}>
									Answer
								</Button>
								<Button size="sm" variant="ghost" onClick={() => skip(q.id)}>
									Skip
								</Button>
							</div>
						</li>
					))}
				</ul>
			)}
		</Section>
	);
}

const ACCEPT = ".docx,.pdf,.txt,.md,.markdown,application/pdf,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function ImportSection({ onImported }: { onImported: () => Promise<void> }) {
	const [items, setItems] = useState<UploadItem[]>([]);
	const [sample, setSample] = useState(true);
	const [busy, setBusy] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [done, setDone] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);

	const add = (files: File[]) => setItems((current) => [...current, ...files.map((file) => ({ file, status: "ready" as const, error: "" }))]);

	const send = async (file: File) => {
		const form = new FormData();
		form.append("file", file);
		form.set("writingSample", String(sample));
		const res = await fetch("/api/import", { method: "POST", body: form }).catch(() => {
			throw new Error("Couldn't reach the app server. Is it still running?");
		});
		const data = (await res.json().catch(() => ({}))) as { failed?: { error: string }[]; error?: string };
		const error = data.error ?? data.failed?.[0]?.error;
		if (error || !res.ok) throw new Error(error ?? `The upload failed (${res.status}).`);
	};

	const upload = async () => {
		setBusy(true);
		setDone(null);
		const count = await uploadEach(
			items.map((i) => i.file),
			send,
			(file, item) => setItems((current) => current.flatMap((i) => (i.file !== file ? [i] : item ? [item] : []))),
		);
		if (count) {
			setDone(
				`Uploaded ${count} file${count === 1 ? "" : "s"}. Each is being added to your experience bank and reviewed in the background; the review appears on the document below.`,
			);
			await onImported();
		}
		setBusy(false);
	};

	return (
		<Section
			title="Upload essays and stories"
			description="Past essays, personal statements, stories, a résumé (.docx, .pdf, .txt or .md, up to 20 MB each). Each one is added to your experience bank and the graph, and the coach reviews it."
		>
			<div
				data-tour="upload"
				onDragOver={(e) => {
					e.preventDefault();
					setDragging(true);
				}}
				onDragLeave={() => setDragging(false)}
				onDrop={(e) => {
					e.preventDefault();
					setDragging(false);
					add(Array.from(e.dataTransfer.files));
				}}
				className={cx("rounded-md border border-dashed px-4 py-4", dragging ? "border-accent bg-accent-wash" : "border-rule-2 bg-paper")}
			>
				<div className="flex flex-wrap items-center gap-3">
					<Button onClick={() => inputRef.current?.click()}>Choose files</Button>
					<span className="text-sm text-muted">or drop them here</span>
					<input
						ref={inputRef}
						type="file"
						multiple
						accept={ACCEPT}
						className="hidden"
						onChange={(e) => {
							add(Array.from(e.target.files ?? []));
							e.target.value = ""; // so the same file can be chosen again
						}}
					/>
				</div>
				{items.length > 0 && (
					<ul className="mt-3 grid gap-1 text-sm">
						{items.map((item, i) => (
							<li key={`${item.file.name}-${i}`}>
								<div className="flex items-center gap-2">
									<span className="truncate">{item.file.name}</span>
									<span className="text-xs whitespace-nowrap text-muted">{Math.max(1, Math.round(item.file.size / 1024)).toLocaleString()} KB</span>
									{item.status === "uploading" ? (
										<Badge tone="warn">Uploading…</Badge>
									) : (
										!busy && (
											<button
												type="button"
												className="text-xs text-muted underline"
												aria-label={`Remove ${item.file.name}`}
												onClick={() => setItems((current) => current.filter((other) => other !== item))}
											>
												remove
											</button>
										)
									)}
								</div>
								{item.status === "failed" && (
									<p role="alert" className="text-xs text-error">
										{item.error}
									</p>
								)}
							</li>
						))}
					</ul>
				)}
				<div className="mt-3 flex flex-wrap items-center gap-3">
					<label className="flex items-center gap-2 text-sm">
						<input type="checkbox" checked={sample} onChange={(e) => setSample(e.target.checked)} />
						My own writing: use it to match my voice
					</label>
					<Button variant="primary" onClick={upload} busy={busy} disabled={!items.length} className="ml-auto">
						{busy ? `Uploading, ${items.length} left` : `Upload ${items.length > 1 ? `${items.length} files` : ""}`}
					</Button>
				</div>
			</div>
			{done && <Notice tone="ok" className="mt-3">{done}</Notice>}
		</Section>
	);
}

const SOURCE_LABEL: Record<EntryView["source"], string> = { dictation: "Dictated", typed: "Typed", interview: "Answer", import: "Imported", chat: "From essay chat" };

function EntryRow({
	entry,
	titles,
	onEntry,
	onDeleted,
}: {
	entry: EntryView;
	titles: Record<string, string>;
	/** Shows a newer state of this note. */
	onEntry: (entry: EntryView) => void;
	onDeleted: (item: Deleted) => void;
}) {
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const editor = useRecordEdit(`note-edit-${entry.id}`, { text: entry.text }, "");
	const text = editor.value.text;
	const changedSince = editor.edit !== null && editor.edit.base.text !== entry.text;

	const status = entry.extraction.status;
	const working = isSorting(entry);
	const reviewing = isReviewing(entry);

	const run = async (work: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await work();
		} catch (err) {
			setError(messageOf(err));
		} finally {
			setBusy(false);
		}
	};
	const post = (action: "extract" | "review" | "stop") =>
		run(async () => onEntry((await api<{ entry: EntryView }>(`/api/entries/${entry.id}/${action}`, { method: "POST" })).entry));

	const saveEdit = () =>
		run(async () => {
			const submitted = { text };
			const { entry: next } = await api<{ entry: EntryView }>(`/api/entries/${entry.id}`, { method: "PATCH", body: submitted });
			onEntry(next);
			editor.settle(submitted, { text: next.text }, "");
		});

	const remove = () => {
		if (!window.confirm("Delete this note? Experiences already built from it stay in your bank. You can restore it from Settings for 30 days.")) return;
		void run(async () => {
			await api(`/api/entries/${entry.id}`, { method: "DELETE" });
			onDeleted({ collection: "entries", id: entry.id, title: entry.title || truncate(entry.text, 60) });
		});
	};

	const toggleSample = () =>
		run(async () => onEntry((await api<{ entry: EntryView }>(`/api/entries/${entry.id}`, { method: "PATCH", body: { writingSample: !entry.writingSample } })).entry));

	return (
		<li className="px-3 py-2.5">
			<button type="button" className="flex w-full items-start gap-2 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
				<ChevronIcon open={open} className="mt-0.5 shrink-0 text-muted" />
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2 text-xs text-muted">
						<span>{formatDateTime(entry.createdAt)}</span>
						<Badge>{SOURCE_LABEL[entry.source]}</Badge>
						{entry.writingSample && <Badge tone="accent">Voice sample</Badge>}
						{entry.review?.status === "done" && <Badge tone="accent">Reviewed</Badge>}
						{reviewing && <Badge tone="warn">Reviewing…</Badge>}
						{editor.dirty && <Badge tone="warn">Unsaved changes</Badge>}
						{entry.title && <span className="truncate">{entry.title}</span>}
						<span className="ml-auto">
							{working ? (
								<Badge tone="warn">{status === "running" ? "Sorting…" : "Waiting to sort"}</Badge>
							) : status === "done" ? (
								<Badge tone="ok">
									{entry.extraction.experienceIds.length} experience{entry.extraction.experienceIds.length === 1 ? "" : "s"}
								</Badge>
							) : status === "failed" ? (
								<Badge tone="danger">Sorting failed</Badge>
							) : (
								<Badge>Not sorted</Badge>
							)}
						</span>
					</div>
					{entry.prompt && <p className="mt-1 text-xs text-muted">Q: {entry.prompt}</p>}
					<p className={cx("mt-1 text-sm", !open && "line-clamp-2")}>{open ? null : entry.text}</p>
				</div>
			</button>
			{open && (
				<div className="mt-2 pl-6">
					<TextArea aria-label="Note text" value={text} onChange={(e) => editor.update(() => ({ text: e.target.value }))} rows={Math.min(16, Math.max(4, Math.ceil(text.length / 90)))} />
					{changedSince && (
						<Notice tone="warn" className="mt-2">
							This note was changed somewhere else since you started editing. Saving replaces that version, which now reads:
							<span className="mt-1 block whitespace-pre-wrap text-ink">{entry.text}</span>
						</Notice>
					)}
					{status === "failed" && entry.extraction.error && <Notice className="mt-2">{entry.extraction.error}</Notice>}
					{status === "done" && entry.extraction.warning && <Notice tone="warn" className="mt-2">{entry.extraction.warning}</Notice>}
					{status === "done" && entry.extraction.experienceIds.length > 0 && (
						<p className="mt-2 text-xs text-muted">
							Sorted into:{" "}
							{entry.extraction.experienceIds.map((id, i) => (
								<span key={id}>
									{i > 0 && ", "}
									<Link href={`/bank#${id}`} className="underline">
										{titles[id] ?? "(deleted experience)"}
									</Link>
								</span>
							))}
						</p>
					)}
					{entry.review && <ReviewView entry={entry} onRetry={() => void post("review")} />}
					{error && <Notice className="mt-2">{error}</Notice>}
					<div className="mt-2 flex flex-wrap gap-2">
						{editor.dirty && (
							<>
								<Button size="sm" variant="primary" onClick={saveEdit} busy={busy} disabled={!text.trim()}>
									Save changes
								</Button>
								<Button size="sm" variant="ghost" onClick={() => window.confirm("Discard your changes to this note?") && editor.discard()} disabled={busy}>
									Discard changes
								</Button>
							</>
						)}
						{working || reviewing ? (
							<Button size="sm" onClick={() => post("stop")} disabled={busy}>
								{working ? "Stop sorting" : "Stop the review"}
							</Button>
						) : (
							<Button size="sm" onClick={() => post("extract")} disabled={busy || editor.dirty}>
								{status === "done" ? "Sort again" : "Sort now"}
							</Button>
						)}
						<Button size="sm" variant="ghost" onClick={toggleSample} disabled={busy}>
							{entry.writingSample ? "Not a voice sample" : "Use as voice sample"}
						</Button>
						<Button size="sm" variant="danger" onClick={remove} disabled={busy} className="ml-auto">
							Delete
						</Button>
					</div>
				</div>
			)}
		</li>
	);
}

function ReviewView({ entry, onRetry }: { entry: EntryView; onRetry: () => void }) {
	const review = entry.review!;
	if (review.status === "pending" || review.status === "running") return <p className="mt-2 text-xs text-muted">The coach is reviewing this document…</p>;
	if (review.status === "failed") {
		return (
			<Notice className="mt-2">
				Review failed: {review.error}{" "}
				<button type="button" className="underline" onClick={onRetry}>
					Try again
				</button>
			</Notice>
		);
	}
	const list = (title: string, items: string[]) =>
		items.length > 0 && (
			<div>
				<p className="text-xs font-medium text-muted">{title}</p>
				<ul className="mt-1 list-disc space-y-1 pl-5">
					{items.map((item, i) => (
						<li key={i}>{item}</li>
					))}
				</ul>
			</div>
		);
	return (
		<div className="mt-4 grid gap-3 border-l-2 border-accent pl-4 text-sm">
			<div className="flex flex-wrap items-center gap-2">
				<h3 className="font-semibold">Review</h3>
				<Badge>{review.kind}</Badge>
				<button type="button" className="ml-auto text-xs text-muted underline" onClick={onRetry}>
					Review again
				</button>
			</div>
			{review.warning && <Notice tone="warn">{review.warning}</Notice>}
			<p>{review.summary}</p>
			<div className="grid gap-3 sm:grid-cols-2">
				{list("What works", review.strengths)}
				{list("What's weak", review.weaknesses)}
			</div>
			{list("How to strengthen it", review.suggestions)}
			{review.goodFor.length > 0 && (
				<p className="text-xs text-muted">
					Could answer prompts about: <span className="text-ink">{review.goodFor.join("; ")}</span>
				</p>
			)}
		</div>
	);
}

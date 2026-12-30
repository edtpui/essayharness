"use client";

import { useCallback, useMemo, useRef, useState, type FormEvent } from "react";
import { addToNotes, blankRow, briefFields, changeBrief, describeWork, parseBrief, unconfirmedRemovals, type BriefFields, type BriefRow, type SavedBrief } from "@/lib/brief";
import { drafts } from "@/lib/drafts";
import type { EssayBriefInput, Limit } from "@/lib/types";
import { DictationField, type DictationControl } from "./dictation";
import { Button, Field, Notice, Select, TextArea, TextInput } from "./ui";
import { useStoredDraft } from "./use-local-draft";

const MAX_PARTS = 12;

/** How often the form under a key was saved or cancelled. Speech from before
 *  that must not turn up in the next form opened under the same key. */
const rounds = new Map<string, number>();

export function BriefForm({
	draftKey,
	initial,
	submitLabel,
	onSubmit,
	onCancel,
}: {
	/** Where what is typed is kept until it is saved, so leaving the page loses nothing. */
	draftKey: string;
	initial?: SavedBrief;
	submitLabel: string;
	onSubmit: (input: EssayBriefInput) => Promise<void>;
	onCancel?: () => void;
}) {
	const raw = useStoredDraft(draftKey);
	const saved = useMemo(() => briefFields(initial), [initial]);
	const latest = useRef(saved);
	latest.current = saved;
	const draft = useMemo(() => parseBrief(raw, saved), [raw, saved]);
	/** What was submitted, shown until the page moves on. */
	const [sent, setSent] = useState<BriefFields | null>(null);
	const { title, scholarship, rows, criteria, criteriaResearch, notes } = sent ?? draft?.value ?? saved;
	/** Set when the form opened with changes from an earlier visit. */
	const [restored] = useState(() => parseBrief(drafts.get(draftKey), saved));
	const [round] = useState(() => rounds.get(draftKey) ?? 0);

	const notesDictation = useRef<DictationControl | null>(null);
	const warned = useRef(false);
	/** Saved questions the applicant agreed to delete with their work. */
	const [agreed, setAgreed] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// Reads the store, not the render, so a phrase that lands after the form has gone still counts.
	const update = useCallback((change: (fields: BriefFields) => BriefFields) => drafts.set(draftKey, changeBrief(drafts.get(draftKey), latest.current, change)), [draftKey]);
	const patch = (fields: Partial<BriefFields>) => update((f) => ({ ...f, ...fields }));
	const patchRow = (index: number, fields: Partial<BriefRow>) => update((f) => ({ ...f, rows: f.rows.map((r, i) => (i === index ? { ...r, ...fields } : r)) }));
	const addPhrase = useCallback(
		(phrase: string) => {
			if ((rounds.get(draftKey) ?? 0) === round) update((f) => addToNotes(f, phrase));
		},
		[draftKey, round, update],
	);
	const clear = () => {
		rounds.set(draftKey, round + 1);
		drafts.set(draftKey, null);
	};

	const cancel = () => {
		const mic = notesDictation.current;
		const question = initial ? "Discard your unsaved changes to the brief?" : "Discard this application? What you entered here will be lost.";
		if ((draft || mic?.active || mic?.failed) && !window.confirm(question)) return;
		clear();
		onCancel?.();
	};

	const removeRow = (row: BriefRow, index: number) => {
		const part = row.id ? initial?.parts.find((p) => p.id === row.id) : undefined;
		const work = part ? describeWork(part) : "";
		if (work) {
			if (!window.confirm(`Remove question ${index + 1} with ${work}? Saving the brief deletes them for good.`)) return;
			setAgreed((ids) => [...ids, row.id!]);
		}
		update((f) => ({ ...f, rows: f.rows.filter((_, i) => i !== index) }));
	};

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setError(null);
		const parts: EssayBriefInput["parts"] = [];
		for (const [i, row] of rows.entries()) {
			if (!row.prompt.trim()) {
				setError(rows.length > 1 ? `Question ${i + 1} is empty. Paste its prompt or remove it.` : "Paste the prompt.");
				return;
			}
			const parsed = row.limitValue.trim() ? Number(row.limitValue) : null;
			if (parsed !== null && (!Number.isInteger(parsed) || parsed < 1)) {
				setError("Each length limit must be a whole number, or leave it empty.");
				return;
			}
			parts.push({ id: row.id, prompt: row.prompt, limit: parsed === null ? null : { unit: row.limitUnit, value: parsed } });
		}
		// Work a removed question gained after it left the form.
		const removePartIds = [...agreed];
		for (const lost of unconfirmedRemovals(initial?.parts ?? [], rows.map((r) => r.id), agreed)) {
			if (!window.confirm(`The question you removed (number ${lost.number} in the saved brief) now has ${lost.work}. Delete them for good?`)) return;
			removePartIds.push(lost.id);
		}
		setAgreed(removePartIds);
		setBusy(true);
		try {
			// Words still being transcribed belong to the notes.
			const allNotes = notesDictation.current?.active ? await notesDictation.current.finish() : notes;
			// Say once that some speech is missing; saving again goes ahead without it.
			if (notesDictation.current?.failed && !warned.current) {
				warned.current = true;
				setError("Part of your dictated notes couldn't be transcribed. Try it again, or save again to go on without it.");
				setBusy(false);
				return;
			}
			warned.current = false;
			await onSubmit({ title, scholarship, parts, criteria, criteriaResearch, notes: allNotes, ...(removePartIds.length ? { removePartIds } : {}) });
			setSent({ title, scholarship, rows, criteria, criteriaResearch, notes: allNotes });
			clear();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
			setBusy(false);
		}
	};

	const multi = rows.length > 1;

	return (
		<form onSubmit={submit}>
			<fieldset disabled={busy} className="grid min-w-0 gap-3">
				{restored && (
					<Notice tone={restored.conflicts.length ? "warn" : "info"}>
						{initial ? "Your unsaved changes from earlier are back." : "What you entered earlier is back."}
						{restored.conflicts.length > 0 && ` The saved brief changed since then (${restored.conflicts.join(", ")}). Your version is shown, and saving replaces the other one.`}
					</Notice>
				)}
				<div className="grid gap-3 sm:grid-cols-2">
					<Field label="Title" htmlFor="brief-title" hint="For you, for example: Loran Scholars application">
						<TextInput id="brief-title" value={title} onChange={(e) => patch({ title: e.target.value })} required />
					</Field>
					<Field label="Application or program" htmlFor="brief-scholarship">
						<TextInput id="brief-scholarship" value={scholarship} onChange={(e) => patch({ scholarship: e.target.value })} />
					</Field>
				</div>
				{rows.map((row, i) => (
					<div key={i} className={multi ? "grid gap-3 rounded-md border border-rule p-3" : "grid gap-3"}>
						<Field
							label={multi ? `Question ${i + 1}` : "Prompt"}
							htmlFor={`brief-prompt-${i}`}
							hint={i === 0 ? "Paste the question exactly as the application asks it." : undefined}
						>
							<TextArea id={`brief-prompt-${i}`} rows={3} value={row.prompt} onChange={(e) => patchRow(i, { prompt: e.target.value })} required />
						</Field>
						<div className="flex flex-wrap items-end gap-3">
							<div className="grid w-[10rem] gap-3">
								<Field label="Length limit" htmlFor={`brief-limit-${i}`}>
									<TextInput
										id={`brief-limit-${i}`}
										inputMode="numeric"
										value={row.limitValue}
										onChange={(e) => patchRow(i, { limitValue: e.target.value.replace(/[^\d]/g, "") })}
										placeholder="None"
									/>
								</Field>
							</div>
							<div className="grid w-[10rem] gap-3">
								<Field label="Counted in">
									<Select value={row.limitUnit} onChange={(e) => patchRow(i, { limitUnit: e.target.value as Limit["unit"] })}>
										<option value="words">Words</option>
										<option value="characters">Characters</option>
									</Select>
								</Field>
							</div>
							{multi && (
								<Button
									variant="ghost"
									size="sm"
									onClick={() => removeRow(row, i)}
									aria-label={`Remove question ${i + 1}`}
								>
									Remove question
								</Button>
							)}
						</div>
					</div>
				))}
				{rows.length < MAX_PARTS && (
					<div>
						<Button
							variant="ghost"
							size="sm"
							onClick={() => update((f) => ({ ...f, rows: [...f.rows, blankRow()] }))}
						>
							Add another question
						</Button>
						<p className="mt-1 text-xs text-muted">
							For applications that ask several questions: add each one here and work on them all in the same chat, switching between them as you go.
						</p>
					</div>
				)}
				<Field label="Selection criteria and values" htmlFor="brief-criteria" hint="What the people reading this application select on and what they value, if that is published. Paste it here, or use the option below and the coach will work it out with you in the chat.">
					<TextArea id="brief-criteria" rows={3} value={criteria} onChange={(e) => patch({ criteria: e.target.value })} disabled={criteriaResearch} />
				</Field>
				<label className="flex items-start gap-2 text-sm">
					<input type="checkbox" className="mt-0.5" checked={criteriaResearch} onChange={(e) => patch({ criteriaResearch: e.target.checked })} />
					<span>
						Let the model research this in the chat instead
						<span className="block text-xs text-muted">The coach will work out the criteria and values it knows for this application, show them to you for confirmation, and ask you to provide them if it cannot identify them.</span>
					</span>
				</label>
				<Field label="Your notes" hint="Anything to emphasize or avoid, the tone you want, a story you already know you want to use.">
					<DictationField controlRef={notesDictation} value={notes} onChange={(v) => patch({ notes: v })} onPhrase={addPhrase} queueKey={`${draftKey}#${round}`} rows={2} micSize="sm" />
				</Field>
				{error && <Notice>{error}</Notice>}
				<div className="flex gap-2">
					<Button type="submit" variant="primary" busy={busy}>
						{submitLabel}
					</Button>
					{onCancel && (
						<Button variant="ghost" onClick={cancel}>
							Cancel
						</Button>
					)}
				</div>
			</fieldset>
		</form>
	);
}

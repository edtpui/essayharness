"use client";

import { useState, type FormEvent } from "react";
import type { EssayBriefInput, Limit } from "@/lib/types";
import { DictationField } from "./dictation";
import { Button, Field, Notice, Select, TextArea, TextInput } from "./ui";

interface PartRow {
	key: number;
	id?: string;
	prompt: string;
	limitValue: string;
	limitUnit: Limit["unit"];
}

const MAX_PARTS = 12;

export function BriefForm({
	initial,
	submitLabel,
	onSubmit,
	onCancel,
}: {
	initial?: EssayBriefInput;
	submitLabel: string;
	onSubmit: (input: EssayBriefInput) => Promise<void>;
	onCancel?: () => void;
}) {
	const [title, setTitle] = useState(initial?.title ?? "");
	const [scholarship, setScholarship] = useState(initial?.scholarship ?? "");
	const [rows, setRows] = useState<PartRow[]>(() =>
		(initial?.parts?.length ? initial.parts : [{ prompt: "", limit: null }]).map((p, i) => ({
			key: i,
			id: p.id,
			prompt: p.prompt,
			limitValue: p.limit ? String(p.limit.value) : "",
			limitUnit: p.limit?.unit ?? "words",
		})),
	);
	const [criteria, setCriteria] = useState(initial?.criteria ?? "");
	const [criteriaResearch, setCriteriaResearch] = useState(initial?.criteriaResearch ?? false);
	const [notes, setNotes] = useState(initial?.notes ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const patchRow = (key: number, patch: Partial<PartRow>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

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
		setBusy(true);
		try {
			await onSubmit({ title, scholarship, parts, criteria, criteriaResearch, notes });
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const multi = rows.length > 1;

	return (
		<form onSubmit={submit} className="grid gap-3">
			<div className="grid gap-3 sm:grid-cols-2">
				<Field label="Title" htmlFor="brief-title" hint="For you, for example: Loran Scholars application">
					<TextInput id="brief-title" value={title} onChange={(e) => setTitle(e.target.value)} required />
				</Field>
				<Field label="Application or program" htmlFor="brief-scholarship">
					<TextInput id="brief-scholarship" value={scholarship} onChange={(e) => setScholarship(e.target.value)} />
				</Field>
			</div>
			{rows.map((row, i) => (
				<div key={row.key} className={multi ? "grid gap-3 rounded-md border border-rule p-3" : "grid gap-3"}>
					<Field
						label={multi ? `Question ${i + 1}` : "Prompt"}
						htmlFor={`brief-prompt-${row.key}`}
						hint={i === 0 ? "Paste the question exactly as the application asks it." : undefined}
					>
						<TextArea id={`brief-prompt-${row.key}`} rows={3} value={row.prompt} onChange={(e) => patchRow(row.key, { prompt: e.target.value })} required />
					</Field>
					<div className="flex flex-wrap items-end gap-3">
						<div className="grid w-[10rem] gap-3">
							<Field label="Length limit" htmlFor={`brief-limit-${row.key}`}>
								<TextInput
									id={`brief-limit-${row.key}`}
									inputMode="numeric"
									value={row.limitValue}
									onChange={(e) => patchRow(row.key, { limitValue: e.target.value.replace(/[^\d]/g, "") })}
									placeholder="None"
								/>
							</Field>
						</div>
						<div className="grid w-[10rem] gap-3">
							<Field label="Counted in">
								<Select value={row.limitUnit} onChange={(e) => patchRow(row.key, { limitUnit: e.target.value as Limit["unit"] })}>
									<option value="words">Words</option>
									<option value="characters">Characters</option>
								</Select>
							</Field>
						</div>
						{multi && (
							<Button
								variant="ghost"
								size="sm"
								onClick={() => setRows((rs) => rs.filter((r) => r.key !== row.key))}
								title="Remove this question and its drafts"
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
						onClick={() => setRows((rs) => [...rs, { key: Math.max(...rs.map((r) => r.key)) + 1, prompt: "", limitValue: "", limitUnit: "words" }])}
					>
						Add another question
					</Button>
					<p className="mt-1 text-xs text-muted">
						For applications that ask several questions: add each one here and work on them all in the same chat, switching between them as you go.
					</p>
				</div>
			)}
			<Field label="Selection criteria and values" htmlFor="brief-criteria" hint="What the people reading this application select on and what they value, if that is published. Paste it here, or use the option below and the coach will work it out with you in the chat.">
				<TextArea id="brief-criteria" rows={3} value={criteria} onChange={(e) => setCriteria(e.target.value)} disabled={criteriaResearch} />
			</Field>
			<label className="flex items-start gap-2 text-sm">
				<input type="checkbox" className="mt-0.5" checked={criteriaResearch} onChange={(e) => setCriteriaResearch(e.target.checked)} />
				<span>
					Let the model research this in the chat instead
					<span className="block text-xs text-muted">The coach will work out the criteria and values it knows for this application, show them to you for confirmation, and ask you to provide them if it cannot identify them.</span>
				</span>
			</label>
			<Field label="Your notes" hint="Anything to emphasize or avoid, the tone you want, a story you already know you want to use.">
				<DictationField value={notes} onChange={setNotes} rows={2} micSize="sm" />
			</Field>
			{error && <Notice>{error}</Notice>}
			<div className="flex gap-2">
				<Button type="submit" variant="primary" busy={busy}>
					{submitLabel}
				</Button>
				{onCancel && (
					<Button variant="ghost" onClick={onCancel}>
						Cancel
					</Button>
				)}
			</div>
		</form>
	);
}

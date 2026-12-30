"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, messageOf } from "@/lib/api";
import { restoreText, unreadableText, unsortedCount, unsortedText } from "@/lib/notes";
import { PROVIDER_LIST, providerInfo, providerLabel } from "@/lib/providers";
import type { Backup, CredentialName, CredentialStatus, EntryView, ModelRef, Provider, RestoreResult, Settings, SettingsView, TrashItem, UsageSummary } from "@/lib/types";
import { DICTATION_LANGUAGES, WHISPER_LANGUAGES, formatDate, formatDateTime, formatUsd, whisperLanguageChoice } from "@/lib/text";
import { useApp } from "../app-context";
import { WhisperModelDownload } from "../dictation";
import { useTour } from "../tour";
import { UpdateSection } from "../update-section";
import { Badge, Button, Field, Notice, PageHeader, Section, Select, TextInput } from "../ui";

const suggested = (provider: Provider): string[] => providerInfo(provider)?.models ?? [];

const FEATURED = ["anthropic", "openai", "google", "openrouter", "custom"];

export function SettingsPage() {
	const { view, refresh, setView, loadError } = useApp();
	const { start } = useTour();
	const [restores, setRestores] = useState(0);
	if (!view) return loadError ? <Notice>{loadError}</Notice> : <p className="text-sm text-muted">Loading…</p>;
	return (
		<>
			<PageHeader title="Settings" description="Models, API keys, and what this has cost so far. Keys stay on this computer; the browser only ever sees their last four characters." />
			{view.notices.map((notice) => (
				<Notice key={notice} tone="warn" className="mb-6">
					{notice}
				</Notice>
			))}
			{/* A restored backup can bring settings with it; the form then starts over from those. */}
			<ModelSettings key={restores} view={view} onSaved={setView} />
			<KeySettings view={view} onChanged={refresh} />
			<UsageSection />
			<Section title="Tour" description="The short walk through the app from the first time you opened it.">
				<Button onClick={start}>Take the tour</Button>
			</Section>
			<Section title="Updates" description="The app checks GitHub for new versions on its own and shows a notice when one is out. Installing an update keeps everything in your data folder.">
				<UpdateSection />
			</Section>
			<Section title="Your data" description="Everything is plain JSON in one folder.">
				<div className="panel px-3 py-3 text-sm">
					<p className="mono text-sm break-all text-ink">{view.dataDir}</p>
					<dl className="mt-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-ink-2">
						{[
							["entries/", "your notes and answers"],
							["experiences/", "the bank"],
							["essays/", "briefs, plans, chats and every draft"],
							["profile.json", "about you"],
							["onboarding.json", "whether you have seen the tour"],
							["settings.json", "models and options"],
							["credentials.json", "API keys"],
							["usage.jsonl", "one line per model call"],
							["trash/", "what you deleted in the last 30 days"],
						].map(([name, what]) => (
							<div key={name} className="contents">
								<dt className="mono text-sm text-ink">{name}</dt>
								<dd className="m-0">{what}</dd>
							</div>
						))}
					</dl>
					<p className="mt-3 text-muted">
						Set <code className="mono">SE_DATA_DIR</code> to move it.
					</p>
					<p className="mt-2 text-muted">
						Stored locally, but not all processing is: notes and drafts are sent to the model provider you choose. Dictation with the local Whisper engine is transcribed on this computer; with Deepgram, your audio goes to Deepgram's servers.
					</p>
				</div>
				<BackupPanel
					onRestored={async () => {
						await refresh();
						setRestores((n) => n + 1);
					}}
				/>
				<TrashPanel key={restores} />
			</Section>
		</>
	);
}

const failedFiles = (path: string) => api<{ unreadable?: string[] }>(path).then((r) => r.unreadable ?? []);

function BackupPanel({ onRestored }: { onRestored: () => Promise<void> }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<string | null>(null);
	const [missing, setMissing] = useState<string[]>([]);
	const fileRef = useRef<HTMLInputElement>(null);

	const restore = async (file: File) => {
		setBusy(true);
		setError(null);
		setDone(null);
		try {
			let backup: Partial<Backup> | null;
			try {
				backup = JSON.parse(await file.text()) as Partial<Backup> | null;
			} catch {
				throw new Error("That file is not a backup: it is not valid JSON.");
			}
			if ((backup as { kind?: string } | null)?.kind === "experience-bank") throw new Error("That is a bank export, not a full backup. Use Import bank on the Experience bank page.");
			const { result } = await api<{ result: RestoreResult }>("/api/backup", { body: backup });
			setDone(restoreText(result, backup?.unreadable?.length ?? 0));
			await onRestored();
		} catch (err) {
			setError(messageOf(err));
		} finally {
			setBusy(false);
		}
	};

	// A damaged file cannot be in the backup, so say so rather than let it look complete.
	const check = () => {
		Promise.all(["/api/entries", "/api/experiences", "/api/essays"].map(failedFiles))
			.then((lists) => setMissing(lists.flat()))
			.catch(() => undefined);
	};

	return (
		<div className="mt-4 panel px-3 py-3 text-sm">
			<h3 className="font-semibold">Backup</h3>
			<p className="mt-1 text-muted">
				One file with your notes, bank, essays, interview questions, profile and settings. API keys are never in it. Restoring adds what is missing here and changes nothing that is already here.
			</p>
			<div className="mt-3 flex flex-wrap gap-2">
				<a href="/api/backup" download className="key no-underline" onClick={check}>
					Download a backup
				</a>
				<input
					ref={fileRef}
					type="file"
					accept="application/json,.json"
					className="hidden"
					onChange={(e) => {
						const file = e.target.files?.[0];
						e.target.value = "";
						if (file) void restore(file);
					}}
				/>
				<Button onClick={() => fileRef.current?.click()} busy={busy}>
					Restore from a backup
				</Button>
			</div>
			{missing.length > 0 && (
				<Notice tone="warn" className="mt-3">
					{unreadableText(missing)}
				</Notice>
			)}
			{error && <Notice className="mt-3">{error}</Notice>}
			{done && (
				<Notice tone="ok" className="mt-3">
					{done}
				</Notice>
			)}
		</div>
	);
}

const TRASH_LABEL: Record<TrashItem["collection"], string> = { entries: "Note", experiences: "Experience", essays: "Essay" };

function TrashPanel() {
	const [items, setItems] = useState<TrashItem[]>([]);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			setItems((await api<{ items: TrashItem[] }>("/api/trash")).items);
		} catch (err) {
			setError(messageOf(err));
		}
	}, []);
	useEffect(() => {
		void load();
	}, [load]);

	const restore = async (item: TrashItem) => {
		setBusy(item.id);
		setError(null);
		try {
			await api("/api/trash/restore", { body: { collection: item.collection, id: item.id } });
		} catch (err) {
			setError(messageOf(err));
		} finally {
			await load();
			setBusy(null);
		}
	};

	if (!items.length && !error) return null;
	return (
		<div className="mt-4 panel px-3 py-3 text-sm">
			<h3 className="font-semibold">Recently deleted</h3>
			<p className="mt-1 text-muted">Kept for 30 days, then removed for good.</p>
			{error && <Notice className="mt-3">{error}</Notice>}
			<ul className="mt-2 divide-y divide-rule">
				{items.map((item) => (
					<li key={`${item.collection}-${item.id}`} className="flex items-center gap-3 py-2">
						<Badge>{TRASH_LABEL[item.collection]}</Badge>
						<span className="min-w-0 flex-1 truncate">{item.title}</span>
						<span className="text-xs whitespace-nowrap text-muted">{formatDate(item.deletedAt)}</span>
						<Button size="sm" onClick={() => restore(item)} busy={busy === item.id} disabled={busy !== null} aria-label={`Restore ${item.title}`}>
							Restore
						</Button>
					</li>
				))}
			</ul>
		</div>
	);
}

function ModelPicker({ label, value, onChange, customName, customBaseUrl }: { label: string; value: ModelRef; onChange: (ref: ModelRef) => void; customName: string; customBaseUrl: string }) {
	const [models, setModels] = useState<string[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const listId = `models-${label.replace(/\W+/g, "-")}`;

	// The custom endpoint is asked at the address in the form, which may not be saved yet.
	const source = value.provider === "custom" ? `custom ${customBaseUrl.trim()}` : value.provider;
	const current = useRef(source);
	useEffect(() => {
		current.current = source;
		setModels([]);
		setLoading(false);
		setError(null);
	}, [source]);

	const load = async () => {
		setLoading(true);
		setError(null);
		// An answer about a provider or address that is no longer chosen is dropped.
		const wanted = () => current.current === source;
		try {
			const { models: found } =
				value.provider === "custom"
					? await api<{ models: string[] }>("/api/models", { body: { provider: "custom", baseURL: customBaseUrl.trim() } })
					: await api<{ models: string[] }>(`/api/models?provider=${value.provider}`);
			if (wanted()) setModels(found);
		} catch (err) {
			if (wanted()) setError(messageOf(err));
		} finally {
			if (wanted()) setLoading(false);
		}
	};

	const options = [...new Set([...suggested(value.provider), ...models])];
	return (
		<div className="grid gap-2 sm:grid-cols-[14rem_1fr_auto] sm:items-end">
			<Field label={label}>
				<Select
					value={value.provider}
					onChange={(e) => {
						const provider = e.target.value;
						onChange({ provider, model: suggested(provider)[0] ?? "" });
					}}
				>
					<optgroup label="Common">
						{FEATURED.map((id) => (
							<option key={id} value={id}>
								{providerLabel(id, customName)}
							</option>
						))}
					</optgroup>
					<optgroup label="More providers">
						{PROVIDER_LIST.filter((p) => !FEATURED.includes(p.id)).map((p) => (
							<option key={p.id} value={p.id}>
								{p.label}
							</option>
						))}
					</optgroup>
				</Select>
			</Field>
			<Field label="Model">
				<TextInput list={listId} value={value.model} onChange={(e) => onChange({ ...value, model: e.target.value })} placeholder="Model id" />
				<datalist id={listId}>
					{options.map((m) => (
						<option key={m} value={m} />
					))}
				</datalist>
			</Field>
			<Button onClick={load} busy={loading}>
				List models
			</Button>
			{error && <p className="text-xs text-error sm:col-span-3">{error}</p>}
			{models.length > 0 && <p className="text-xs text-muted sm:col-span-3">{models.length} models available. Pick one from the model field&apos;s suggestions.</p>}
		</div>
	);
}

function ModelSettings({ view, onSaved }: { view: SettingsView; onSaved: (view: SettingsView) => void }) {
	const [form, setForm] = useState<Settings>(view.settings);
	const [contextTokens, setContextTokens] = useState(String(view.settings.contextTokens ?? ""));
	const [separate, setSeparate] = useState(view.settings.extractionModel !== null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);

	const set = <K extends keyof Settings>(key: K, value: Settings[K]) => {
		setSaved(false);
		setForm((f) => ({ ...f, [key]: value }));
	};

	const save = async () => {
		setBusy(true);
		setError(null);
		try {
			if (contextTokens && Number(contextTokens) < 1024) throw new Error("The context size must be at least 1,024 tokens. Leave it blank if you don't know it.");
			const next = await api<SettingsView>("/api/settings", {
				method: "PUT",
				body: { ...form, contextTokens: contextTokens ? Number(contextTokens) : null, extractionModel: separate ? (form.extractionModel ?? form.mainModel) : null },
			});
			onSaved(next);
			setForm(next.settings);
			setSaved(true);
		} catch (err) {
			setError(messageOf(err));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Section title="Models" description="The writing model plans, asks questions, drafts and fact-checks. Claude Opus 5.5 is the default.">
			<div className="grid gap-4 panel p-4">
				<div data-tour="model">
					<ModelPicker label="Writing model" value={form.mainModel} onChange={(ref) => set("mainModel", ref)} customName={form.customName} customBaseUrl={form.customBaseUrl} />
				</div>
				<label className="flex items-center gap-2 text-sm">
					<input type="checkbox" checked={separate} onChange={(e) => (setSaved(false), setSeparate(e.target.checked))} />
					Use a different model for sorting notes into the bank
				</label>
				{separate && (
					<ModelPicker
						label="Sorting model"
						value={form.extractionModel ?? form.mainModel}
						onChange={(ref) => set("extractionModel", ref)}
						customName={form.customName}
						customBaseUrl={form.customBaseUrl}
					/>
				)}
				<div className="grid gap-3 border-t border-rule pt-4 sm:grid-cols-2">
					<Field label="OpenAI-compatible endpoint" hint="For example Ollama at http://localhost:11434/v1, LM Studio at http://localhost:1234/v1, OpenRouter at https://openrouter.ai/api/v1">
						<TextInput value={form.customBaseUrl} onChange={(e) => set("customBaseUrl", e.target.value)} placeholder="http://localhost:11434/v1" />
					</Field>
					<Field label="Endpoint name" hint="How it's labelled in this app">
						<TextInput value={form.customName} onChange={(e) => set("customName", e.target.value)} />
					</Field>
					<Field
						label="Endpoint context size (tokens)"
						hint="How much text the endpoint reads at once, as set in Ollama or LM Studio. Your bank is then shortened to fit. Without it, a small model may silently miss part of your stories."
					>
						<TextInput
							inputMode="numeric"
							value={contextTokens}
							placeholder="Not set"
							onChange={(e) => {
								setSaved(false);
								setContextTokens(e.target.value.replace(/[^\d]/g, "").slice(0, 7));
							}}
						/>
					</Field>
				</div>
				<div className="grid gap-3 sm:grid-cols-2">
					<Field label="Dictation engine" hint="Local Whisper transcribes on this computer. Deepgram sends your audio to Deepgram's servers.">
						<Select value={form.dictationEngine} onChange={(e) => set("dictationEngine", e.target.value as Settings["dictationEngine"])}>
							<option value="whisper">Local Whisper (on this computer)</option>
							<option value="deepgram">Deepgram (cloud, not private)</option>
						</Select>
					</Field>
					<Field
						label="Dictation language"
						hint={form.dictationEngine === "whisper" ? "Local Whisper knows languages, not regions. For Cantonese or Traditional Chinese, choose Deepgram." : undefined}
					>
						<Select
							value={form.dictationEngine === "whisper" ? whisperLanguageChoice(form.dictationLanguage) : form.dictationLanguage}
							onChange={(e) => set("dictationLanguage", e.target.value)}
						>
							{(form.dictationEngine === "whisper" ? WHISPER_LANGUAGES : DICTATION_LANGUAGES).map((l) => (
								<option key={l.code} value={l.code}>
									{l.label}
								</option>
							))}
						</Select>
					</Field>
				</div>
				{form.dictationEngine === "whisper" && (
					<div className="flex flex-wrap items-center gap-2 text-sm">
						<span className="font-medium">Local dictation model</span>
						{!view.whisper.available ? (
							<span className="text-muted">The local engine ships with the desktop app, so it is not available in this install.</span>
						) : view.whisper.modelDownloaded ? (
							<>
								<span className="text-muted">Downloaded. Dictation stays on this computer.</span>
								<WhisperModelDownload again />
							</>
						) : (
							<WhisperModelDownload />
						)}
					</div>
				)}
				<div className="grid gap-3 sm:grid-cols-2">
					<Field label="Most questions per plan" hint="Leave blank to let the model decide how many it needs.">
						<TextInput
							inputMode="numeric"
							value={form.maxQuestions ?? ""}
							placeholder="Model decides"
							onChange={(e) => {
								const digits = e.target.value.replace(/[^\d]/g, "");
								set("maxQuestions", digits ? Math.max(1, Math.min(12, Number(digits))) : null);
							}}
						/>
					</Field>
				</div>
				{error && <Notice>{error}</Notice>}
				<div className="flex items-center gap-2">
					<Button variant="primary" onClick={save} busy={busy}>
						Save settings
					</Button>
					{saved && (
						<span role="status" className="text-xs text-success">
							Saved
						</span>
					)}
				</div>
			</div>
		</Section>
	);
}

interface KeyRowInfo {
	name: CredentialName;
	label: string;
	help: string;
	optional?: boolean;
}

function keyRowFor(id: string, customName: string): KeyRowInfo {
	if (id === "deepgram") return { name: id, label: "Deepgram (dictation)", help: "console.deepgram.com. The key needs Member permission or higher." };
	const info = providerInfo(id);
	return { name: id, label: providerLabel(id, customName), help: info ? `${info.keyHelp}. Or set ${info.envVar}.` : "", optional: info?.keyOptional };
}

function KeySettings({ view, onChanged }: { view: SettingsView; onChanged: () => Promise<void> }) {
	const [added, setAdded] = useState<string[]>([]);
	const [unsorted, setUnsorted] = useState(0);
	const [sorting, setSorting] = useState<null | "busy" | "started">(null);
	const [sortError, setSortError] = useState<string | null>(null);

	// Notes saved before there was a key are waiting for one.
	const onKeySaved = async () => {
		setSorting(null);
		setSortError(null);
		const { entries } = await api<{ entries: EntryView[] }>("/api/entries").catch(() => ({ entries: [] }));
		setUnsorted(unsortedCount(entries));
	};
	const sortAll = async () => {
		setSorting("busy");
		setSortError(null);
		try {
			await api("/api/entries/sort-pending", { method: "POST" });
			setSorting("started");
		} catch (err) {
			setSorting(null);
			setSortError(messageOf(err));
		}
	};
	const s = view.settings;
	// The providers in use, the common ones, anything with a key, and whatever was added here.
	const shown = [
		...new Set([
			s.mainModel.provider,
			...(s.extractionModel ? [s.extractionModel.provider] : []),
			"anthropic",
			"openai",
			"deepgram",
			...Object.entries(view.credentials)
				.filter(([, status]) => status.source !== "none")
				.map(([id]) => id),
			...added,
		]),
	];
	const addable = PROVIDER_LIST.filter((p) => !shown.includes(p.id));
	return (
		<Section tour="keys" title="API keys" description="Saved in credentials.json in your data folder. A key set as an environment variable is used when none is saved here.">
			<ul className="divide-y divide-rule panel">
				{shown.map((id) => (
					<KeyRow key={id} row={keyRowFor(id, s.customName)} status={view.credentials[id] ?? { source: "none", hint: "" }} onChanged={onChanged} onSaved={id === "deepgram" ? undefined : onKeySaved} />
				))}
			</ul>
			{unsorted > 0 && (
				<Notice tone="info" className="mt-3">
					{sorting === "started" ? (
						"Sorting your notes in the background. Capture shows how it is going."
					) : (
						<span className="flex flex-wrap items-center gap-3">
							{unsortedText(unsorted)}
							<Button size="sm" onClick={sortAll} busy={sorting === "busy"}>
								Sort {unsorted === 1 ? "it" : "them"} now
							</Button>
						</span>
					)}
				</Notice>
			)}
			{sortError && <Notice className="mt-3">{sortError}</Notice>}
			{addable.length > 0 && (
				<div className="mt-3 flex flex-wrap items-center gap-2">
					<Select
						value=""
						onChange={(e) => e.target.value && setAdded((a) => [...a, e.target.value])}
						className="w-auto"
						aria-label="Add a key for another provider"
					>
						<option value="">Add a key for another provider…</option>
						{addable.map((p) => (
							<option key={p.id} value={p.id}>
								{providerLabel(p.id, s.customName)}
							</option>
						))}
					</Select>
				</div>
			)}
		</Section>
	);
}

function KeyRow({ row, status, onChanged, onSaved }: { row: KeyRowInfo; status: CredentialStatus; onChanged: () => Promise<void>; onSaved?: () => Promise<void> }) {
	const [value, setValue] = useState("");
	const [busy, setBusy] = useState<null | "save" | "clear" | "test">(null);
	const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

	const call = async (kind: "save" | "clear" | "test") => {
		setBusy(kind);
		setResult(null);
		try {
			if (kind === "test") {
				const res = await api<{ detail: string }>("/api/settings/test", { body: { target: row.name } });
				setResult({ ok: true, text: res.detail });
			} else {
				await api("/api/settings/keys", { method: "PUT", body: { name: row.name, key: kind === "save" ? value : null } });
				setValue("");
				await onChanged();
				setResult({ ok: true, text: kind === "save" ? "Saved." : "Removed." });
				if (kind === "save") void onSaved?.();
			}
		} catch (err) {
			setResult({ ok: false, text: messageOf(err) });
		} finally {
			setBusy(null);
		}
	};

	return (
		<li className="grid gap-2 px-3 py-3 sm:grid-cols-[12rem_1fr_auto] sm:items-center">
			<div>
				<p className="text-sm font-medium">{row.label}</p>
				<p className="text-xs">
					{status.source === "saved" ? <Badge tone="ok">Saved {status.hint}</Badge> : status.source === "env" ? <Badge tone="accent">From {status.hint}</Badge> : <Badge>Not set</Badge>}
				</p>
			</div>
			<div>
				<TextInput
					type="password"
					autoComplete="off"
					value={value}
					onChange={(e) => setValue(e.target.value)}
					placeholder={status.source === "none" ? "Paste key" : "Paste a new key to replace it"}
					aria-label={`${row.label} API key`}
				/>
				<p className="mt-1 text-xs text-muted">{row.help}</p>
			</div>
			<div className="flex gap-2">
				<Button onClick={() => call("save")} busy={busy === "save"} disabled={!value.trim() || busy !== null}>
					Save
				</Button>
				<Button onClick={() => call("test")} busy={busy === "test"} disabled={busy !== null || (!row.optional && status.source === "none")}>
					Test
				</Button>
				{status.source === "saved" && (
					<Button variant="ghost" onClick={() => call("clear")} busy={busy === "clear"} disabled={busy !== null}>
						Remove
					</Button>
				)}
			</div>
			{result && <p className={`text-xs sm:col-span-3 ${result.ok ? "text-success" : "text-error"}`}>{result.text}</p>}
		</li>
	);
}

const TASK_LABEL: Record<string, string> = {
	extract: "Sorting notes",
	plan: "Planning",
	interview: "Interview questions",
	draft: "Drafts",
	revise: "Revisions",
	tighten: "Cutting to limit",
	audit: "Fact checks",
	chat: "Chat replies",
	review: "Document reviews",
	test: "Tests",
};

function UsageSection() {
	const [usage, setUsage] = useState<UsageSummary | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		api<{ usage: UsageSummary }>("/api/usage")
			.then((r) => setUsage(r.usage))
			.catch((err) => setError(messageOf(err)));
	}, []);

	return (
		<Section title="Usage" description="Estimated from Anthropic list prices. Calls to other providers are counted in tokens only.">
			{error && <Notice>{error}</Notice>}
			{usage && (
				<div className="panel p-4 text-sm">
					<div className="flex flex-wrap gap-x-8 gap-y-2">
						<div>
							<p className="text-xs text-muted">Estimated spend</p>
							<p className="text-lg font-semibold tabular-nums">{formatUsd(usage.totalCostUsd)}</p>
						</div>
						<div>
							<p className="text-xs text-muted">Model calls</p>
							<p className="text-lg font-semibold tabular-nums">{usage.calls}</p>
						</div>
						<div>
							<p className="text-xs text-muted">Tokens in / out</p>
							<p className="text-lg font-semibold tabular-nums">
								{usage.inputTokens.toLocaleString()} / {usage.outputTokens.toLocaleString()}
							</p>
						</div>
					</div>
					{Object.keys(usage.byTask).length > 0 && (
						<table className="mt-4 w-full text-left text-sm">
							<thead className="text-xs text-muted">
								<tr>
									<th className="py-1 font-medium">Task</th>
									<th className="py-1 text-right font-medium">Calls</th>
									<th className="py-1 text-right font-medium">Tokens in</th>
									<th className="py-1 text-right font-medium">Tokens out</th>
									<th className="py-1 text-right font-medium">Cost</th>
								</tr>
							</thead>
							<tbody className="tabular-nums">
								{Object.entries(usage.byTask).map(([task, t]) => (
									<tr key={task} className="border-t border-rule">
										<td className="py-1.5">{TASK_LABEL[task] ?? task}</td>
										<td className="py-1.5 text-right">{t.calls}</td>
										<td className="py-1.5 text-right">{t.inputTokens.toLocaleString()}</td>
										<td className="py-1.5 text-right">{t.outputTokens.toLocaleString()}</td>
										<td className="py-1.5 text-right">{formatUsd(t.costUsd)}</td>
									</tr>
								))}
							</tbody>
						</table>
					)}
					{usage.recent.length > 0 && (
						<details className="mt-3">
							<summary className="cursor-pointer text-xs text-muted">Recent calls</summary>
							<ul className="mt-2 grid gap-1 text-xs text-muted tabular-nums">
								{usage.recent.map((r, i) => (
									<li key={`${r.at}-${i}`}>
										{formatDateTime(r.at)}, {TASK_LABEL[r.task] ?? r.task}, {r.model}, {r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens} in / {r.outputTokens} out
										{r.costUsd !== null && `, ${formatUsd(r.costUsd)}`}
									</li>
								))}
							</ul>
						</details>
					)}
				</div>
			)}
		</Section>
	);
}

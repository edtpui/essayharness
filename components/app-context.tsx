"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { api, messageOf } from "@/lib/api";
import { afterStatusCheck, type ModelDownload } from "@/lib/dictation-audio";
import type { ModelRef, SettingsView } from "@/lib/types";
import { Button } from "./ui";

interface AppState {
	view: SettingsView | null;
	loadError: string | null;
	refresh: () => Promise<void>;
	setView: (view: SettingsView) => void;
	/** The speech model download, followed here so every page shows it and Dictate unlocks when it is done. */
	modelDownload: ModelDownload | null;
	/** Starts it. With `again` it replaces the model that is already there. */
	downloadModel: (again?: boolean) => Promise<void>;
}

interface WhisperApiStatus {
	modelDownloaded: boolean;
	download: ModelDownload | null;
}

const AppContext = createContext<AppState | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
	const [view, setView] = useState<SettingsView | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		try {
			setView(await api<SettingsView>("/api/settings"));
			setLoadError(null);
		} catch (err) {
			setLoadError(messageOf(err));
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const [modelDownload, setModelDownload] = useState<ModelDownload | null>(null);
	const download = useRef<ModelDownload | null>(null);
	const failures = useRef(0);

	const applyStatus = useCallback(
		(answer: ModelDownload | null | "failed") => {
			failures.current = answer === "failed" ? failures.current + 1 : 0;
			const next = afterStatusCheck(download.current, answer, failures.current);
			download.current = next.download;
			setModelDownload(next.download);
			if (next.finished) void refresh();
		},
		[refresh],
	);

	const downloadModel = useCallback(
		async (again = false) => {
			try {
				const status = await api<WhisperApiStatus>("/api/stt/whisper", { body: { again } });
				applyStatus(status.download);
				// Already there: this page had not heard about it.
				if (status.modelDownloaded && !status.download) void refresh();
			} catch (err) {
				applyStatus({ active: false, received: 0, total: 0, error: messageOf(err) });
			}
		},
		[applyStatus, refresh],
	);

	// A download started before this page was loaded is still going on the server.
	useEffect(() => {
		api<WhisperApiStatus>("/api/stt/whisper")
			.then((status) => applyStatus(status.download))
			.catch(() => undefined);
	}, [applyStatus]);

	const downloading = modelDownload?.active ?? false;
	useEffect(() => {
		if (!downloading) return;
		const timer = setInterval(() => {
			api<WhisperApiStatus>("/api/stt/whisper").then(
				(status) => applyStatus(status.download),
				() => applyStatus("failed"),
			);
		}, 1000);
		return () => clearInterval(timer);
	}, [downloading, applyStatus]);

	const value = useMemo(() => ({ view, loadError, refresh, setView, modelDownload, downloadModel }), [view, loadError, refresh, modelDownload, downloadModel]);
	return (
		<AppContext.Provider value={value}>
			<StorageNotices notices={view?.notices ?? []} />
			{children}
		</AppContext.Provider>
	);
}

/** Problems with stored files, above every page. Settings lists them in full, so it has no strip. */
function StorageNotices({ notices }: { notices: string[] }) {
	const pathname = usePathname();
	const [hidden, setHidden] = useState("");
	const text = notices.join("\n");
	if (!text || hidden === text || pathname === "/settings") return null;
	return (
		<div role="status" className="border-b border-rule bg-warn-wash">
			<div className="container flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5 text-sm text-warn">
				<div className="min-w-0 flex-1">
					{notices.map((notice) => (
						<p key={notice}>{notice}</p>
					))}
				</div>
				<Button variant="ghost" size="sm" onClick={() => setHidden(text)}>
					Hide
				</Button>
			</div>
		</div>
	);
}

export function useApp(): AppState {
	const ctx = useContext(AppContext);
	if (!ctx) throw new Error("useApp must be used inside AppProvider");
	return ctx;
}

/** What dictation needs to know: the language, the chosen engine, and whether that engine is ready. */
export function useDictationSettings(): {
	language: string;
	engine: "deepgram" | "whisper";
	deepgramReady: boolean;
	whisperAvailable: boolean;
	whisperModelReady: boolean;
	known: boolean;
} {
	const { view } = useApp();
	return {
		language: view?.settings.dictationLanguage ?? "en",
		engine: view?.settings.dictationEngine ?? "whisper",
		deepgramReady: view ? (view.credentials.deepgram?.source ?? "none") !== "none" : false,
		whisperAvailable: view?.whisper.available ?? false,
		whisperModelReady: view?.whisper.modelDownloaded ?? false,
		known: view !== null,
	};
}

function needsKey(view: SettingsView | null, model: (view: SettingsView) => ModelRef): boolean {
	if (!view) return false;
	const { provider } = model(view);
	return provider !== "custom" && (view.credentials[provider]?.source ?? "none") === "none";
}

/** True once settings are loaded and the writing model still has no API key. */
export function useNeedsKey(): boolean {
	return needsKey(useApp().view, (view) => view.settings.mainModel);
}

/** The same for the model that sorts notes into the bank. */
export function useSortingNeedsKey(): boolean {
	return needsKey(useApp().view, (view) => view.settings.extractionModel ?? view.settings.mainModel);
}

export function useModelLabel(): string {
	const { view } = useApp();
	if (!view) return "";
	return view.settings.mainModel.model;
}

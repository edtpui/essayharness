"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, messageOf } from "@/lib/api";
import type { SettingsView } from "@/lib/types";

interface AppState {
	view: SettingsView | null;
	loadError: string | null;
	refresh: () => Promise<void>;
	setView: (view: SettingsView) => void;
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

	const value = useMemo(() => ({ view, loadError, refresh, setView }), [view, loadError, refresh]);
	return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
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

/** True once settings are loaded and the writing model still has no API key. */
export function useNeedsKey(): boolean {
	const { view } = useApp();
	if (!view || view.settings.mainModel.provider === "custom") return false;
	return (view.credentials[view.settings.mainModel.provider]?.source ?? "none") === "none";
}

export function useModelLabel(): string {
	const { view } = useApp();
	if (!view) return "";
	return view.settings.mainModel.model;
}

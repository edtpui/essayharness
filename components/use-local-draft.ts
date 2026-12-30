"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { afterEditSaved, carryLate, drafts, parseEdit, sameFields, storedEdit, type Fields, type RecordEdit } from "@/lib/drafts";

/** The raw draft stored under a key. Null while rendering on the server. */
export function useStoredDraft(key: string | null): string | null {
	const subscribe = useCallback((listener: () => void) => (key ? drafts.subscribe(key, listener) : () => undefined), [key]);
	return useSyncExternalStore(
		subscribe,
		() => (key ? drafts.get(key) : null),
		() => null,
	);
}

/** A text value mirrored to localStorage, so an unsent dictation survives a
 *  reload, a closed tab or a move to another page. Calling the setter after
 *  the field has left the screen adds what is new to the draft as it is then. */
export function useLocalDraft(key: string | null): [string, (value: string) => void] {
	const stored = useStoredDraft(key);
	const [unkeyed, setUnkeyed] = useState("");
	const value = key ? (stored ?? "") : unkeyed;
	const known = useRef(value);
	known.current = value;
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	const set = useCallback(
		(next: string) => {
			if (!key) {
				setUnkeyed(next);
				return;
			}
			drafts.set(key, mounted.current ? next : carryLate(drafts.get(key) ?? "", known.current, next));
			known.current = next;
		},
		[key],
	);

	return [value, set];
}

export interface RecordEditor<T extends Fields> {
	value: T;
	dirty: boolean;
	/** The stored edit, when there is one. */
	edit: RecordEdit<T> | null;
	/** The record changed since the edit began. */
	stale: boolean;
	update: (change: (value: T) => T) => void;
	/** Call after `submitted` was saved; typing done meanwhile stays. */
	settle: (submitted: T, saved: T, version: string) => void;
	/** Replaces the edit, for example with one combined with newer changes. */
	replace: (edit: RecordEdit<T>) => void;
	discard: () => void;
}

/** Unsaved edits to a record, kept under `key` until saved or discarded, so
 *  closing the form, filtering it away or leaving the page loses nothing.
 *  `version` is the record's updatedAt. */
export function useRecordEdit<T extends Fields>(key: string, saved: T, version: string): RecordEditor<T> {
	const raw = useStoredDraft(key);
	const latest = useRef({ saved, version });
	latest.current = { saved, version };
	const edit = useMemo(() => {
		const stored = parseEdit(raw, latest.current.saved);
		return stored && !sameFields(stored.base, stored.value) ? stored : null;
	}, [raw]);

	const actions = useMemo(() => {
		const replace = (next: RecordEdit<T>) => drafts.set(key, storedEdit(next));
		// Reads the store, not the render, so changes that land together or late all count.
		const current = (): RecordEdit<T> => parseEdit(drafts.get(key), latest.current.saved) ?? { version: latest.current.version, base: latest.current.saved, value: latest.current.saved };
		return {
			replace,
			update: (change: (value: T) => T) => {
				const now = current();
				replace({ ...now, value: change(now.value) });
			},
			settle: (submitted: T, savedNow: T, versionNow: string) => {
				latest.current = { saved: savedNow, version: versionNow };
				replace(afterEditSaved(current(), submitted, savedNow, versionNow));
			},
			discard: () => drafts.set(key, null),
		};
	}, [key]);

	return { value: edit?.value ?? saved, dirty: edit !== null, edit, stale: edit !== null && edit.version !== version, ...actions };
}

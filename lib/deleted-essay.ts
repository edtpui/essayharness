/* Carries a just-deleted essay from its page to the Essays page, which offers Undo. */

const KEY = "eh-deleted-essay";

export interface DeletedEssay {
	id: string;
	title: string;
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function rememberDeleted(essay: DeletedEssay, store: Store = window.sessionStorage): void {
	try {
		store.setItem(KEY, JSON.stringify({ id: essay.id, title: essay.title }));
	} catch {
		// storage unavailable: the essay is deleted all the same, just without the offer
	}
}

/** Read once: the offer goes away with the next visit to the page. */
export function takeDeleted(store: Store = window.sessionStorage): DeletedEssay | null {
	try {
		const raw = store.getItem(KEY);
		store.removeItem(KEY);
		const data = raw ? (JSON.parse(raw) as Partial<DeletedEssay>) : null;
		return typeof data?.id === "string" && typeof data.title === "string" ? { id: data.id, title: data.title } : null;
	} catch {
		return null;
	}
}

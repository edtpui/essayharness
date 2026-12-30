import type { Category, Experience, ExperienceInput } from "./types";

/* The experience editor's fields as text, so unsaved edits can be stored,
 * compared and combined field by field. */

const TEXT_FIELDS = ["title", "category", "timeframe", "summary", "role", "details", "actions", "outcomes", "reflections"] as const;
/** List fields and what separates their items. */
export const LIST_FIELDS = { skills: ",", people: "\n", quotes: "\n" } as const;

type TextField = (typeof TEXT_FIELDS)[number];
type ListField = keyof typeof LIST_FIELDS;
export type ExperienceForm = Record<TextField | ListField, string>;

export const FORM_LABELS: Record<TextField | ListField, string> = {
	title: "Title",
	category: "Category",
	timeframe: "When",
	summary: "Summary",
	role: "Role",
	details: "What happened",
	actions: "What I did",
	outcomes: "Outcomes",
	reflections: "Reflections",
	skills: "Shows",
	people: "People",
	quotes: "In your words",
};

const joined = (items: readonly string[], field: ListField) => items.join(field === "skills" ? ", " : "\n");

export function toForm(e?: Experience): ExperienceForm {
	const form = { skills: joined(e?.skills ?? [], "skills"), people: joined(e?.people ?? [], "people"), quotes: joined(e?.quotes ?? [], "quotes") } as ExperienceForm;
	for (const key of TEXT_FIELDS) form[key] = e?.[key] ?? (key === "category" ? "other" : "");
	return form;
}

/** What to save. A list that was not touched is sent as it was stored, since
 *  an item may itself contain a comma or a line break. */
export function toInput(form: ExperienceForm, stored?: Experience): ExperienceInput {
	const list = (field: ListField) => {
		if (stored && form[field] === joined(stored[field], field)) return stored[field];
		return form[field]
			.split(LIST_FIELDS[field])
			.map((s) => s.trim())
			.filter(Boolean);
	};
	return {
		title: form.title,
		category: form.category as Category,
		timeframe: form.timeframe,
		summary: form.summary,
		role: form.role,
		details: form.details,
		actions: form.actions,
		outcomes: form.outcomes,
		reflections: form.reflections,
		skills: list("skills"),
		people: list("people"),
		quotes: list("quotes"),
	};
}

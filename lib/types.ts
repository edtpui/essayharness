import { z } from "zod";
import { isProviderId } from "./providers";

/* Shared record shapes. Every stored file is validated against these on read,
 * so new optional fields must carry a default to keep older files readable. */

export const CATEGORIES = [
	"background",
	"academic",
	"leadership",
	"service",
	"work",
	"challenge",
	"achievement",
	"interest",
	"goal",
	"values",
	"other",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<Category, string> = {
	background: "Background & identity",
	academic: "Academic",
	leadership: "Leadership",
	service: "Service & community",
	work: "Work & responsibilities",
	challenge: "Challenges",
	achievement: "Achievements",
	interest: "Interests",
	goal: "Goals",
	values: "Values & influences",
	other: "Other",
};

const isoDate = z.string();

export const ExperienceSchema = z.object({
	id: z.string(),
	title: z.string(),
	category: z.enum(CATEGORIES),
	timeframe: z.string().default(""),
	summary: z.string().default(""),
	role: z.string().default(""),
	details: z.string().default(""),
	actions: z.string().default(""),
	outcomes: z.string().default(""),
	reflections: z.string().default(""),
	skills: z.array(z.string()).default([]),
	people: z.array(z.string()).default([]),
	quotes: z.array(z.string()).default([]),
	sourceEntryIds: z.array(z.string()).default([]),
	createdAt: isoDate,
	updatedAt: isoDate,
});
export type Experience = z.infer<typeof ExperienceSchema>;

/** Fields a person edits directly. */
export const ExperienceInputSchema = z.object({
	title: z.string().trim().min(1, "Title is required").max(200),
	category: z.enum(CATEGORIES),
	timeframe: z.string().max(200),
	summary: z.string().max(4000),
	role: z.string().max(1000),
	details: z.string().max(20000),
	actions: z.string().max(20000),
	outcomes: z.string().max(20000),
	reflections: z.string().max(20000),
	skills: z.array(z.string().max(100)).max(50),
	people: z.array(z.string().max(200)).max(50),
	quotes: z.array(z.string().max(1000)).max(30),
});
export type ExperienceInput = z.infer<typeof ExperienceInputSchema>;

/** Saving an edit. With baseUpdatedAt (the updatedAt the editor was opened
 *  with), the save is refused when the experience has changed since. */
export const ExperienceUpdateSchema = ExperienceInputSchema.extend({ baseUpdatedAt: z.string().optional() });

export const ENTRY_SOURCES = ["dictation", "typed", "interview", "import", "chat"] as const;
export type EntrySource = (typeof ENTRY_SOURCES)[number];

export const ExtractionSchema = z.object({
	status: z.enum(["pending", "running", "done", "failed"]),
	error: z.string().default(""),
	/** Sorted, but something may have limited the result, such as a small context size. */
	warning: z.string().default(""),
	experienceIds: z.array(z.string()).default([]),
	at: z.string().default(""),
	model: z.string().default(""),
});
export type Extraction = z.infer<typeof ExtractionSchema>;

export const CONTRIBUTION_FIELDS = [
	"title",
	"timeframe",
	"role",
	"summary",
	"details",
	"actions",
	"outcomes",
	"reflections",
	"skills",
	"people",
	"quotes",
] as const;

/** Wording in an experience that a note supplied, so sorting the corrected
 *  note again can replace that wording and nothing else. */
export const ContributionSchema = z.object({
	experienceId: z.string(),
	field: z.enum(CONTRIBUTION_FIELDS),
	text: z.string(),
	/** False when the experience already said it: the note agrees with that wording but did not add it. */
	added: z.boolean().default(true),
});
export type Contribution = z.infer<typeof ContributionSchema>;

export const DOCUMENT_KINDS = ["essay", "story", "resume", "notes", "other"] as const;

export const ReviewSchema = z.object({
	status: z.enum(["pending", "running", "done", "failed"]),
	error: z.string().default(""),
	warning: z.string().default(""),
	kind: z.enum(DOCUMENT_KINDS).default("other"),
	summary: z.string().default(""),
	strengths: z.array(z.string()).default([]),
	weaknesses: z.array(z.string()).default([]),
	suggestions: z.array(z.string()).default([]),
	goodFor: z.array(z.string()).default([]),
	at: z.string().default(""),
	model: z.string().default(""),
});
export type Review = z.infer<typeof ReviewSchema>;

export const EntrySchema = z.object({
	id: z.string(),
	createdAt: isoDate,
	updatedAt: isoDate,
	source: z.enum(ENTRY_SOURCES),
	title: z.string().default(""),
	/** The question this note answers, if any. */
	prompt: z.string().default(""),
	text: z.string(),
	essayId: z.string().nullable().default(null),
	questionId: z.string().nullable().default(null),
	interviewQuestionId: z.string().nullable().default(null),
	/** The applicant's own finished writing, used as a voice reference when drafting. */
	writingSample: z.boolean().default(false),
	extraction: ExtractionSchema,
	contributions: z.array(ContributionSchema).default([]),
	/** For uploaded documents: the coach's review of the piece. */
	review: ReviewSchema.nullable().default(null),
});
export type Entry = z.infer<typeof EntrySchema>;

/** A note as the API returns it. `queued` means it is waiting its turn to be
 *  sorted; that is known only to the running server, so it is never stored. */
export type EntryView = Entry & { queued: boolean };

export const ProfileSchema = z.object({
	name: z.string().default(""),
	education: z.string().default(""),
	field: z.string().default(""),
	goals: z.string().default(""),
	location: z.string().default(""),
	other: z.string().default(""),
	updatedAt: z.string().default(""),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const ProfileInputSchema = z.object({
	name: z.string().max(200),
	education: z.string().max(2000),
	field: z.string().max(2000),
	goals: z.string().max(4000),
	location: z.string().max(500),
	other: z.string().max(8000),
});

/* ---------- experience bank export / import ---------- */

/** A whole experience bank in one file: the profile, every note, and every
 *  experience sorted from them. Essays, settings, and API keys are not part
 *  of the bank and are never exported. */
export const BankExportSchema = z.object({
	app: z.literal("essayharness"),
	kind: z.literal("experience-bank"),
	version: z.literal(1),
	exportedAt: z.string().default(""),
	profile: ProfileSchema.nullable().default(null),
	entries: z.array(EntrySchema).max(10_000).default([]),
	experiences: z.array(ExperienceSchema).max(10_000).default([]),
	/** Record files that could not be read, so are missing from this file. */
	unreadable: z.array(z.string()).default([]),
});
export type BankExport = z.infer<typeof BankExportSchema>;

export interface BankImportResult {
	entriesAdded: number;
	entriesSkipped: number;
	experiencesAdded: number;
	experiencesSkipped: number;
	profileImported: boolean;
}

/* ---------- full backup ---------- */

/** Everything except API keys. Records are checked one by one on restore, so
 *  a single damaged item cannot block the rest. */
export const BackupSchema = z.object({
	app: z.literal("essayharness"),
	kind: z.literal("backup"),
	version: z.literal(1),
	exportedAt: z.string().default(""),
	profile: z.unknown().default(null),
	interview: z.unknown().default(null),
	settings: z.unknown().default(null),
	entries: z.array(z.unknown()).default([]),
	experiences: z.array(z.unknown()).default([]),
	essays: z.array(z.unknown()).default([]),
	/** Record files that could not be read, so are missing from this file. */
	unreadable: z.array(z.string()).default([]),
});
export type Backup = z.infer<typeof BackupSchema>;

export interface RestoreCount {
	added: number;
	/** Already here, so left as they are. */
	skipped: number;
	/** Not readable as this kind of record. */
	invalid: number;
}

export interface RestoreResult {
	entries: RestoreCount;
	experiences: RestoreCount;
	essays: RestoreCount;
	interviewQuestionsAdded: number;
	profileRestored: boolean;
	settingsRestored: boolean;
}

export interface TrashItem {
	collection: "entries" | "experiences" | "essays";
	id: string;
	title: string;
	deletedAt: string;
}

export const LimitSchema = z.object({
	unit: z.enum(["words", "characters"]),
	value: z.number().int().min(1).max(100000),
});
export type Limit = z.infer<typeof LimitSchema>;

export const OutlineBeatSchema = z.object({
	beat: z.string(),
	experienceIds: z.array(z.string()).default([]),
});

export const AngleSchema = z.object({
	title: z.string(),
	pitch: z.string(),
	experienceIds: z.array(z.string()).default([]),
	outline: z.array(OutlineBeatSchema).default([]),
});
export type Angle = z.infer<typeof AngleSchema>;

export const PlanSchema = z.object({
	createdAt: isoDate,
	model: z.string(),
	assessment: z.string(),
	angles: z.array(AngleSchema),
	recommendedAngle: z.number().int(),
	ready: z.boolean(),
	/** The question's wording changed after this plan was made; drafts don't follow it. */
	stale: z.boolean().default(false),
	/** Something the applicant should know about how this was made, or "". */
	warning: z.string().default(""),
});
export type Plan = z.infer<typeof PlanSchema>;

export const QuestionSchema = z.object({
	id: z.string(),
	createdAt: isoDate,
	question: z.string(),
	why: z.string().default(""),
	priority: z.enum(["critical", "helpful"]),
	status: z.enum(["open", "answered", "skipped"]),
	entryId: z.string().nullable().default(null),
	answeredAt: z.string().nullable().default(null),
});
export type Question = z.infer<typeof QuestionSchema>;

export const VERSION_KINDS = ["draft", "revision", "tighten", "manual"] as const;
export const VersionSchema = z.object({
	id: z.string(),
	createdAt: isoDate,
	kind: z.enum(VERSION_KINDS),
	text: z.string(),
	words: z.number().int(),
	characters: z.number().int(),
	model: z.string().default(""),
	instruction: z.string().default(""),
	angle: z.string().default(""),
	/** Experiences the applicant asked for beyond the angle's; later revisions keep them in view. */
	experienceIds: z.array(z.string()).default([]),
	/** Something the applicant should know about this version, or "". */
	warning: z.string().default(""),
});
export type Version = z.infer<typeof VersionSchema>;

export const AUDIT_PROBLEMS = ["unsupported", "embellished", "contradiction"] as const;
export const AuditIssueSchema = z.object({
	/** The passage in the draft, or "" when the checker did not quote one. */
	excerpt: z.string(),
	problem: z.enum(AUDIT_PROBLEMS),
	explanation: z.string(),
	suggestion: z.string(),
});
export type AuditIssue = z.infer<typeof AuditIssueSchema>;

export const AuditSchema = z.object({
	versionId: z.string(),
	createdAt: isoDate,
	model: z.string(),
	summary: z.string(),
	issues: z.array(AuditIssueSchema),
	/** Something the applicant should know about how this was checked, or "". */
	warning: z.string().default(""),
});
export type Audit = z.infer<typeof AuditSchema>;

export const CHAT_ACTIONS = ["none", "plan", "draft", "revise", "check"] as const;
export type ChatAction = (typeof CHAT_ACTIONS)[number];

export const ChatMessageSchema = z.object({
	id: z.string(),
	createdAt: isoDate,
	role: z.enum(["user", "assistant"]),
	text: z.string(),
	/** User message saved into the bank as a note. */
	entryId: z.string().nullable().default(null),
	/** That note was deleted since, so the applicant has withdrawn what the message says. */
	noteDeleted: z.boolean().default(false),
	/** The application question this message belongs to, when the essay has several. */
	partId: z.string().nullable().default(null),
	/** Assistant message: the work it did and what that produced. */
	action: z.enum(CHAT_ACTIONS).default("none"),
	versionId: z.string().nullable().default(null),
	/** Why the turn failed: on the applicant's message when there was no reply, on the reply when its action failed. */
	error: z.string().default(""),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

/** One question of an application, with its own plan, gap questions, drafts
 *  and fact check. An application with several questions is one essay with
 *  several parts, worked on in a single chat. */
export const EssayPartSchema = z.object({
	id: z.string(),
	prompt: z.string(),
	limit: LimitSchema.nullable().default(null),
	plan: PlanSchema.nullable().default(null),
	selectedAngle: z.number().int().default(0),
	questions: z.array(QuestionSchema).default([]),
	versions: z.array(VersionSchema).default([]),
	audit: AuditSchema.nullable().default(null),
});
export type EssayPart = z.infer<typeof EssayPartSchema>;

export const EssaySchema = z.object({
	id: z.string(),
	createdAt: isoDate,
	updatedAt: isoDate,
	title: z.string(),
	scholarship: z.string().default(""),
	prompt: z.string(),
	limit: LimitSchema.nullable().default(null),
	criteria: z.string().default(""),
	criteriaResearch: z.boolean().default(false),
	notes: z.string().default(""),
	plan: PlanSchema.nullable().default(null),
	selectedAngle: z.number().int().default(0),
	questions: z.array(QuestionSchema).default([]),
	versions: z.array(VersionSchema).default([]),
	audit: AuditSchema.nullable().default(null),
	/** The application's questions. The top-level prompt, limit, plan,
	 *  questions, versions and audit above mirror the first part, so older
	 *  readers keep working; parts is the real state. */
	parts: z.array(EssayPartSchema).default([]),
	messages: z.array(ChatMessageSchema).default([]),
});
export type Essay = z.infer<typeof EssaySchema>;

export const BriefPartInputSchema = z.object({
	/** Set when editing: keeps that question's plan, drafts and answers. */
	id: z.string().optional(),
	prompt: z.string().trim().min(1, "Paste the question").max(10000),
	limit: LimitSchema.nullable(),
});
export type BriefPartInput = z.infer<typeof BriefPartInputSchema>;

export const EssayBriefInputSchema = z.object({
	title: z.string().trim().min(1, "Give the essay a title").max(300),
	scholarship: z.string().max(300),
	parts: z.array(BriefPartInputSchema).min(1, "Add at least one question").max(12),
	criteria: z.string().max(10000),
	criteriaResearch: z.boolean().default(false),
	notes: z.string().max(10000),
	/** Questions the applicant agreed to delete along with their plan, answers and drafts. */
	removePartIds: z.array(z.string()).max(50).optional(),
});
export type EssayBriefInput = z.infer<typeof EssayBriefInputSchema>;

export const InterviewQuestionSchema = z.object({
	id: z.string(),
	question: z.string(),
	theme: z.string().default(""),
	why: z.string().default(""),
	status: z.enum(["open", "answered", "skipped"]),
	entryId: z.string().nullable().default(null),
});
export type InterviewQuestion = z.infer<typeof InterviewQuestionSchema>;

export const InterviewSchema = z.object({
	createdAt: z.string().default(""),
	model: z.string().default(""),
	questions: z.array(InterviewQuestionSchema).default([]),
});
export type Interview = z.infer<typeof InterviewSchema>;

/** A model provider id from lib/providers.ts. */
export type Provider = string;

export const ModelRefSchema = z.object({
	provider: z.string().refine(isProviderId, "Unknown provider"),
	model: z.string().trim().min(1, "Choose a model").max(200),
});
export type ModelRef = z.infer<typeof ModelRefSchema>;

export const SettingsSchema = z.object({
	mainModel: ModelRefSchema.default({ provider: "anthropic", model: "claude-opus-5-5" }),
	/** Model for sorting notes into the bank; null means "same as main". */
	extractionModel: ModelRefSchema.nullable().default(null),
	customBaseUrl: z.string().default("http://localhost:11434/v1"),
	customName: z.string().default("Local model"),
	/** The custom endpoint's context size in tokens; null when unknown, and then nothing is cut to fit. */
	contextTokens: z.number().int().min(1024).max(10_000_000).nullable().default(null),
	dictationLanguage: z.string().default("en"),
	/** How dictation is transcribed: on this computer with Whisper, or by Deepgram's cloud service. */
	dictationEngine: z.enum(["deepgram", "whisper"]).default("whisper"),
	/** The most gap questions one planning pass may ask; null lets the model decide. */
	maxQuestions: z.number().int().min(1).max(12).nullable().default(6),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const SettingsInputSchema = z.object({
	mainModel: ModelRefSchema,
	extractionModel: ModelRefSchema.nullable(),
	customBaseUrl: z
		.string()
		.trim()
		.max(500)
		.refine((v) => v === "" || /^https?:\/\/\S+$/i.test(v), "Base URL must start with http:// or https://"),
	customName: z.string().trim().max(100),
	contextTokens: z.number().int().min(1024).max(10_000_000).nullable().optional(),
	dictationLanguage: z.string().trim().min(2).max(20),
	dictationEngine: z.enum(["deepgram", "whisper"]),
	maxQuestions: z.number().int().min(1).max(12).nullable(),
});

/** A provider id, or "deepgram". */
export type CredentialName = string;

export interface CredentialStatus {
	source: "saved" | "env" | "none";
	hint: string;
}

export interface WhisperStatus {
	/** The whisper-server binary is present (bundled with the desktop app, or found on PATH). */
	available: boolean;
	/** The speech model has been downloaded into the data folder. */
	modelDownloaded: boolean;
}

export interface SettingsView {
	settings: Settings;
	credentials: Record<string, CredentialStatus>;
	dataDir: string;
	whisper: WhisperStatus;
	/** True for a first-time user: offer the guided tour. */
	offerTour: boolean;
	/** Problems with stored files that the person should know about, ready to show. */
	notices: string[];
}

export const USAGE_TASKS = ["extract", "plan", "interview", "draft", "revise", "tighten", "audit", "chat", "review", "test"] as const;
export type UsageTask = (typeof USAGE_TASKS)[number];

export interface UsageRecord {
	at: string;
	task: UsageTask;
	provider: Provider;
	model: string;
	essayId: string | null;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number | null;
}

export interface UsageSummary {
	totalCostUsd: number;
	unpricedCalls: number;
	calls: number;
	inputTokens: number;
	outputTokens: number;
	byTask: Record<string, { calls: number; costUsd: number; inputTokens: number; outputTokens: number }>;
	byEssay: Record<string, number>;
	recent: UsageRecord[];
}

/** Streamed generation protocol: one JSON object per line. */
/** Streamed chat turn protocol: one JSON object per line. */
export type ChatEvent =
	| { type: "message"; message: ChatMessage }
	| { type: "status"; text: string }
	| { type: "delta"; text: string }
	| { type: "version"; version: Version }
	| { type: "essay"; essay: Essay }
	| { type: "error"; message: string };

export type GenerationEvent =
	| { type: "delta"; text: string }
	| { type: "done"; version: Version }
	| { type: "error"; message: string };

export const GRAPH_NODE_KINDS = ["experience", "skill", "person", "essay", "document"] as const;
export type GraphNodeKind = (typeof GRAPH_NODE_KINDS)[number];

export interface GraphNode {
	id: string;
	kind: GraphNodeKind;
	label: string;
	/** Experience category, for colouring. */
	category?: Category;
	detail: string;
	href?: string;
}

export interface GraphEdge {
	source: string;
	target: string;
	kind: "shows" | "involves" | "uses" | "from";
}

/** The result of an update check against the project's GitHub releases. */
export interface UpdateInfo {
	/** The version that is running, or null when it cannot be determined. */
	current: string | null;
	/** The newest released version, or null when no check has succeeded. */
	latest: string | null;
	updateAvailable: boolean;
	/** The release page, for reading what changed. */
	releaseUrl: string | null;
	/** The installer for this machine, or null when the release has none
	 * (Linux and Docker update from the release page instead). */
	downloadUrl: string | null;
	checkedAt: string | null;
	/** Why the check could not be completed, or "" when it could. */
	error: string;
}

export interface GraphData {
	nodes: GraphNode[];
	edges: GraphEdge[];
}

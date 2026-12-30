import fs from "node:fs/promises";
import { existsSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { ZodType } from "zod";
import { HttpError } from "./errors";

/* Plain JSON files under one data directory: one file per record, written
 * atomically (temp file + rename), with in-process locks around every
 * read-modify-write. This app runs as a single server process, so
 * in-process locking is sufficient. */

export function dataDir(): string {
	const configured = process.env.SE_DATA_DIR?.trim();
	if (configured) return path.resolve(/*turbopackIgnore: true*/ configured);
	const dir = path.join(os.homedir(), ".essayharness");
	// The data folder was called .scholarship-essays before the v0.2.0 rename;
	// move an existing folder to the new name so nobody's bank is left behind.
	const legacy = path.join(os.homedir(), ".scholarship-essays");
	try {
		if (!existsSync(dir) && existsSync(legacy)) renameSync(legacy, dir);
	} catch {
		if (existsSync(legacy)) return legacy;
	}
	// The data folder is runtime state outside the build; keep the bundler from tracing it.
	return path.resolve(/*turbopackIgnore: true*/ dir);
}

const ID_PATTERN = /^[a-z]{1,4}_[a-f0-9]{12}$/;

export function newId(prefix: string): string {
	return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export function assertId(id: string): void {
	if (!ID_PATTERN.test(id)) throw new HttpError(400, `Invalid id "${id.slice(0, 40)}"`);
}

export function isRecordId(id: string): boolean {
	return ID_PATTERN.test(id);
}

export function nowIso(): string {
	return new Date().toISOString();
}

type LockState = { locks: Map<string, Promise<unknown>> };
const g = globalThis as typeof globalThis & { __seStoreLocks?: LockState };
const lockState: LockState = (g.__seStoreLocks ??= { locks: new Map() });

/** Runs fn after every earlier holder of the same key has finished. */
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const prev = lockState.locks.get(key) ?? Promise.resolve();
	const run = prev.catch(() => undefined).then(fn);
	const tail = run.catch(() => undefined);
	lockState.locks.set(key, tail);
	void tail.then(() => {
		if (lockState.locks.get(key) === tail) lockState.locks.delete(key);
	});
	return run;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function writeFileAtomic(file: string, data: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	await fs.writeFile(tmp, data, { encoding: "utf8", mode: 0o600 });
	try {
		await renameWithRetry(tmp, file);
	} catch (err) {
		await fs.rm(tmp, { force: true });
		throw err;
	}
}

async function renameWithRetry(from: string, to: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await fs.rename(from, to);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			// Windows: antivirus or an indexer can hold the target briefly.
			if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 6) {
				await sleep(40 * (attempt + 1));
				continue;
			}
			throw err;
		}
	}
}

export class CorruptRecordError extends Error {
	constructor(
		public readonly file: string,
		detail: string,
	) {
		super(`Stored file ${file} is unreadable: ${detail}`);
		this.name = "CorruptRecordError";
	}
}

export async function readJsonFile<T>(file: string, schema: ZodType<T>): Promise<T | null> {
	let raw: string;
	try {
		raw = await fs.readFile(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (err) {
		throw new CorruptRecordError(file, (err as Error).message);
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) throw new CorruptRecordError(file, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
	return parsed.data;
}

export const COLLECTIONS = ["entries", "experiences", "essays"] as const;
export type CollectionName = (typeof COLLECTIONS)[number];

export interface Collection<T extends { id: string }> {
	get(id: string): Promise<T | null>;
	require(id: string, label: string): Promise<T>;
	/** Whether the record's file is there, readable or not. */
	exists(id: string): Promise<boolean>;
	list(): Promise<T[]>;
	/** list(), plus the files that could not be read, as "entries/ent_….json". */
	listAll(): Promise<{ items: T[]; unreadable: string[] }>;
	put(item: T): Promise<void>;
	update(id: string, label: string, fn: (current: T) => T | Promise<T>): Promise<T>;
	/** Moves the record to the trash. `links` is what restoring it should reconnect. */
	remove(id: string, links?: unknown): Promise<void>;
}

export function collection<T extends { id: string }>(name: CollectionName, schema: ZodType<T>): Collection<T> {
	const dir = () => path.join(dataDir(), name);
	const file = (id: string) => {
		assertId(id);
		return path.join(dir(), `${id}.json`);
	};
	const key = (id: string) => `${name}:${id}`;
	const write = (item: T) => writeFileAtomic(file(item.id), `${JSON.stringify(item, null, 2)}\n`);

	const api: Collection<T> = {
		get: async (id) => readJsonFile(file(id), schema),
		async require(id, label) {
			const item = await api.get(id);
			if (!item) throw new HttpError(404, `${label} not found`);
			return item;
		},
		exists: async (id) => existsSync(file(id)),
		list: async () => (await api.listAll()).items,
		async listAll() {
			let names: string[];
			try {
				names = await fs.readdir(dir());
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") return { items: [], unreadable: [] };
				throw err;
			}
			const items: T[] = [];
			const unreadable: string[] = [];
			for (const fileName of names) {
				if (!fileName.endsWith(".json")) continue;
				const id = fileName.slice(0, -5);
				if (!ID_PATTERN.test(id)) continue;
				try {
					const item = await readJsonFile(path.join(dir(), fileName), schema);
					if (item) items.push(item);
				} catch (err) {
					// One damaged file must not hide the rest; it stays on disk for repair.
					console.error(`[store] skipping ${name}/${fileName}:`, (err as Error).message);
					unreadable.push(`${name}/${fileName}`);
				}
			}
			return { items, unreadable };
		},
		put: (item) => withLock(key(item.id), () => write(item)),
		update: (id, label, fn) =>
			withLock(key(id), async () => {
				const current = await api.get(id);
				if (!current) throw new HttpError(404, `${label} not found`);
				const next = await fn(current);
				await write(next);
				return next;
			}),
		remove: (id, links = null) =>
			withLock(key(id), async () => {
				const record = await readJsonFile(file(id), schema);
				if (!record) return;
				const trashed: Trashed<T> = { deletedAt: nowIso(), record, links };
				// Written before the original goes, so a crash in between loses nothing.
				await writeFileAtomic(trashPath(name, id), `${JSON.stringify(trashed, null, 2)}\n`);
				await fs.rm(file(id), { force: true });
			}),
	};
	return api;
}

/* Deleted records wait in trash/<collection>/ so a deletion can be undone. */

export const TRASH_DAYS = 30;

export interface Trashed<T> {
	deletedAt: string;
	record: T;
	links: unknown;
}

function trashPath(name: CollectionName, id: string): string {
	assertId(id);
	return path.join(dataDir(), "trash", name, `${id}.json`);
}

export function readTrashed<T>(name: CollectionName, id: string, schema: ZodType<Trashed<T>>): Promise<Trashed<T> | null> {
	return readJsonFile(trashPath(name, id), schema);
}

export async function listTrashedIds(name: CollectionName): Promise<string[]> {
	try {
		const names = await fs.readdir(path.join(dataDir(), "trash", name));
		return names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter((id) => ID_PATTERN.test(id));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
}

export function dropTrashed(name: CollectionName, id: string): Promise<void> {
	return fs.rm(trashPath(name, id), { force: true });
}

/** Deletes trash older than TRASH_DAYS for good. Best effort: never fails its caller. */
export async function purgeTrash(now = Date.now()): Promise<void> {
	for (const name of COLLECTIONS) {
		try {
			for (const id of await listTrashedIds(name)) {
				// The file is written once, when the record is deleted.
				const { mtimeMs } = await fs.stat(trashPath(name, id));
				if (now - mtimeMs > TRASH_DAYS * 86_400_000) await dropTrashed(name, id);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[store] emptying trash/${name}:`, (err as Error).message);
		}
	}
}

/** Whether a collection holds any record, without reading them. */
export async function hasRecords(name: CollectionName): Promise<boolean> {
	try {
		const names = await fs.readdir(path.join(dataDir(), name));
		return names.some((n) => n.endsWith(".json") && ID_PATTERN.test(n.slice(0, -5)));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
}

export type SingletonName = "settings" | "credentials" | "profile" | "interview" | "onboarding";

export function singletonPath(name: SingletonName): string {
	return path.join(dataDir(), `${name}.json`);
}

export async function hasSingleton(name: SingletonName): Promise<boolean> {
	return existsSync(singletonPath(name));
}

export async function readSingleton<T>(name: SingletonName, schema: ZodType<T>, fallback: () => T): Promise<T> {
	try {
		return (await readJsonFile(singletonPath(name), schema)) ?? fallback();
	} catch (err) {
		if (!(err instanceof CorruptRecordError)) throw err;
		// Under the lock, so a file that was repaired meanwhile is not set aside.
		return withLock(`singleton:${name}`, () => readOrSetAside(name, schema, fallback));
	}
}

/** An unreadable singleton would block every read and also the save that
 *  replaces it. It is renamed, never deleted, and the app carries on with defaults. */
async function readOrSetAside<T>(name: SingletonName, schema: ZodType<T>, fallback: () => T): Promise<T> {
	const file = singletonPath(name);
	try {
		return (await readJsonFile(file, schema)) ?? fallback();
	} catch (err) {
		if (!(err instanceof CorruptRecordError)) throw err;
		const aside = `${file}.corrupt-${nowIso().replace(/\D/g, "")}`;
		await renameWithRetry(file, aside);
		console.error(`[store] ${err.message}. Kept as ${aside}.`);
		return fallback();
	}
}

/** Full paths of the unreadable singletons that were set aside, oldest first. */
export async function setAsideFiles(): Promise<{ name: SingletonName; file: string }[]> {
	let names: string[];
	try {
		names = await fs.readdir(/*turbopackIgnore: true*/ dataDir());
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	return names.sort().flatMap((fileName) => {
		const match = /^(settings|credentials|profile|interview|onboarding)\.json\.corrupt-\d+$/.exec(fileName);
		return match ? [{ name: match[1] as SingletonName, file: path.join(dataDir(), fileName) }] : [];
	});
}

export function updateSingleton<T>(name: SingletonName, schema: ZodType<T>, fallback: () => T, fn: (current: T) => T): Promise<T> {
	return withLock(`singleton:${name}`, async () => {
		const current = await readOrSetAside(name, schema, fallback);
		const next = fn(current);
		await writeFileAtomic(singletonPath(name), `${JSON.stringify(next, null, 2)}\n`);
		return next;
	});
}

export async function appendLine(fileName: string, line: string): Promise<void> {
	const file = path.join(dataDir(), fileName);
	await withLock(`append:${fileName}`, async () => {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.appendFile(file, `${line}\n`, { encoding: "utf8", mode: 0o600 });
	});
}

export async function readLines(fileName: string): Promise<string[]> {
	try {
		const raw = await fs.readFile(path.join(dataDir(), fileName), "utf8");
		return raw.split("\n").filter((l) => l.trim());
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
}

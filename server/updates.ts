import fs from "node:fs";
import path from "node:path";
import type { UpdateInfo } from "@/lib/types";

/* Update checks: ask GitHub what the newest EssayHarness release is and
 * compare it with the version that is running. The check is best-effort:
 * offline, rate-limited, or a moved repo all read as "no news", never as
 * an error the user has to care about. Results are cached for six hours,
 * so a running app asks GitHub at most a few times a day. */

const RELEASES_LATEST = "https://api.github.com/repos/edtpui/essayharness/releases/latest";
const CACHE_MS = 6 * 60 * 60 * 1000;

export interface ReleaseAsset {
	name: string;
	browser_download_url: string;
}

export interface LatestRelease {
	version: string;
	releaseUrl: string;
	assets: ReleaseAsset[];
}

/** 1 when a is newer than b, -1 when older, 0 when equal. A leading "v"
 * is ignored and missing parts count as 0, so "0.6" equals "0.6.0". */
export function compareVersions(a: string, b: string): number {
	const parts = (v: string) =>
		v
			.replace(/^v/i, "")
			.split(".")
			.map((n) => Number.parseInt(n, 10) || 0);
	const pa = parts(a);
	const pb = parts(b);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d > 0 ? 1 : -1;
	}
	return 0;
}

/** The installer for this machine out of a release's assets, or null when
 * the release has nothing for it (Linux, Docker): the release page is the
 * right destination there. */
export function pickDownloadUrl(assets: ReleaseAsset[], platform: string, arch: string): string | null {
	if (platform === "win32") {
		return assets.find((a) => /setup.*\.exe$/i.test(a.name))?.browser_download_url ?? null;
	}
	if (platform === "darwin") {
		const dmgs = assets.filter((a) => a.name.endsWith(".dmg"));
		const pick = arch === "arm64" ? dmgs.find((a) => a.name.includes("arm64")) : dmgs.find((a) => !a.name.includes("arm64"));
		return pick?.browser_download_url ?? null;
	}
	return null;
}

/** Reads the newest-release payload, or null when it is not a published
 * release (drafts and pre-releases never count as updates). */
export function parseLatestRelease(json: unknown): LatestRelease | null {
	if (!json || typeof json !== "object") return null;
	const r = json as { tag_name?: unknown; html_url?: unknown; assets?: unknown; draft?: unknown; prerelease?: unknown };
	if (typeof r.tag_name !== "string" || r.draft || r.prerelease) return null;
	const assets = Array.isArray(r.assets)
		? r.assets.filter(
				(a): a is ReleaseAsset =>
					!!a && typeof a === "object" && typeof (a as ReleaseAsset).name === "string" && typeof (a as ReleaseAsset).browser_download_url === "string",
			)
		: [];
	return { version: r.tag_name.replace(/^v/i, ""), releaseUrl: typeof r.html_url === "string" ? r.html_url : "", assets };
}

/** The running version: the desktop shell passes its own app version in
 * SE_APP_VERSION; everywhere else the package.json in the server's working
 * directory (or beside the server entry point) is the source. */
export function currentVersion(): string | null {
	const fromEnv = process.env.SE_APP_VERSION?.trim();
	if (fromEnv) return fromEnv.replace(/^v/i, "");
	const candidates = [path.join(/*turbopackIgnore: true*/ process.cwd(), "package.json")];
	if (process.argv[1]) candidates.push(path.join(path.dirname(process.argv[1]), "package.json"));
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as { name?: string; version?: string };
			if (parsed.name === "essayharness" && typeof parsed.version === "string") return parsed.version;
		} catch {
			/* keep looking */
		}
	}
	return null;
}

let cache: { at: number; release: LatestRelease | null } | null = null;

/** Test hook: forget the cached release. */
export function resetUpdateCache(): void {
	cache = null;
}

async function fetchLatest(fetcher: typeof fetch): Promise<LatestRelease | null> {
	const res = await fetcher(RELEASES_LATEST, {
		headers: { accept: "application/vnd.github+json", "user-agent": "EssayHarness update check" },
		signal: AbortSignal.timeout(8000),
	});
	if (!res.ok) return null;
	return parseLatestRelease(await res.json());
}

export async function checkForUpdates(force = false, fetcher: typeof fetch = fetch): Promise<UpdateInfo> {
	const current = currentVersion();
	if (!cache || force || Date.now() - cache.at > CACHE_MS) {
		let release: LatestRelease | null = null;
		try {
			release = await fetchLatest(fetcher);
		} catch {
			release = null;
		}
		cache = { at: Date.now(), release };
	}
	const checkedAt = new Date(cache.at).toISOString();
	const release = cache.release;
	if (!release) {
		return { current, latest: null, updateAvailable: false, releaseUrl: null, downloadUrl: null, checkedAt, error: "Could not reach GitHub to check for updates." };
	}
	return {
		current,
		latest: release.version,
		updateAvailable: current !== null && compareVersions(release.version, current) > 0,
		releaseUrl: release.releaseUrl || null,
		downloadUrl: pickDownloadUrl(release.assets, process.platform, process.arch),
		checkedAt,
		error: "",
	};
}

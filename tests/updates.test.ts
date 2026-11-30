import assert from "node:assert/strict";
import { test } from "node:test";
import { checkForUpdates, compareVersions, parseLatestRelease, pickDownloadUrl, resetUpdateCache } from "@/server/updates";

/* The update check: version comparison, per-platform installer choice, and
 * the cached GitHub lookup, with the network stubbed out. */

test("versions compare numerically, with v prefixes and short forms", () => {
	assert.equal(compareVersions("0.6.0", "0.5.2"), 1);
	assert.equal(compareVersions("0.5.2", "0.6.0"), -1);
	assert.equal(compareVersions("v0.6.0", "0.6.0"), 0);
	assert.equal(compareVersions("0.6", "0.6.0"), 0);
	assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
	assert.equal(compareVersions("1.0.0", "0.99.99"), 1);
});

const ASSETS = [
	{ name: "EssayHarness.Setup.0.6.0.exe", browser_download_url: "https://example.test/win.exe" },
	{ name: "EssayHarness-0.6.0-arm64.dmg", browser_download_url: "https://example.test/arm.dmg" },
	{ name: "EssayHarness-0.6.0.dmg", browser_download_url: "https://example.test/intel.dmg" },
];

test("each platform is offered its own installer", () => {
	assert.equal(pickDownloadUrl(ASSETS, "win32", "x64"), "https://example.test/win.exe");
	assert.equal(pickDownloadUrl(ASSETS, "darwin", "arm64"), "https://example.test/arm.dmg");
	assert.equal(pickDownloadUrl(ASSETS, "darwin", "x64"), "https://example.test/intel.dmg");
	assert.equal(pickDownloadUrl(ASSETS, "linux", "x64"), null);
	assert.equal(pickDownloadUrl([], "darwin", "arm64"), null);
});

test("drafts and pre-releases never count as the latest release", () => {
	assert.equal(parseLatestRelease({ tag_name: "v0.6.0", draft: true, assets: [] }), null);
	assert.equal(parseLatestRelease({ tag_name: "v0.6.0", prerelease: true, assets: [] }), null);
	assert.equal(parseLatestRelease({ tag_name: 42, assets: [] }), null);
	const parsed = parseLatestRelease({ tag_name: "v0.6.0", html_url: "https://example.test/release", assets: [...ASSETS, { name: 7 }] });
	assert.equal(parsed?.version, "0.6.0");
	assert.equal(parsed?.assets.length, 3, "malformed assets are dropped");
});

test("the check reports an update only when the release is newer", async () => {
	process.env.SE_APP_VERSION = "0.5.2";
	const fetcher = (async () =>
		({
			ok: true,
			json: async () => ({ tag_name: "v0.6.0", html_url: "https://example.test/release", assets: ASSETS }),
		}) as Response) as typeof fetch;
	try {
		resetUpdateCache();
		const older = await checkForUpdates(true, fetcher);
		assert.equal(older.current, "0.5.2");
		assert.equal(older.latest, "0.6.0");
		assert.equal(older.updateAvailable, true);
		assert.equal(older.releaseUrl, "https://example.test/release");

		process.env.SE_APP_VERSION = "0.6.0";
		resetUpdateCache();
		const current = await checkForUpdates(true, fetcher);
		assert.equal(current.updateAvailable, false);

		const offline = (async () => {
			throw new Error("network down");
		}) as unknown as typeof fetch;
		resetUpdateCache();
		const failed = await checkForUpdates(true, offline);
		assert.equal(failed.updateAvailable, false);
		assert.match(failed.error, /Could not reach GitHub/);
	} finally {
		delete process.env.SE_APP_VERSION;
		resetUpdateCache();
	}
});

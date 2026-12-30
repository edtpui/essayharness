// The desktop shell's decisions, kept free of Electron so they can be tested.

const INSTALLER = /\.(dmg|exe|msi)$/i;
const RELEASE_DOWNLOADS = "/edtpui/essayharness/releases/download/";

/** What to do with a link the window wants to follow:
 *  "app" stays in the window, "download" is an update installer to fetch,
 *  "browser" opens in the user's own browser, "block" goes nowhere. */
export function linkAction(url, homeUrl) {
	let target;
	try {
		target = new URL(url);
	} catch {
		return "block";
	}
	if (target.origin === new URL(homeUrl).origin) return "app";
	if (
		target.protocol === "https:" &&
		target.hostname === "github.com" &&
		target.pathname.startsWith(RELEASE_DOWNLOADS) &&
		INSTALLER.test(target.pathname)
	) {
		return "download";
	}
	// Anything else (file:, custom app protocols) could start a program.
	return ["https:", "http:", "mailto:"].includes(target.protocol) ? "browser" : "block";
}

export function portBusyMessage(port) {
	return (
		`Port ${port} on this computer is already in use, so EssayHarness cannot start.\n\n` +
		"The usual cause is another copy of EssayHarness running in Docker or from a terminal. " +
		"Stop it (or whatever else uses the port), then open EssayHarness again."
	);
}

/** Resolves once the server that answers is the one this launch started.
 *
 *  `probe` returns the instance token of whatever answers on the port, null
 *  when something answers without one, and throws when nothing answers.
 *  `exited` tells whether our own server process has gone. */
export async function waitForOwnServer({ token, port, probe, exited, timeoutMs = 30_000, intervalMs = 250 }) {
	const deadline = Date.now() + timeoutMs;
	let stranger = false;
	for (;;) {
		if (exited()) throw new Error(stranger ? portBusyMessage(port) : "The local server stopped while starting.");
		try {
			if ((await probe()) === token) return;
			stranger = true;
		} catch {
			stranger = false;
		}
		if (Date.now() > deadline) {
			throw new Error(stranger ? portBusyMessage(port) : `The local server did not start within ${timeoutMs / 1000} seconds.`);
		}
		await new Promise((r) => setTimeout(r, intervalMs));
	}
}

/** Waits for the port to be free. A copy that is just closing may hold it for
 *  a moment, so a busy port is tried a few times before giving up. */
export async function waitForFreePort(isFree, { attempts = 6, intervalMs = 500 } = {}) {
	for (let i = 0; i < attempts; i++) {
		if (await isFree()) return true;
		if (i < attempts - 1) await new Promise((r) => setTimeout(r, intervalMs));
	}
	return false;
}

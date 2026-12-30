// EssayHarness desktop shell.
//
// Starts the standalone Next.js server (server.js) on 127.0.0.1:3400 in an
// Electron utility process, waits for it to answer, then shows it in a
// window. App data stays where the server expects it (default
// ~/.essayharness, override SE_DATA_DIR); nothing is written next to
// the app itself.
//
// A utility process, not a spawned copy of the app binary: the spawn made
// macOS put a second, generic "exec" icon in the Dock, bouncing, for as
// long as the server ran. Utility processes run the same Node server as
// part of this app and never appear in the Dock.
//
// The packaged server's dependencies ship as resources/node_modules, one
// level up from the server itself: electron-builder strips a top-level
// "node_modules" folder out of a resource copy (see
// scripts/stage-standalone.mjs), and Node's lookup walks up from
// server.js and finds them there with no environment help.

import { app, BrowserWindow, dialog, shell, utilityProcess } from "electron";
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { linkAction, portBusyMessage, waitForFreePort, waitForOwnServer } from "./helpers.mjs";

const HOST = "127.0.0.1";
const PORT = 3400;
const HOME_URL = `http://${HOST}:${PORT}/`;

// Proves that the server answering on the port is the one started below.
const INSTANCE_TOKEN = randomBytes(16).toString("hex");

let serverProcess = null;
let serverReady = false;
let mainWindow = null;
let quitting = false;

function serverEntry() {
	if (app.isPackaged) {
		// electron-builder ships the staged standalone app as resources/server.
		return path.join(process.resourcesPath, "server", "server.js");
	}
	// Unpackaged (electron .): run the standalone build in the repo.
	const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
	return path.join(repoRoot, ".next", "standalone", "server.js");
}

function startServer() {
	const entry = serverEntry();
	const env = {
		...process.env,
		NODE_ENV: "production",
		HOSTNAME: HOST,
		PORT: String(PORT),
		// The server compares this against the newest GitHub release to
		// tell the user when an update is out (Settings, and a notice at
		// the top of the app).
		SE_APP_VERSION: app.getVersion(),
		SE_INSTANCE_TOKEN: INSTANCE_TOKEN,
	};
	if (app.isPackaged) {
		// The local dictation engine ships as resources/whisper. It is a
		// console binary the server spawns hidden, as its own child: no
		// Dock icon, no menu bar item, no window.
		env.SE_WHISPER_DIR = path.join(process.resourcesPath, "whisper");
	}
	serverProcess = utilityProcess.fork(entry, [], {
		cwd: path.dirname(entry),
		env,
		stdio: "inherit",
		serviceName: "EssayHarness Server",
	});
	serverProcess.on("exit", (code) => {
		serverProcess = null;
		// While starting, waitForOwnServer notices the exit and explains it.
		if (!quitting && serverReady && code !== 0) {
			dialog.showErrorBox(
				"EssayHarness",
				`The local server stopped unexpectedly (exit code ${code}).`,
			);
			app.quit();
		}
	});
}

function portIsFree() {
	return new Promise((resolve) => {
		const probe = net.createServer();
		probe.once("error", () => resolve(false));
		probe.listen(PORT, HOST, () => probe.close(() => resolve(true)));
	});
}

/** The instance token of whatever answers on the port (null if it has none). */
function askInstance() {
	return new Promise((resolve, reject) => {
		const req = http.get(`${HOME_URL}api/health`, { timeout: 5000 }, (res) => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				body += chunk;
				if (body.length > 10_000) req.destroy(new Error("Not this app's answer."));
			});
			res.on("error", reject);
			res.on("end", () => {
				try {
					resolve(JSON.parse(body).instance ?? null);
				} catch {
					resolve(null);
				}
			});
		});
		req.on("timeout", () => req.destroy(new Error("No answer.")));
		req.on("error", reject);
	});
}

/** Applies to every window, including ones the app opens itself. */
function guardLinks(contents) {
	// Links to the outside world (a release page, a source) open in the
	// user's browser, never by navigating the app window away from the
	// local server: the window has no Back button. Installers are fetched
	// without leaving the page and land in the will-download handler.
	const handOff = (url, action) => {
		if (action === "download") contents.downloadURL(url);
		if (action === "browser") void shell.openExternal(url);
	};
	contents.setWindowOpenHandler(({ url }) => {
		const action = linkAction(url, HOME_URL);
		if (action === "app") return { action: "allow" };
		handOff(url, action);
		return { action: "deny" };
	});
	contents.on("will-navigate", (event) => {
		const action = linkAction(event.url, HOME_URL);
		if (action === "app") return;
		event.preventDefault();
		handOff(event.url, action);
	});
}

function showWindow() {
	if (!mainWindow) {
		if (serverReady) createWindow();
		return;
	}
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.show();
	mainWindow.focus();
}

function createWindow() {
	mainWindow = new BrowserWindow({
		width: 1200,
		height: 800,
		title: "EssayHarness",
	});
	// An update download started from the in-app notice lands here: save
	// the installer to Downloads without a file dialog, show progress in
	// the title, and offer to open it when it arrives. Other downloads
	// (bank exports and the like) keep Electron's default behaviour.
	mainWindow.webContents.session.on("will-download", (_event, item) => {
		const filename = item.getFilename();
		if (!/\.(dmg|exe|msi)$/i.test(filename)) return;
		const savePath = path.join(app.getPath("downloads"), filename);
		item.setSavePath(savePath);
		item.on("updated", (_e, state) => {
			if (!mainWindow || state !== "progressing") return;
			const total = item.getTotalBytes();
			const pct = total > 0 ? Math.round((item.getReceivedBytes() / total) * 100) : 0;
			mainWindow.setTitle(`EssayHarness — downloading update, ${pct}%`);
		});
		item.once("done", (_e, state) => {
			if (mainWindow) mainWindow.setTitle("EssayHarness");
			if (state !== "completed" || !mainWindow) return;
			void dialog
				.showMessageBox(mainWindow, {
					type: "info",
					message: "The EssayHarness update has downloaded.",
					detail: "Open the installer to finish updating. Your experience bank, essays, and settings are kept.",
					buttons: ["Open installer", "Later"],
					defaultId: 0,
				})
				.then(({ response }) => {
					if (response === 0) void shell.openPath(savePath);
				});
		});
	});
	mainWindow.loadURL(HOME_URL);
	mainWindow.on("closed", () => {
		mainWindow = null;
	});
}

async function launch() {
	try {
		if (!(await waitForFreePort(portIsFree))) throw new Error(portBusyMessage(PORT));
		if (quitting) return;
		startServer();
		await waitForOwnServer({
			token: INSTANCE_TOKEN,
			port: PORT,
			probe: askInstance,
			exited: () => serverProcess === null,
		});
	} catch (err) {
		if (quitting) return;
		dialog.showErrorBox("EssayHarness", err instanceof Error ? err.message : String(err));
		app.quit();
		return;
	}
	serverReady = true;
	createWindow();

	app.on("activate", () => {
		// macOS: re-open the window when the dock icon is clicked.
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
}

app.on("web-contents-created", (_event, contents) => guardLinks(contents));

// One copy at a time: the port and the data folder are shared, so opening the
// app again brings up the window that is already there.
if (app.requestSingleInstanceLock()) {
	app.on("second-instance", showWindow);
	void app.whenReady().then(launch);
} else {
	app.quit();
}

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
	quitting = true;
	if (serverProcess) serverProcess.kill();
});

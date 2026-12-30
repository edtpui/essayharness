// Starts the unpacked desktop app that `npm run pack` made and checks that its
// server answers and finds the dictation engine. Used in CI.
//
//   node scripts/smoke-desktop.mjs

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const candidates = {
	win32: ["dist/win-unpacked/EssayHarness.exe"],
	darwin: [`dist/mac${process.arch === "arm64" ? "-arm64" : ""}/EssayHarness.app/Contents/MacOS/EssayHarness`],
}[process.platform];
const binary = candidates?.find((file) => existsSync(file));
if (!binary) throw new Error("No unpacked app in dist/. Run npm run pack first.");

const data = await mkdtemp(path.join(os.tmpdir(), "eh-smoke-"));
const app = spawn(path.resolve(binary), [], { env: { ...process.env, SE_DATA_DIR: data }, stdio: "inherit" });
let exited = false;
app.on("exit", () => (exited = true));

let failure = "The app did not answer within 90 seconds.";
const deadline = Date.now() + 90_000;
while (Date.now() < deadline && !exited) {
	try {
		const res = await fetch("http://127.0.0.1:3400/api/settings");
		const view = await res.json();
		if (path.resolve(view.dataDir) !== path.resolve(data)) failure = "Another copy of EssayHarness answered.";
		else if (!view.whisper.available) failure = "The dictation engine is missing from the package.";
		else if (!(await fetch("http://127.0.0.1:3400/")).ok) failure = "The home page did not load.";
		else failure = "";
		break;
	} catch {
		await new Promise((r) => setTimeout(r, 500));
	}
}
if (exited) failure = "The app closed while starting.";
app.kill();
if (failure) {
	console.error(failure);
	process.exit(1);
}
console.log("The packaged app starts and answers.");
process.exit(0);

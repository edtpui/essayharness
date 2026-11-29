// Builds the whisper.cpp `whisper-server` binary used for local, on-device
// dictation, and stages it in whisper-bin/ for electron-builder.
//
//   node scripts/build-whisper.mjs
//
// The server is a plain console process: the app spawns it as a child of
// its own server process, bound to 127.0.0.1, so it never appears in the
// macOS Dock or menu bar (or as a window on Windows, where it is spawned
// hidden). Static, CPU-only builds keep each target a single self-contained
// file: whisper-server-darwin-arm64, whisper-server-darwin-x64,
// whisper-server-win32-x64.exe, whisper-server-linux-x64.
//
// whisper.cpp is pinned; bump the tag deliberately, not casually.

import { execFileSync } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, copyFile, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const TAG = "v1.7.6";
const TARBALL = `https://codeload.github.com/ggerganov/whisper.cpp/tar.gz/refs/tags/${TAG}`;

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// The build tree lives outside the project on purpose: the Next standalone
// copy and electron-builder both sweep up stray project-root folders, and
// a previous release shipped this tree inside the app.
const work = path.join(os.tmpdir(), "essayharness-whisper-build");
const outDir = path.join(root, "whisper-bin");

const run = (cmd, args, cwd) => {
	console.log(`+ ${cmd} ${args.join(" ")}`);
	execFileSync(cmd, args, { cwd, stdio: "inherit" });
};

async function fetchSource() {
	const srcDir = path.join(work, `whisper.cpp-${TAG.slice(1)}`);
	if (existsSync(path.join(srcDir, "CMakeLists.txt"))) return srcDir;
	await rm(work, { recursive: true, force: true });
	await mkdir(work, { recursive: true });
	const tgz = path.join(work, "whisper.tar.gz");
	console.log(`Downloading ${TARBALL}`);
	const res = await fetch(TARBALL, { redirect: "follow" });
	if (!res.ok || !res.body) throw new Error(`whisper.cpp download failed (${res.status})`);
	await pipeline(Readable.fromWeb(res.body), createWriteStream(tgz));
	run("tar", ["-xzf", tgz, "-C", work]);
	if (!existsSync(path.join(srcDir, "CMakeLists.txt"))) throw new Error("whisper.cpp source did not extract as expected");
	return srcDir;
}

function targets() {
	if (process.platform === "darwin") {
		return [
			{ name: "darwin-arm64", osxArch: "arm64" },
			{ name: "darwin-x64", osxArch: "x86_64" },
		];
	}
	if (process.platform === "win32") return [{ name: "win32-x64", exe: true }];
	return [{ name: `${process.platform}-${process.arch}` }];
}

async function buildOne(srcDir, target) {
	const buildDir = path.join(work, `build-${target.name}`);
	const configure = [
		"-S", srcDir,
		"-B", buildDir,
		"-DBUILD_SHARED_LIBS=OFF",
		"-DWHISPER_SDL2=OFF",
		"-DCMAKE_BUILD_TYPE=Release",
	];
	if (target.osxArch) configure.push(`-DCMAKE_OSX_ARCHITECTURES=${target.osxArch}`, "-DGGML_METAL=OFF");
	if (target.exe) configure.push("-DCMAKE_POLICY_DEFAULT_CMP0091=NEW", "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded");
	run("cmake", configure);
	const build = ["--build", buildDir, "--target", "whisper-server", "-j"];
	if (target.exe) build.push("--config", "Release");
	run("cmake", build);
	const exeName = target.exe ? "whisper-server.exe" : "whisper-server";
	const candidates = [
		path.join(buildDir, "bin", "Release", exeName),
		path.join(buildDir, "bin", exeName),
		path.join(buildDir, exeName),
	];
	const built = candidates.find((p) => existsSync(p));
	if (!built) throw new Error(`whisper-server binary not found after building ${target.name}`);
	const dest = path.join(outDir, `whisper-server-${target.name}${target.exe ? ".exe" : ""}`);
	await copyFile(built, dest);
	if (!target.exe) await chmod(dest, 0o755);
	console.log(`Staged ${dest}`);
}

const srcDir = await fetchSource();
await mkdir(outDir, { recursive: true });
for (const target of targets()) await buildOne(srcDir, target);
console.log("Whisper binaries ready in whisper-bin/");

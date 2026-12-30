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
// The build targets a fixed processor baseline, never the build machine's own
// processor: x86-64 with AVX2 (Intel from 2013, AMD from 2015; some budget
// Intel chips up to about 2020 lack it), or plain arm64.
//
// whisper.cpp is pinned; bump the tag deliberately, not casually.

import { execFileSync } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rm } from "node:fs/promises";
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

/** The cmake configure arguments for one target. */
export function configureArgs(target, srcDir, buildDir) {
	const args = [
		"-S", srcDir,
		"-B", buildDir,
		"-DBUILD_SHARED_LIBS=OFF",
		"-DWHISPER_SDL2=OFF",
		"-DCMAKE_BUILD_TYPE=Release",
		// The default tunes for the build machine; the result can crash elsewhere.
		"-DGGML_NATIVE=OFF",
		// OpenMP needs a runtime library users may not have (VCOMP140.DLL on
		// Windows). ggml has its own thread pool without it.
		"-DGGML_OPENMP=OFF",
	];
	if (target.x64) {
		args.push(
			"-DGGML_SSE42=ON",
			"-DGGML_AVX=ON",
			"-DGGML_AVX2=ON",
			"-DGGML_BMI2=ON",
			"-DGGML_AVX_VNNI=OFF",
			"-DGGML_AVX512=OFF",
		);
		// With MSVC, AVX2 implies these two and ggml has no such options.
		if (!target.exe) args.push("-DGGML_FMA=ON", "-DGGML_F16C=ON");
	}
	if (target.osxArch) args.push(`-DCMAKE_OSX_ARCHITECTURES=${target.osxArch}`, "-DGGML_METAL=OFF");
	if (target.exe) args.push("-DCMAKE_POLICY_DEFAULT_CMP0091=NEW", "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded");
	return args;
}

/** The DLL names a Windows x64 program imports, from its PE import table. */
export function importedDlls(exe) {
	const pe = exe.readUInt32LE(0x3c);
	if (exe.toString("latin1", pe, pe + 4) !== "PE\0\0") throw new Error("Not a Windows program.");
	const sectionCount = exe.readUInt16LE(pe + 6);
	const optional = pe + 24;
	if (exe.readUInt16LE(optional) !== 0x20b) throw new Error("Not a 64-bit Windows program.");
	const sections = optional + exe.readUInt16LE(pe + 20);
	const offsetOf = (rva) => {
		for (let i = 0; i < sectionCount; i++) {
			const at = sections + i * 40;
			const start = exe.readUInt32LE(at + 12);
			if (rva >= start && rva < start + exe.readUInt32LE(at + 16)) return rva - start + exe.readUInt32LE(at + 20);
		}
		throw new Error("The import table is unreadable.");
	};
	const table = exe.readUInt32LE(optional + 120); // data directory 1: imports
	const names = [];
	if (!table) return names;
	for (let at = offsetOf(table); exe.readUInt32LE(at + 12) !== 0; at += 20) {
		const name = offsetOf(exe.readUInt32LE(at + 12));
		names.push(exe.toString("latin1", name, exe.indexOf(0, name)));
	}
	return names;
}

/** The imported DLLs that come with the Visual C++ redistributable, not Windows. */
export function missingOnCleanWindows(dlls) {
	return dlls.filter((name) => /^(vcomp|vcruntime|msvcp|concrt|libomp|libgomp)/i.test(name));
}

/** Fails the build when the engine would not start on a user's computer. */
async function checkBinary(file, target) {
	if (target.exe) {
		const missing = missingOnCleanWindows(importedDlls(await readFile(file)));
		if (missing.length) throw new Error(`${path.basename(file)} needs ${missing.join(", ")}, which a clean Windows does not have`);
	}
	if (target.arch === process.arch) run(file, ["--help"]);
}

function targets() {
	if (process.platform === "darwin") {
		return [
			{ name: "darwin-arm64", arch: "arm64", osxArch: "arm64" },
			{ name: "darwin-x64", arch: "x64", x64: true, osxArch: "x86_64" },
		];
	}
	if (process.platform === "win32") return [{ name: "win32-x64", arch: "x64", x64: true, exe: true }];
	return [{ name: `${process.platform}-${process.arch}`, arch: process.arch, x64: process.arch === "x64" }];
}

async function buildOne(srcDir, target) {
	const buildDir = path.join(work, `build-${target.name}`);
	run("cmake", configureArgs(target, srcDir, buildDir));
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
	await checkBinary(built, target);
	const dest = path.join(outDir, `whisper-server-${target.name}${target.exe ? ".exe" : ""}`);
	await copyFile(built, dest);
	if (!target.exe) await chmod(dest, 0o755);
	console.log(`Staged ${dest}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const srcDir = await fetchSource();
	await mkdir(outDir, { recursive: true });
	for (const target of targets()) await buildOne(srcDir, target);
	console.log("Whisper binaries ready in whisper-bin/");
}

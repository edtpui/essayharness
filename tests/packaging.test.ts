import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { configureArgs, importedDlls, missingOnCleanWindows } from "../scripts/build-whisper.mjs";
import { findEnvFiles, stage } from "../scripts/stage-standalone.mjs";

async function project(files: string[]): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "se-stage-"));
	for (const file of ["package.json", ".next/static/app.js", "public/icon.svg", "electron/main.mjs", "electron/helpers.mjs", ...files]) {
		await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
		await fs.writeFile(path.join(root, file), file.endsWith(".json") ? '{"name":"essayharness","version":"1.0.0"}' : "x");
	}
	return root;
}

const SERVER = ["server.js", "package.json", ".next/BUILD_ID", "node_modules/next/index.js", "node_modules/unpdf/index.js"].map((f) => `.next/standalone/${f}`);

test("only the server's own files are packaged, and never keys or data", async () => {
	const strays = [".env", ".env.production", "data/profile.json", "dist/old.exe", "whisper-bin/engine", "tests/a.test.ts", "README.md"];
	const root = await project([...SERVER, ...strays.map((f) => `.next/standalone/${f}`)]);
	try {
		// The build links externalized packages; a junction needs no admin rights to create.
		await fs.mkdir(path.join(root, ".next/standalone/.next/node_modules"), { recursive: true });
		await fs.mkdir(path.join(root, ".next/node_modules"), { recursive: true });
		const target = path.join(root, ".next/standalone/node_modules/unpdf");
		await fs.symlink(target, path.join(root, ".next/standalone/.next/node_modules/unpdf-123"), "junction");
		await fs.symlink(target, path.join(root, ".next/node_modules/unpdf-123"), "junction");

		await stage(root);
		const out = path.join(root, "dist-app");
		assert.deepEqual((await fs.readdir(path.join(out, "server"))).sort(), [".next", "package.json", "public", "server.js"]);
		assert.deepEqual((await fs.readdir(path.join(out, "server/.next"))).sort(), ["BUILD_ID", "static"]);
		assert.deepEqual((await fs.readdir(path.join(out, "electron"))).sort(), ["helpers.mjs", "main.mjs"]);
		assert.ok(existsSync(path.join(out, "deps/next/index.js")));
		assert.equal((await fs.lstat(path.join(out, "deps/unpdf-123"))).isDirectory(), true, "a real copy, not a link");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("packaging stops when an .env file got in anyway", async () => {
	const root = await project([...SERVER, ".next/standalone/.next/.env.local"]);
	try {
		await assert.rejects(stage(root), /Refusing to package \.env files/);
		assert.equal(existsSync(path.join(root, "dist-app")), false);
		assert.equal((await findEnvFiles(path.join(root, ".next"))).length, 1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("the dictation engine is built for a fixed processor baseline, without OpenMP", () => {
	const windows = configureArgs({ name: "win32-x64", x64: true, exe: true }, "src", "build");
	for (const flag of ["-DGGML_NATIVE=OFF", "-DGGML_OPENMP=OFF", "-DGGML_AVX2=ON", "-DGGML_AVX512=OFF"]) assert.ok(windows.includes(flag), flag);
	const arm = configureArgs({ name: "darwin-arm64", osxArch: "arm64" }, "src", "build");
	assert.ok(arm.includes("-DGGML_NATIVE=OFF"));
	assert.equal(arm.some((a: string) => a.includes("AVX")), false);
});

/** A minimal 64-bit Windows program image that imports the given DLLs. */
function fakeExe(dlls: string[]): Buffer {
	const exe = Buffer.alloc(2048);
	exe.writeUInt32LE(0x40, 0x3c);
	exe.write("PE\0\0", 0x40, "latin1");
	exe.writeUInt16LE(1, 0x46); // one section
	exe.writeUInt16LE(240, 0x54); // optional header size
	exe.writeUInt16LE(0x20b, 0x58);
	exe.writeUInt32LE(0x1000, 0x58 + 120); // import table address
	const section = 0x58 + 240;
	exe.writeUInt32LE(0x1000, section + 12);
	exe.writeUInt32LE(1024, section + 16);
	exe.writeUInt32LE(1024, section + 20);
	let name = 512;
	dlls.forEach((dll, i) => {
		exe.writeUInt32LE(0x1000 + name, 1024 + i * 20 + 12);
		exe.write(`${dll}\0`, 1024 + name, "latin1");
		name += dll.length + 1;
	});
	return exe;
}

test("a Windows engine that needs the Visual C++ runtime is caught", () => {
	const dlls = importedDlls(fakeExe(["KERNEL32.dll", "VCOMP140.DLL", "WS2_32.dll"]));
	assert.deepEqual(dlls, ["KERNEL32.dll", "VCOMP140.DLL", "WS2_32.dll"]);
	assert.deepEqual(missingOnCleanWindows(dlls), ["VCOMP140.DLL"]);
	assert.throws(() => importedDlls(Buffer.alloc(256)), /Not a Windows program/);
});

test("the import reader understands a real program", { skip: process.platform !== "win32" }, async () => {
	const dlls = importedDlls(await fs.readFile(process.execPath)).map((d: string) => d.toLowerCase());
	assert.ok(dlls.includes("kernel32.dll"));
});

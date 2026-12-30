// Stages the standalone Next.js build into dist-app/, the folder
// electron-builder packages:
//
//   dist-app/package.json      minimal manifest (name/version from package.json)
//   dist-app/electron/         the Electron shell
//   dist-app/server/           the server parts of the standalone output, plus
//                                .next/static and public/
//   dist-app/deps/             the standalone node_modules, staged apart so
//                                electron-builder maps it to
//                                resources/node_modules instead of stripping
//                                it (see below) (below)
//
// `npm run dist` and `npm run pack` build with SE_STANDALONE=1 and then run
// this script; calling it directly fails if the standalone build is missing.

import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Everything the server needs from the standalone output. A list of what to
// take, not what to leave out: Next copies .env and .env.production into the
// output, and its file tracing can sweep in the rest of the project folder
// (data/, old installers, tests). None of that may reach an installer.
const SERVER_PARTS = ["server.js", "package.json", ".next", "node_modules"];

/** Paths of .env files under `dir`, not looking inside node_modules. */
export async function findEnvFiles(dir) {
	const found = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (/^\.env($|\.)/i.test(entry.name)) found.push(full);
		else if (entry.isDirectory() && entry.name !== "node_modules") found.push(...(await findEnvFiles(full)));
	}
	return found;
}

/** Copies the server parts of a standalone build to `dest`. */
export async function copyServer(standalone, dest) {
	// Links to externalized packages. Windows refuses to recreate them without
	// admin rights, and they are staged as real copies in deps/ below.
	const links = path.join(standalone, ".next", "node_modules");
	await mkdir(dest, { recursive: true });
	for (const part of SERVER_PARTS) {
		const from = path.join(standalone, part);
		if (!existsSync(from)) continue;
		await cp(from, path.join(dest, part), {
			recursive: true,
			filter: (source) => path.resolve(source) !== path.resolve(links),
		});
	}
}

/** Stages the project at `root` into dist-app/. */
export async function stage(root) {
	const standalone = path.join(root, ".next", "standalone");
	const out = path.join(root, "dist-app");

	if (!existsSync(path.join(standalone, "server.js"))) {
		throw new Error("No standalone build at .next/standalone. Build with SE_STANDALONE=1 first (npm run dist does this).");
	}

	await rm(out, { recursive: true, force: true });
	await mkdir(path.join(out, "electron"), { recursive: true });

	// The standalone output is self-contained except for the static assets and
	// public/, which Next.js expects next to server.js (the same layout the
	// Dockerfile assembles).
	const server = path.join(out, "server");
	await copyServer(standalone, server);
	await cp(path.join(root, ".next", "static"), path.join(server, ".next", "static"), { recursive: true });
	if (existsSync(path.join(root, "public"))) {
		await cp(path.join(root, "public"), path.join(server, "public"), { recursive: true });
	}

	// electron-builder strips a top-level folder named "node_modules" from an
	// extraResources copy: it treats the folder as the app's dependency
	// collection and, because the staged manifest below declares no
	// dependencies, copies none of it. That is what broke the v0.2.0 desktop
	// builds (the bundled server died with "Cannot find module 'next'").
	// So the server's dependencies are staged as a sibling folder instead and
	// electron-builder.yml maps them to resources/node_modules, one level up
	// from the server, where Node's module lookup finds them by walking up
	// from server.js. No NODE_PATH or other runtime help is needed.
	const stagedModules = path.join(server, "node_modules");
	if (existsSync(stagedModules)) {
		await rename(stagedModules, path.join(out, "deps"));
	}

	// Turbopack externalizes some server packages under hashed alias names
	// (for example "unpdf-<hash>") and the built server imports them by that
	// alias. In a source checkout the alias is a symlink in .next/node_modules
	// pointing at the real package, but the standalone copy drops it, so the
	// packaged server dies with ERR_MODULE_NOT_FOUND the first time such a
	// package is used (PDF upload hit exactly this). Restage every alias as a
	// real copy of its package inside deps/, which ships as
	// resources/node_modules where Node's walk-up lookup finds it.
	const aliasDir = path.join(root, ".next", "node_modules");
	if (existsSync(aliasDir) && existsSync(path.join(out, "deps"))) {
		for (const name of await readdir(aliasDir)) {
			const dest = path.join(out, "deps", name);
			if (!existsSync(dest)) {
				await cp(path.join(aliasDir, name), dest, { recursive: true, dereference: true });
				console.log(`Staged the Turbopack external alias ${name} into deps/.`);
			}
		}
	}

	for (const file of await readdir(path.join(root, "electron"))) {
		if (file.endsWith(".mjs")) await cp(path.join(root, "electron", file), path.join(out, "electron", file));
	}

	const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
	const manifest = {
		name: pkg.name,
		version: pkg.version,
		description: pkg.description,
		main: "electron/main.mjs",
	};
	await writeFile(path.join(out, "package.json"), JSON.stringify(manifest, null, "\t") + "\n");

	const envFiles = await findEnvFiles(out);
	if (envFiles.length) {
		await rm(out, { recursive: true, force: true });
		throw new Error(`Refusing to package .env files, which can hold API keys:\n${envFiles.join("\n")}`);
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		await stage(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
		console.log("Staged the desktop app in dist-app/ (electron/ shell, server/ standalone app).");
	} catch (err) {
		console.error(err instanceof Error ? err.message : err);
		process.exit(1);
	}
}

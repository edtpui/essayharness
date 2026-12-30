// Stands in for whisper-server. FAKE_WHISPER_DIR holds `mode` (ok, die,
// hang-start or hang-inference); each start and request is recorded there.
import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

const dir = process.env.FAKE_WHISPER_DIR;
const mode = readFileSync(path.join(dir, "mode"), "utf8");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
appendFileSync(path.join(dir, "starts"), `${process.pid}\n`);
if (mode === "die") {
	console.error("failed to load model");
	process.exit(3);
}
if (mode === "hang-start") setInterval(() => {}, 1000);
else {
	http
		.createServer((req, res) => {
			if (req.method !== "POST") return res.end("ok");
			let body = "";
			req.setEncoding("latin1");
			req.on("data", (c) => (body += c));
			req.on("end", () => {
				appendFileSync(path.join(dir, "languages"), `${/name="language"\r\n\r\n([^\r]*)/.exec(body)?.[1] ?? "(none)"}\n`);
				if (mode === "hang-inference") return;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ text: " Hello there.\n" }));
			});
		})
		.listen(port, "127.0.0.1");
}

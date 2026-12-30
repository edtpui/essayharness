import assert from "node:assert/strict";
import { after, test } from "node:test";
import { POST } from "@/app/api/import/route";
import { docxText } from "@/server/documents";
import { useTempDataDir } from "./helpers/temp-data";

const data = await useTempDataDir();
after(() => data.cleanup());

/** A .docx holding one uncompressed document.xml. */
function docx(body: string): Buffer {
	const name = Buffer.from("word/document.xml");
	const xml = Buffer.from(`<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`);
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(name.length, 26);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt32LE(xml.length, 20);
	central.writeUInt16LE(name.length, 28);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(30 + name.length + xml.length, 16);
	return Buffer.concat([local, name, xml, central, name, end]);
}
const p = (inner: string) => `<w:p>${inner}</w:p>`;
const r = (text: string) => `<w:r><w:t>${text}</w:t></w:r>`;
const read = (body: string) => docxText(docx(body)).trim();

test("tracked deletions and moved-from text are left out, insertions kept", () => {
	const deleted = '<w:del w:id="1"><w:r><w:delText>I hated school.</w:delText></w:r></w:del>';
	assert.equal(read(p(`${deleted}<w:ins w:id="2">${r("I loved school.")}</w:ins>`)), "I loved school.");
	assert.equal(read(p(`<w:moveFrom w:id="3">${r("Moved.")}</w:moveFrom>${r("Stays.")}`) + p(`<w:moveTo>${r("Moved.")}</w:moveTo>`)), "Stays.\nMoved.");
	assert.equal(read(p(`<w:pPr><w:rPr><w:del w:id="4"/></w:rPr></w:pPr>${r("Kept.")}`)), "Kept.", "a deleted paragraph mark hides nothing");
});

test("field codes, drawing numbers and tab stops are not text", () => {
	const link = '<w:r><w:instrText>HYPERLINK "http://x.test"</w:instrText></w:r>';
	assert.equal(read(p(`<w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr>${link}${r("My site")}<wp:posOffset>914400</wp:posOffset>`)), "My site");
});

test("a text box is read once", () => {
	const box = `<w:txbxContent>${p(r("Skills"))}</w:txbxContent>`;
	const body = p(`${r("Name")}<w:r><mc:AlternateContent><mc:Choice>${box}</mc:Choice><mc:Fallback>${box}</mc:Fallback></mc:AlternateContent></w:r>`);
	assert.equal(read(body), "Name\nSkills");
});

test("non-breaking hyphens and carriage returns survive", () => {
	assert.equal(read(p(`<w:r><w:t>well</w:t><w:noBreakHyphen/><w:t>being</w:t><w:cr/><w:t>next</w:t></w:r>`)), "well-being\nnext");
});

test("an upload over the request limit is refused by size", async () => {
	const res = await POST(new Request("http://localhost/api/import", { method: "POST", headers: { "content-length": String(27.3 * 1024 * 1024) }, body: "cut off" }), {});
	assert.equal(res.status, 413);
	assert.match(((await res.json()) as { error: string }).error, /28 MB.*limit is 25 MB.*fewer files/);
});

test("several files in one request still work", async () => {
	const form = new FormData();
	form.append("file", new File(["One."], "one.txt"));
	form.append("file", new File(["Two."], "two.txt"));
	form.append("file", new File(["?"], "three.xyz"));
	const log = console.error;
	console.error = () => undefined;
	try {
		const res = await POST(new Request("http://localhost/api/import", { method: "POST", body: form }), {});
		assert.equal(res.status, 201);
		const body = (await res.json()) as { imported: { id: string; queued: boolean }[]; failed: { name: string }[] };
		assert.equal(body.imported.length, 2);
		assert.deepEqual(body.failed.map((f) => f.name), ["three.xyz"]);
		const { stopJobs } = await import("@/server/jobs");
		for (const e of body.imported) await stopJobs(e.id);
	} finally {
		console.error = log;
	}
});

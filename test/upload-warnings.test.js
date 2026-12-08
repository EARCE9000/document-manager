/*!
 * upload-warnings.test.js : アップロードの応答に付ける warnings(lib/upload-warnings.js)のテスト
 * Copyright(c) 2026 EARCE.NET
 * MIT Licensed
 *
 * 実行: リポジトリ直下で `npm test`
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {documentWarnings, mockupWarnings} = require("../app/lib/upload-warnings.js");

const codes = (warnings) => warnings.map((w) => w.code);

test("文書: <script>・イベント属性・javascript: のリンクがあれば、スクリプトが動かないことを知らせる", () => {
	for (const html of [
		"<html><body><div id=app></div><script>render()</script></body></html>",
		"<button onclick=\"toggle()\">開く</button>",
		"<a href=\"javascript:void(0)\">x</a>",
		"<SCRIPT SRC=\"x.js\"></SCRIPT>"
	]) {
		assert.deepEqual(codes(documentWarnings(".html", Buffer.from(html))), ["script_ignored"], html);
	}
	assert.deepEqual(codes(documentWarnings(".mhtml", Buffer.from("<script>x</script>"))), ["script_ignored"]);
});

test("文書: スクリプトが無ければ何も付けない。HTML 以外の形式も見ない", () => {
	assert.deepEqual(documentWarnings(".html", Buffer.from("<h1>見出し</h1><p>本文。onclick という言葉だけ。</p>")), []);
	// 説明のために書いた例(エスケープ済み)は当たらない
	assert.deepEqual(documentWarnings(".html", Buffer.from("<pre>&lt;script&gt;alert(1)&lt;/script&gt;</pre>")), []);
	assert.deepEqual(documentWarnings(".txt", Buffer.from("<script>x</script>")), []);
	assert.deepEqual(documentWarnings(".json", Buffer.from("{\"a\": \"<script>\"}")), []);
});

test("文書: Markdown のコードの中の <script> は例なので当たらない。地の文に書いた HTML は当たる", () => {
	const example = "# 使い方\n\n```html\n<script src=\"app.js\"></script>\n```\n\n`<script>` は使わない。\n";
	assert.deepEqual(documentWarnings(".md", Buffer.from(example)), []);
	assert.deepEqual(codes(documentWarnings(".md", Buffer.from("# 図\n\n<div id=chart></div>\n<script>draw()</script>\n"))), ["script_ignored"]);
});

test("文書: モックアップが使えるときだけ、モックアップへ案内する", () => {
	const html = Buffer.from("<script>x</script>");
	assert.match(documentWarnings(".html", html, {mockupsEnabled: true})[0].message, /モックアップ/);
	assert.doesNotMatch(documentWarnings(".html", html, {mockupsEnabled: false})[0].message, /モックアップ/);
});

const makeSite = (files) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-upload-warnings-"));
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true});
		fs.writeFileSync(path.join(dir, name), text);
	}
	return {dir, files: Object.keys(files).map((name) => ({path: name}))};
};

test("モックアップ: 囲いの中で使えない物を、見つけたファイルを添えて知らせる", () => {
	const site = makeSite({
		"index.html": "<a href=\"./docs.html\" target=\"_blank\">説明</a><script src=\"/assets/app.js\"></script>",
		"assets/app.js": "const saved = localStorage.getItem('x'); new Worker('./w.js'); navigator.clipboard.writeText('a');",
		"assets/other.js": "window.open('./x.html')"
	});
	const warnings = mockupWarnings(site.dir, site.files);
	assert.deepEqual(codes(warnings), ["storage_unavailable", "worker_unavailable", "clipboard_unavailable", "new_tab_unavailable", "absolute_path"]);
	assert.deepEqual(warnings.find((w) => w.code === "storage_unavailable").files, ["assets/app.js"]);
	assert.deepEqual(warnings.find((w) => w.code === "new_tab_unavailable").files, ["index.html", "assets/other.js"]);
	assert.deepEqual(warnings.find((w) => w.code === "absolute_path").files, ["index.html"]);
});

test("モックアップ: 使える物(相対パス・//の CDN・fetch・フォーム・alert)だけなら何も付けない", () => {
	const site = makeSite({
		"index.html": "<script src=\"//cdn.example.com/lib.js\"></script><script type=\"module\" src=\"./app.js\"></script>"
			+ "<form action=\"./next.html\"><button>次へ</button></form>",
		"app.js": "fetch('./data.json').then(r => r.json()); alert('保存しました'); history.pushState({}, '', '#/a');",
		"style.css": "body { background: url(/x.png); }"
	});
	assert.deepEqual(mockupWarnings(site.dir, site.files), []);
});

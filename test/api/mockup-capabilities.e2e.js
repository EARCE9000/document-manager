/*!
 * mockup-capabilities.e2e.js : モックアップの中で使えるもの・使えないもの(実ブラウザ)
 * Copyright(c) 2026 EARCE.NET
 * MIT Licensed
 *
 * モックアップはオリジンを落として(CSP sandbox)配信するため、普通のページとは使える物が違う。
 * Skill(tools/claude-skill/document-manager/SKILL.md)と AI 向けの利用ガイド(api/usage.md)で、
 * モックアップを作る側にこの一覧を伝えている。伝えた内容が実際の振る舞いとずれないよう、ここで実物を開いて確かめる。
 *
 * 使える: 普通の <script src>・type="module"・crossorigin 付き・fetch/XHR で自分のファイル・
 *         フォーム送信(submit イベント)・alert/confirm/prompt・ダウンロード・pushState・#ハッシュ
 * 使えない: localStorage・sessionStorage・IndexedDB・cookie(SecurityError)・Web Worker・
 *          クリップボード・新しいタブ(target="_blank"・window.open)
 *
 * 2026-12-08 までは sandbox allow-scripts だけで、type="module"(Vite のビルド結果)・fetch・
 * フォーム・alert・ダウンロードも動かなかった(CORS とサンドボックスで遮断)。
 *
 * 実行には Chromium が必要: `npx playwright install chromium`
 */

const {test, expect} = require("@playwright/test");
const zlib = require("zlib");
const {loadKeys, BASE_URL} = require("./config.js");

const keys = loadKeys();

const buildZip = (entries) => {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const {name, data} of entries) {
		const nameBuf = Buffer.from(name, "utf-8");
		const payload = zlib.deflateRawSync(data, {level: 9});
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(payload.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		locals.push(local, nameBuf, payload);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(8, 10);
		central.writeUInt32LE(payload.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, nameBuf);
		offset += local.length + nameBuf.length + payload.length;
	}
	const localPart = Buffer.concat(locals);
	const centralPart = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(centralPart.length, 12);
	end.writeUInt32LE(localPart.length, 16);
	return Buffer.concat([localPart, centralPart, end]);
};

const t = (value) => Buffer.from(value, "utf-8");

// 試す内容。結果は window.R に入れる(例外になったものは "ERR <名前>")
const PROBE_JS = `
window.R = window.R || {};
const tryIt = (key, fn) => { try { R[key] = fn(); } catch (e) { R[key] = "ERR " + e.name; } };
tryIt("localStorage", () => { localStorage.setItem("a", "1"); return localStorage.getItem("a"); });
tryIt("sessionStorage", () => { sessionStorage.setItem("a", "1"); return sessionStorage.getItem("a"); });
tryIt("indexedDB", () => { indexedDB.open("x"); return "ok"; });
tryIt("cookie", () => { document.cookie = "a=1"; return "ok"; });
tryIt("worker", () => { new Worker("./worker.js"); return "ok"; });
tryIt("alert", () => { alert("x"); return "ok"; });
tryIt("hash", () => { location.hash = "#/a"; return location.hash; });
fetch("./data.json").then((r) => r.json()).then((j) => { R.fetch = "ok " + j.v; }).catch((e) => { R.fetch = "ERR " + e.name; });
const xhr = new XMLHttpRequest();
xhr.open("GET", "./data.json");
xhr.onload = () => { R.xhr = "status " + xhr.status; };
xhr.onerror = () => { R.xhr = "ERR"; };
xhr.send();
navigator.clipboard.writeText("x").then(() => { R.clipboard = "ok"; }).catch((e) => { R.clipboard = "ERR " + e.name; });
document.getElementById("f").addEventListener("submit", (e) => { e.preventDefault(); R.submit = "fired"; });
R.classic = "ok";
`;

const SITE = [
	{name: "index.html", data: t(`<html><head>
<script src="./crossorigin.js" crossorigin></script>
<script type="module" src="./mod.js"></script>
</head><body>
<form id="f"><input name="q"><button id="submitListener">送信</button></form>
<form id="g" action="./next.html"><button id="submitAction">次へ</button></form>
<a id="download" href="./sample.csv" download>サンプル</a>
<a id="blank" href="./next.html" target="_blank">別のタブ</a>
<script src="./probe.js"></script></body></html>`)},
	{name: "probe.js", data: t(PROBE_JS)},
	{name: "crossorigin.js", data: t("window.R = window.R || {}; R.crossorigin = 'ok';")},
	{name: "mod.js", data: t("import {v} from './dep.js'; window.R = window.R || {}; R.module = 'ok ' + v;")},
	{name: "dep.js", data: t("export const v = 1;")},
	{name: "data.json", data: t('{"v": 7}')},
	{name: "worker.js", data: t("postMessage('ok');")},
	{name: "sample.csv", data: t("a,b\n1,2\n")},
	{name: "next.html", data: t("<html><body><h1 id='next'>次の画面</h1></body></html>")}
];

test.describe.serial("モックアップの中で使えるもの・使えないもの(実ブラウザ)", () => {
	let mockupId;

	test.beforeAll(async ({request}) => {
		const res = await request.post("api/mockups", {
			headers: {Authorization: `Bearer ${keys.readwrite}`},
			multipart: {
				mockupfile: {name: "capabilities.zip", mimeType: "application/zip", buffer: buildZip(SITE)},
				name: `E2E使える物 ${Date.now()}`
			}
		});
		expect(res.status()).toBe(200);
		mockupId = (await res.json()).id;
	});

	test.beforeEach(async ({context}) => {
		await context.addCookies([{name: keys.sessionCookieName, value: keys.sessionCookie, url: BASE_URL}]);
	});

	const open = async (page) => {
		await page.goto(`./api/mockups/${mockupId}/view`);
		await expect.poll(() => page.evaluate(() => window.R?.fetch && window.R?.xhr && window.R?.clipboard && window.R?.module)).toBeTruthy();
		return page.evaluate(() => window.R);
	};

	test("使える: 自分のファイルを type=\"module\"・crossorigin・fetch・XHR で読める。alert・#ハッシュも動く", async ({page}) => {
		const dialogs = [];
		page.on("dialog", (dialog) => { dialogs.push(dialog.type()); dialog.dismiss(); });
		const R = await open(page);
		expect(R.classic).toBe("ok");
		expect(R.module, "type=\"module\"(Vite 等のビルド結果)").toBe("ok 1");
		expect(R.crossorigin, "crossorigin 付きの script").toBe("ok");
		expect(R.fetch, "fetch で自分の JSON").toBe("ok 7");
		expect(R.xhr).toBe("status 200");
		expect(R.alert).toBe("ok");
		expect(dialogs, "alert のダイアログが出る").toContain("alert");
		expect(R.hash).toBe("#/a");
	});

	test("使える: フォーム送信(submit イベントが来る・action で次の画面へ)とダウンロード", async ({page}) => {
		await open(page);
		await page.click("#submitListener");
		await expect.poll(() => page.evaluate(() => window.R.submit)).toBe("fired");

		const downloadPromise = page.waitForEvent("download");
		await page.click("#download");
		expect((await downloadPromise).suggestedFilename()).toBe("sample.csv");

		await page.click("#submitAction");
		await expect(page.locator("#next")).toHaveText("次の画面");
	});

	test("使えない: 保存(localStorage 等)・Worker・クリップボード・新しいタブ", async ({page, context}) => {
		const R = await open(page);
		expect(R.localStorage).toBe("ERR SecurityError");
		expect(R.sessionStorage).toBe("ERR SecurityError");
		expect(R.indexedDB).toBe("ERR SecurityError");
		expect(R.cookie).toBe("ERR SecurityError");
		expect(R.worker).toBe("ERR SecurityError");
		expect(R.clipboard).toMatch(/^ERR /);

		let popup = false;
		context.on("page", () => { popup = true; });
		await page.click("#blank");
		await page.waitForTimeout(800);
		expect(popup, "target=\"_blank\" は開かない").toBe(false);
	});
});

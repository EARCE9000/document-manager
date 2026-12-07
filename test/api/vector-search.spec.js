/*!
 * vector-search.spec.js : 意味検索(ベクトル検索)APIのテスト
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * AI(Claude Desktop等)がAPIキーで意味検索を利用する経路を検証する。
 *  - 未認証は401
 *  - Weaviate未設定なら503(機能無効)
 *  - Weaviate有効なら、アップロード文書を索引完了後に意味検索で発見できる
 *    (本文に無い語でヒットすることでセマンティック検索であることを確認する)
 *
 * WEAVIATE_URL がテストサーバに渡っているかで挙動を出し分ける。未設定時はE2Eをスキップする。
 */

const {test, expect} = require("@playwright/test");
const {loadKeys} = require("./config.js");

const keys = loadKeys();
const rw = {Authorization: `Bearer ${keys.readwrite}`};
const ro = {Authorization: `Bearer ${keys.readonly}`};
const weaviateEnabled = !!process.env.WEAVIATE_URL;

test.describe("意味検索(ベクトル検索)API", () => {
	test("未認証は401", async ({request}) => {
		const res = await request.get("api/documents/search/vector?q=test");
		expect(res.status()).toBe(401);
	});

	test("Weaviate未設定時は503(機能無効)", async ({request}) => {
		test.skip(weaviateEnabled, "Weaviate有効のためこのケースは対象外");
		const res = await request.get("api/documents/search/vector?q=test", {headers: ro});
		expect(res.status()).toBe(503);
	});

	test("Weaviate有効時: アップロード文書を意味検索で発見できる", async ({request}) => {
		test.skip(!weaviateEnabled, "WEAVIATE_URL未設定のためスキップ");
		test.setTimeout(120000); // 埋め込み計算・索引付けに時間がかかるため延長

		// 本文には「動物」という語を含めない(後で「動物」で意味検索してヒットさせる)
		const up = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "ペット.txt", mimeType: "text/plain", buffer: Buffer.from("犬と猫はペットとして人気があります。多くの家庭で飼われています。")}}
		});
		expect(up.status()).toBe(200);
		const docId = (await up.json()).id;

		// 索引付け(バックグラウンド・非同期)が完了(status=ok)するまで待つ
		await expect.poll(async () => {
			const s = await request.get("api/documents/vector-index/status", {headers: rw});
			if (s.status() !== 200) return `http_${s.status()}`;
			const row = (await s.json()).documents.find((d) => d.id === docId);
			return row ? row.status : "not_listed";
		}, {timeout: 90000, intervals: [1000, 2000, 3000, 5000]}).toBe("ok");

		// 本文に無い語「動物」で意味検索 → ベクトル的に近い当該文書がヒットする
		const res = await request.get(`api/documents/search/vector?q=${encodeURIComponent("動物")}`, {headers: ro});
		expect(res.status()).toBe(200);
		const hits = await res.json();
		expect(Array.isArray(hits)).toBe(true);
		expect(hits.some((h) => h.id === docId)).toBe(true);
	});
});

// 「全件を再索引」「失敗・未処理を再実行」は、対象を先に「未処理」にしてからサーバーが順に処理する。
// 画面に残りの対象が並び、ブラウザを閉じても・途中で再起動しても続く(起動時に未処理の文書から続きを処理する)
test.describe("ベクトル索引: まとめての再索引", () => {
	for (const path of ["api/vector-index/reindex-all", "api/vector-index/retry-failed"]) {
		test(`${path}: 未認証は401・読み取り専用は403`, async ({request}) => {
			expect((await request.post(path)).status()).toBe(401);
			expect((await request.post(path, {headers: ro})).status()).toBe(403);
		});

		test(`${path}: Weaviate未設定時は503`, async ({request}) => {
			test.skip(weaviateEnabled, "Weaviate有効のためこのケースは対象外");
			expect((await request.post(path, {headers: rw})).status()).toBe(503);
		});
	}

	test("全件を再索引: 全文書がいったん未処理(または処理中)になり、順に成功へ戻る", async ({request}) => {
		test.skip(!weaviateEnabled, "WEAVIATE_URL未設定のためスキップ");
		test.setTimeout(240000);
		const statuses = async () => {
			const res = await request.get("api/documents/vector-index/status", {headers: rw});
			expect(res.status()).toBe(200);
			return (await res.json()).documents;
		};
		const ids = [];
		for (const [name, text] of [["再索引-1.txt", "富士山は日本で一番高い山です。"], ["再索引-2.txt", "琵琶湖は日本で一番大きな湖です。"]]) {
			const up = await request.post("api/documents", {
				headers: rw,
				multipart: {uploadfile: {name, mimeType: "text/plain", buffer: Buffer.from(text)}}
			});
			expect(up.status()).toBe(200);
			ids.push((await up.json()).id);
		}
		// まず全件が片付くのを待つ(前のテストの文書も含めて)
		await expect.poll(async () => (await statuses()).filter((d) => d.status !== "ok" && d.status !== "error").length,
			{timeout: 120000, intervals: [1000, 2000, 3000]}).toBe(0);

		const total = (await statuses()).length;
		const res = await request.post("api/vector-index/reindex-all", {headers: rw});
		expect(res.status()).toBe(200);
		// 全件がいったん未処理になる(画面に残りの対象が全部並ぶ)。応答の件数は、未処理にした直後に数えている
		expect((await res.json()).pending).toBe(total);

		// 最終成功の日時は残す(作り直しの途中でも、前に成功した時刻が分かる)
		const mine = (await statuses()).filter((d) => ids.includes(d.id));
		expect(mine).toHaveLength(2);
		expect(mine.every((d) => d.indexedAt != null)).toBe(true);

		// サーバーが順に処理し、全部成功へ戻る
		await expect.poll(async () => (await statuses()).filter((d) => ids.includes(d.id) && d.status === "ok").length,
			{timeout: 180000, intervals: [1000, 2000, 3000, 5000]}).toBe(2);
	});

	test("失敗・未処理を再実行: 未処理の文書を拾って処理する", async ({request}) => {
		test.skip(!weaviateEnabled, "WEAVIATE_URL未設定のためスキップ");
		test.setTimeout(120000);
		const res = await request.post("api/vector-index/retry-failed", {headers: rw});
		expect(res.status()).toBe(200);
		expect(typeof (await res.json()).pending).toBe("number");
		await expect.poll(async () => {
			const s = await request.get("api/documents/vector-index/status", {headers: rw});
			return (await s.json()).documents.filter((d) => d.status == null || d.status === "processing").length;
		}, {timeout: 110000, intervals: [1000, 2000, 3000]}).toBe(0);
	});
});

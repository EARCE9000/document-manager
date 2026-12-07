/*!
 * vector-index-page.e2e.js : 「ベクトル索引」画面のまとめての再索引(実ブラウザ)
 * Copyright(c) 2026 EARCE.NET
 * MIT Licensed
 *
 * 「全件を再索引」は、全文書を「未処理」にしてからサーバーが上から順に処理する。
 * 以前はブラウザが 1 件ずつ呼んでいたため、順番待ちの文書が「成功」のまま隠れて残りが見えず、
 * 画面を閉じると止まった。いまは押した直後に対象が一覧に並び、残りの件数も出る。
 *
 * Weaviate が要る(WEAVIATE_URL を付けて動かす。無ければ飛ばす)。
 * 実行には Chromium が必要: `npx playwright install chromium`
 */

const {test, expect} = require("@playwright/test");
const {loadKeys, BASE_URL} = require("./config.js");

const keys = loadKeys();
const rw = {Authorization: `Bearer ${keys.readwrite}`};
const weaviateEnabled = !!process.env.WEAVIATE_URL;

test.describe("ベクトル索引の画面: まとめての再索引(実ブラウザ)", () => {
	test("全件を再索引: 押した直後に全文書が未処理・処理中で並び、残りの件数が出て、やがて全部成功に戻る", async ({context, page, request}) => {
		test.skip(!weaviateEnabled, "WEAVIATE_URL未設定のためスキップ");
		test.setTimeout(240000);
		// 文書を 3 つ用意して、索引付けが片付くのを待つ
		for (const name of ["画面-再索引-1.txt", "画面-再索引-2.txt", "画面-再索引-3.txt"]) {
			const up = await request.post("api/documents", {
				headers: rw,
				multipart: {uploadfile: {name, mimeType: "text/plain", buffer: Buffer.from(`${name} 山と川と海の話。`.repeat(30))}}
			});
			expect(up.status()).toBe(200);
		}
		const unsettled = async () => {
			const res = await request.get("api/documents/vector-index/status", {headers: rw});
			return (await res.json()).documents.filter((d) => d.status == null || d.status === "processing").length;
		};
		await expect.poll(unsettled, {timeout: 120000, intervals: [1000, 2000, 3000]}).toBe(0);

		await context.addCookies([{name: keys.sessionCookieName, value: keys.sessionCookie, url: BASE_URL}]);
		await page.goto("./");
		await page.locator("#menuVectorIndexLink").click();
		const rows = page.locator("#vectorIndexList tr");
		// 全部成功しているので、既定(成功を隠す)では一覧は空
		await expect(page.locator("#vectorIndexEmptyMessage")).toBeVisible();

		await page.locator("#vectorIndexReindexAllButton").click();
		await page.locator("#confirmYesButton").click();

		// 押した直後に、対象が一覧に並ぶ(成功のまま隠れない)。残りの件数も出る
		await expect.poll(async () => rows.count()).toBeGreaterThanOrEqual(3);
		await expect(page.locator("#vectorIndexRunStatus")).toContainText("残り");
		await expect(page.locator("#vectorIndexList")).toContainText("画面-再索引-3.txt");

		// サーバーが順に処理し、全部成功へ戻ると一覧は空になり、残りの表示も消える(SSE で読み直す)
		await expect(page.locator("#vectorIndexEmptyMessage")).toBeVisible({timeout: 180000});
		await expect(page.locator("#vectorIndexRunStatus")).toHaveText("");
	});
});

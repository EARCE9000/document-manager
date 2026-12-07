/*!
 * alias-viewer.e2e.js : 共有リンクで開いた文書に、新しい版が出たことを知らせる
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * 共有リンク(Alias)は「いまの版」を指すが、**開いたままのページは古い版のまま**になる。
 * 会議の最中に差し替えられても、開いている人は気づけない。そこでテキスト系と図は
 * 包むページ(alias-viewer.html)を挟み、SSEで変更を受けて上に帯を出す。
 *
 * ここで守りたいのは次の3つ。
 *   - 既定では勝手に切り替えないこと。読んでいる途中で中身が変わるほうが困る
 *   - 押せば確かに新しい版に変わること(帯だけ出て変わらない、が最悪)
 *   - 包んでも、文書に仕込まれたスクリプトは動かないままであること
 *
 * 右上のボタン(押すたびに OFF / ON)で「自動で最新に切り替える」を ON にしたときは、帯を出さずに切り替え、
 * 読んでいた位置を保つ(別の画面に出して書き換えを追いかける使い方のため)。
 *
 * 実行には Chromium が必要: `npx playwright install chromium`
 */

const {test, expect} = require("@playwright/test");
const {loadKeys, BASE_URL} = require("./config.js");

const keys = loadKeys();
const rw = {Authorization: `Bearer ${keys.readwrite}`};

const STAMP = Date.now();
const FLOW = "graph TD;\n  A[受注] --> B[出荷];";

const upload = async (request, name, body, previousId, mimeType) => {
	const multipart = {
		uploadfile: {name, mimeType: mimeType || "text/plain", buffer: Buffer.from(body, "utf-8")}
	};
	if (previousId) multipart.previousId = previousId;
	const res = await request.post("api/documents", {headers: rw, multipart});
	expect(res.status()).toBe(200);
	return res.json();
};

// 包むページに着いていること。
// アドレスバーには**共有リンクのURL**が出る(開いた先を見て貼る人がいるため)。
// 位置まで確かめる(相対パスの階層がずれていても文字列の一部は一致してしまい、
// 404のページを見ながら通ってしまう)
const SHARE_URL = (alias) => new URL(`api/documents/alias/${alias}/viewer`, BASE_URL).href;

const expectWrapped = async (page, alias) => {
	await expect(page).toHaveURL(SHARE_URL(alias));
	// 中身は包むページのもの(転送先そのものを見ているわけではないことの確認)
	await expect(page.locator("#content")).toBeAttached();
};

const openShared = async (page, alias) => {
	await page.goto(`api/documents/alias/${alias}/viewer`);
	await expectWrapped(page, alias);
};

test.describe.serial("共有リンクで開いた文書(実ブラウザ)", () => {
	test.beforeEach(async ({context}) => {
		await context.addCookies([{name: keys.sessionCookieName, value: keys.sessionCookie, url: BASE_URL}]);
	});

	test("ふだんは帯を出さず、文書だけが見える", async ({request, page}) => {
		const v1 = await upload(request, `共有枠${STAMP}.txt`, "v1の本文です");
		await openShared(page, v1.alias);

		await expect(page.frameLocator("#content").locator("body")).toContainText("v1の本文です");
		await expect(page.locator("#updateBar"), "新しい版が無いのに帯が出ている").toBeHidden();
		await expect(page.locator("#status")).toBeHidden();
	});

	// この機能の目的そのもの
	test("新しい版が上がると帯が出て、押すと中身が入れ替わる", async ({request, page}) => {
		const v1 = await upload(request, `差し替え${STAMP}.txt`, "古い本文");
		await openShared(page, v1.alias);
		await expect(page.frameLocator("#content").locator("body")).toContainText("古い本文");

		await upload(request, `差し替え${STAMP}.txt`, "新しい本文", v1.id);

		await expect(page.locator("#updateBar"), "新しい版が出たのに知らせていない").toBeVisible({timeout: 15000});
		await expect(page.locator("#updateMessage")).toContainText("新しい版があります");
		// 読んでいる途中で勝手に変わらないこと(帯は出すが、中身はそのまま)
		await expect(page.frameLocator("#content").locator("body"), "押す前に切り替わっている").toContainText("古い本文");

		await page.click("#reloadButton");
		await expect(page.frameLocator("#content").locator("body"), "押しても新しい版にならない").toContainText("新しい本文");
		await expect(page.locator("#updateBar"), "切り替えたのに帯が残っている").toBeHidden();
	});

	// 帯が消せないと、読んでいる間ずっと場所を取る
	test("「あとで」を選べる", async ({request, page}) => {
		const v1 = await upload(request, `あとで${STAMP}.txt`, "本文v1");
		await openShared(page, v1.alias);
		await upload(request, `あとで${STAMP}.txt`, "本文v2", v1.id);
		await expect(page.locator("#updateBar")).toBeVisible({timeout: 15000});

		await page.click("#dismissButton");
		await expect(page.locator("#updateBar")).toBeHidden();
		// 閉じただけなので、見ているのは元の版のまま
		await expect(page.frameLocator("#content").locator("body")).toContainText("本文v1");
	});

	test("Markdownは体裁つきのまま、新しい版も知らせる", async ({request, page}) => {
		const v1 = await upload(request, `手順書${STAMP}.md`, "# 手順\n\n- 最初の版");
		await openShared(page, v1.alias);
		// 生のMarkdownではなく、変換後のHTMLが出ていること
		await expect(page.frameLocator("#content").locator("h1")).toContainText("手順");

		await upload(request, `手順書${STAMP}.md`, "# 手順\n\n- 次の版", v1.id);
		await expect(page.locator("#updateBar")).toBeVisible({timeout: 15000});
		await page.click("#reloadButton");
		await expect(page.frameLocator("#content").locator("body")).toContainText("次の版");
	});

	// 図は画像化していないため、専用のビューアで描く。包んでもそれを残すこと
	test("Mermaidは図として描かれ、新しい版も知らせる", async ({request, page}) => {
		const v1 = await upload(request, `流れ${STAMP}.mmd`, FLOW);
		await openShared(page, v1.alias);

		const frame = page.frameLocator("#content");
		await expect(frame.locator("#viewer svg")).toBeAttached({timeout: 15000});
		await expect(frame.locator("#viewer svg")).toContainText("受注");

		await upload(request, `流れ${STAMP}.mmd`, "graph TD;\n  A[受注] --> C[検品];", v1.id);
		await expect(page.locator("#updateBar"), "図でも知らせること").toBeVisible({timeout: 15000});
		await page.click("#reloadButton");
		await expect(page.frameLocator("#content").locator("#viewer svg")).toContainText("検品", {timeout: 15000});
	});

	test("draw.ioも専用のビューアで描かれる", async ({request, page}) => {
		const xml = `<mxfile><diagram id="p1" name="図"><mxGraphModel><root>`
			+ `<mxCell id="0"/><mxCell id="1" parent="0"/>`
			+ `<mxCell id="2" value="受注登録" style="rounded=1;" vertex="1" parent="1">`
			+ `<mxGeometry x="20" y="20" width="160" height="50" as="geometry"/></mxCell>`
			+ `</root></mxGraphModel></diagram></mxfile>`;
		const v1 = await upload(request, `構成${STAMP}.drawio`, xml, null, "application/xml");
		await openShared(page, v1.alias);

		expect(await page.locator("#content").getAttribute("src")).toContain("drawio-viewer.html");
		await expect(page.frameLocator("#content").locator("#viewer svg")).toBeAttached({timeout: 20000});
	});

	// 枠に入れる前は文書そのものが開いていたので、中のリンクは普通に辿れていた。
	// 枠に入れた途端に押しても何も起きなくなり、壊れているようにしか見えなくなった
	test("文書の中のリンクを押すと、ちゃんと移動する", async ({request, page}) => {
		const body = "# 案内\n\n## 目次\n\n- [この文書の中へ](#案内)\n- [一覧へ](/)\n";
		const v1 = await upload(request, `リンク入り${STAMP}.md`, body);
		await openShared(page, v1.alias);

		// ページ内の見出しへのリンクは枠の中で効くのが正しい。画面ごと動かしてはいけない
		const inside = page.frameLocator("#content").getByText("この文書の中へ");
		await expect(inside).not.toHaveAttribute("target", "_top");

		await page.frameLocator("#content").getByText("一覧へ").click();
		// 枠の中だけが動くのではなく、画面ごと移動していること
		await expect(page).toHaveURL(new URL("./", BASE_URL).href);
		await expect(page.locator("#documentList")).toBeVisible();
	});

	test("別タブで開くリンクも生きている", async ({request, page, context}) => {
		const html = `<!DOCTYPE html><html><body><a href="/" target="_blank">別タブの一覧へ</a></body></html>`;
		const v1 = await upload(request, `別タブ${STAMP}.html`, html, null, "text/html");
		await openShared(page, v1.alias);

		const [opened] = await Promise.all([
			context.waitForEvent("page"),
			page.frameLocator("#content").locator("a").click()
		]);
		await opened.waitForLoadState("domcontentloaded");
		// 開いた先が枠の制限を引きずっていないこと(引きずると画面が動かない)
		await expect(opened.locator("#documentList")).toBeVisible();
		await opened.close();
	});

	// 枠で包んだせいで守りが緩んでいないこと。文書の中身は信用できない入力のまま
	test("文書に仕込まれたスクリプトは動かない", async ({request, page}) => {
		const html = `<!DOCTYPE html><html><head><title>original</title></head>`
			+ `<body><h1 id="marker">safe</h1>`
			+ `<script>document.getElementById('marker').textContent='XSS-EXECUTED';`
			+ `window.top.location='about:blank';</script></body></html>`;
		const v1 = await upload(request, `罠${STAMP}.html`, html, null, "text/html");
		await openShared(page, v1.alias);

		await expect(page.frameLocator("#content").locator("#marker")).toHaveText("safe");
		// 枠そのものが乗っ取られていないこと
		await expectWrapped(page, v1.alias);
		// スクリプトを許していないこと(許してしまうとCSPだけが頼りになる)
		expect(await page.locator("#content").getAttribute("sandbox")).not.toContain("allow-scripts");
	});

	// SSEは「どれかの文書が変わった」としか言わない。無関係な更新で帯が出ると、
	// 押しても何も変わらない(押した人は壊れていると受け取る)
	test("関係のない文書が変わっても、帯は出ない", async ({request, page}) => {
		const v1 = await upload(request, `無関係${STAMP}.txt`, "この文書は変えない");
		await openShared(page, v1.alias);
		await expect(page.frameLocator("#content").locator("body")).toContainText("この文書は変えない");

		// 別の文書を2回上げて、通知が確かに飛んでいる状況を作る
		const other = await upload(request, `よその文書${STAMP}.txt`, "v1");
		await upload(request, `よその文書${STAMP}.txt`, "v2", other.id);

		// その通知で帯が出てしまわないこと。出るとすれば数秒以内なので、待って確かめる
		await page.waitForTimeout(2000);
		await expect(page.locator("#updateBar"), "無関係な更新で帯が出ている").toBeHidden();
	});

	// このページのURLはアドレスバーに出るので、そのまま人に渡されることがある。
	// 渡された側が未ログインだと「見つかりません」の行き止まりになっていた
	test("未ログインで直接開くと、ログインへ送って共有リンクへ戻す", async ({request, browser}) => {
		const v1 = await upload(request, `未ログイン${STAMP}.txt`, "v1");
		const context = await browser.newContext();   // セッションのcookieを入れない
		const page = await context.newPage();
		try {
			const toLogin = page.waitForRequest((r) => r.url().includes("/login?next="), {timeout: 15000});
			// ログイン画面はOIDCへ繋ぎに行くため、着地までは待たない
			page.goto(`alias-viewer.html?alias=${v1.alias}`).catch(() => {});

			const next = new URL((await toLogin).url()).searchParams.get("next");
			expect(next, "ログイン後の戻り先が共有リンクになっていない").toBe(`/api/documents/alias/${v1.alias}/viewer`);
		} finally {
			await context.close();
		}
	});

	// アドレスバーを差し替えると、相対URLの基準も一緒に動く。
	// 基準を取り違えると、中身もSSEも静かに取れなくなる(画面は白いまま)
	test("アドレスバーを差し替えても、開き直せて中身も出る", async ({request, page}) => {
		const v1 = await upload(request, `開き直し枠${STAMP}.txt`, "最初の本文");
		await openShared(page, v1.alias);

		// アドレスバーのURLをそのまま開き直せること(貼られた先で開かれるのはこの形)
		await page.reload();
		await expectWrapped(page, v1.alias);
		await expect(page.frameLocator("#content").locator("body")).toContainText("最初の本文");

		// 差し替えた後でも知らせが届くこと(SSEの購読先を取り違えていないこと)
		await upload(request, `開き直し枠${STAMP}.txt`, "次の本文", v1.id);
		await expect(page.locator("#updateBar")).toBeVisible({timeout: 15000});
		await page.click("#reloadButton");
		await expect(page.frameLocator("#content").locator("body")).toContainText("次の本文");
	});

	// 共有リンクは「開いて、しばらく読む」使われ方をする。その間に期限は切れる。
	// 切れたことに気づけないと、古い版を最新だと思って読み続けることになる
	test("読んでいる途中で期限が切れたら、画面を奪わずに知らせる", async ({request, page, context}) => {
		const v1 = await upload(request, `期限切れ${STAMP}.txt`, "読みかけの本文");
		await openShared(page, v1.alias);
		await expect(page.frameLocator("#content").locator("body")).toContainText("読みかけの本文");

		// ログインの期限が切れた状態を作る(開いているSSEは繋がったまま、要求だけが401になる)
		await context.clearCookies();
		await upload(request, `期限切れ${STAMP}.txt`, "読み手には見えない新しい本文", v1.id);

		await expect(page.locator("#authBar"), "期限切れに気づけない").toBeVisible({timeout: 15000});
		// 読んでいたものはそのまま。画面も飛ばされない
		await expectWrapped(page, v1.alias);
		await expect(page.frameLocator("#content").locator("body")).toContainText("読みかけの本文");
		// 確かめる手段が無い以上、版の知らせは出さない(押しても読み込めない)
		await expect(page.locator("#updateBar"), "当てにならない知らせを出している").toBeHidden();
	});

	test("期限切れの帯を押すと、ログインへ送って共有リンクへ戻す", async ({request, page, context}) => {
		const v1 = await upload(request, `押してログイン${STAMP}.txt`, "本文");
		await openShared(page, v1.alias);
		await context.clearCookies();
		await upload(request, `押してログイン${STAMP}.txt`, "新しい本文", v1.id);
		await expect(page.locator("#authBar")).toBeVisible({timeout: 15000});

		const toLogin = page.waitForRequest((r) => r.url().includes("/login?next="), {timeout: 15000});
		await page.click("#authLoginButton");
		const next = new URL((await toLogin).url()).searchParams.get("next");
		expect(next, "ログイン後の戻り先が共有リンクになっていない").toBe(`/api/documents/alias/${v1.alias}/viewer`);
	});

	// ---- 自動で最新に切り替える(右上のボタン。押すたびに OFF / ON)----
	// 既定は「切り替えない」のまま(上の各テストは、このボタンに触らずに帯の動きを確かめている)

	test("既定は OFF。押すと ON になり、開き直しても覚えている", async ({request, page}) => {
		const v1 = await upload(request, `自動の設定${STAMP}.txt`, "本文");
		await openShared(page, v1.alias);

		const button = page.locator("#autoSwitch");
		await expect(button).toBeVisible();
		await expect(button, "既定で自動になっている(読んでいる途中で勝手に変わる)").toHaveAttribute("aria-pressed", "false");
		await expect(page.locator("#autoState")).toHaveText("OFF");

		// 1 つのボタンを押すたびに OFF / ON が入れ替わる
		await button.click();
		await expect(button).toHaveAttribute("aria-pressed", "true");
		await expect(page.locator("#autoState")).toHaveText("ON");
		await page.reload();
		await expectWrapped(page, v1.alias);
		await expect(page.locator("#autoSwitch"), "ON にしたのを覚えていない").toHaveAttribute("aria-pressed", "true");

		// もう一度押すと OFF に戻る(戻せないと、いつもの読み方に戻れない)
		await page.click("#autoSwitch");
		await expect(page.locator("#autoState")).toHaveText("OFF");
		await page.reload();
		await expect(page.locator("#autoSwitch")).toHaveAttribute("aria-pressed", "false");
	});

	test("ON のときは、帯を出さずに新しい版へ切り替え、切り替えたことを知らせる", async ({request, page}) => {
		const v1 = await upload(request, `自動切替${STAMP}.txt`, "自動の前の本文");
		await openShared(page, v1.alias);
		await page.click("#autoSwitch");

		await upload(request, `自動切替${STAMP}.txt`, "自動の後の本文", v1.id);
		await expect(page.frameLocator("#content").locator("body"), "ON なのに切り替わらない")
			.toContainText("自動の後の本文", {timeout: 15000});
		await expect(page.locator("#updateBar"), "自動で切り替えたのに帯が出ている").toBeHidden();
		// 知らないうちに中身が変わったと思わせない
		await expect(page.locator("#autoNotice")).toBeVisible();
		await expect(page.locator("#autoNotice")).toContainText("新しい版に切り替えました");
		// 数秒で消える(ずっと文書に重なっていない)
		await expect(page.locator("#autoNotice")).toBeHidden({timeout: 10000});
	});

	// 追いかけて読むための機能なので、切り替わるたびに先頭へ戻されると使えない
	test("自動で切り替えても、読んでいた位置を保つ", async ({request, page}) => {
		const lines = (label) => Array.from({length: 400}, (_, i) => `${label} ${i + 1} 行目`).join("\n");
		const v1 = await upload(request, `位置${STAMP}.txt`, lines("前の版"));
		await openShared(page, v1.alias);
		await page.click("#autoSwitch");
		await expect(page.frameLocator("#content").locator("body")).toContainText("前の版 400 行目");

		// 半分ほど下りておく
		const frame = page.frameLocator("#content");
		const ratioOf = () => frame.locator("html").evaluate(() => {
			const s = document.scrollingElement;
			return s.scrollTop / (s.scrollHeight - s.clientHeight);
		});
		await frame.locator("html").evaluate(() => {
			const s = document.scrollingElement;
			s.scrollTop = (s.scrollHeight - s.clientHeight) / 2;
		});
		expect(await ratioOf()).toBeGreaterThan(0.4);

		await upload(request, `位置${STAMP}.txt`, lines("次の版"), v1.id);
		await expect(frame.locator("body")).toContainText("次の版 400 行目", {timeout: 15000});
		await expect.poll(ratioOf, {message: "切り替えたら先頭に戻された"}).toBeGreaterThan(0.4);
		expect(await ratioOf()).toBeLessThan(0.6);
	});

	test("帯が出ている間に ON にすると、その場で新しい版に切り替わる", async ({request, page}) => {
		const v1 = await upload(request, `後からオン${STAMP}.txt`, "オンにする前の本文");
		await openShared(page, v1.alias);
		await upload(request, `後からオン${STAMP}.txt`, "オンにした後の本文", v1.id);
		await expect(page.locator("#updateBar")).toBeVisible({timeout: 15000});

		await page.click("#autoSwitch");
		await expect(page.frameLocator("#content").locator("body"), "ON にしても切り替わらない")
			.toContainText("オンにした後の本文", {timeout: 15000});
		await expect(page.locator("#updateBar")).toBeHidden();
	});

	test("無い共有リンクは、黙って白紙にせず案内を出す", async ({page}) => {
		await page.goto("alias-viewer.html?alias=000000000000");
		await expect(page.locator("#status")).toBeVisible();
		await expect(page.locator("#status")).toContainText("見つかりません");
	});
});

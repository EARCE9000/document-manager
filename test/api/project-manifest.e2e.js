/*!
 * project-manifest.e2e.js : おしながきの画面を実ブラウザ(Chromium)で検証するE2E
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * プロジェクト名を押す → おしながきが出る → 資料に説明を書く → 残る、までを通す。
 * 説明はプレビューと同じ場所に出すため、文書を選ぶと引っ込むことも確かめる。
 *
 * 実行には Chromium が必要: `npx playwright install chromium`
 */

const {test, expect} = require("@playwright/test");
const {loadKeys, BASE_URL} = require("./config.js");

const keys = loadKeys();
const rw = {Authorization: `Bearer ${keys.readwrite}`};

const STAMP = Date.now();
const PROJECT = `おしながきE2E ${STAMP}`;
const COVER = `e2e-cover-${STAMP}.txt`;
const SPEC = `e2e-spec-${STAMP}.txt`;

test.use({permissions: ["clipboard-read", "clipboard-write"]});

test.describe.serial("おしながき(実ブラウザ)", () => {
	let projectId;

	test.beforeAll(async ({request}) => {
		projectId = (await (await request.post("api/projects", {headers: rw, data: {name: PROJECT}})).json()).id;
		const folderId = (await (await request.post(`api/projects/${projectId}/folders`, {headers: rw, data: {name: "要件"}})).json()).id;

		const upload = async (name, body) => (await (await request.post("api/documents", {
			headers: rw, multipart: {uploadfile: {name, mimeType: "text/plain", buffer: Buffer.from(body)}}
		})).json()).id;

		const coverId = await upload(COVER, "表紙の本文");
		const specId = await upload(SPEC, "要件定義の本文");
		await request.put(`api/projects/${projectId}/documents/${coverId}`, {headers: rw, data: {folderId: null}});
		await request.put(`api/projects/${projectId}/documents/${specId}`, {headers: rw, data: {folderId}});
	});

	test.beforeEach(async ({context}) => {
		await context.addCookies([{name: keys.sessionCookieName, value: keys.sessionCookie, url: BASE_URL}]);
	});

	const openProject = async (page) => {
		await page.goto("./");
		await page.click("#menuProjectsLink");
		await page.click(`.projectTab:has-text("${PROJECT}")`);
		await expect(page.locator("#projectTreeTitle")).toHaveText(PROJECT);
	};

	test("プロジェクト名を押すとおしながきが出る", async ({page}) => {
		await openProject(page);
		await expect(page.locator("#manifestPane")).toBeHidden();

		await page.click("#projectTreeTitle");
		await expect(page.locator("#manifestPane")).toBeVisible();
		await expect(page.locator("#manifestTitle")).toHaveText(`${PROJECT} おしながき`);
		await expect(page.locator("#manifestSummary")).toHaveText("資料 2 件");

		// ツリーと同じ順(フォルダを作った後に表紙を置いたので、章 → 表紙)
		const top = page.locator("#manifestBody > .manifestFolder, #manifestBody > .manifestItem");
		await expect(top).toHaveCount(2);
		await expect(top.nth(0).locator(".manifestFolderName")).toHaveText("要件");
		await expect(top.nth(1)).toContainText(COVER);
		await expect(page.locator(".manifestFolder .manifestItemName")).toContainText(SPEC);

		// ツリーは左に残っている(見ながら書けること)
		await expect(page.locator("#projectTreePane")).toBeVisible();

		// もう一度押すと閉じる
		await page.click("#projectTreeTitle");
		await expect(page.locator("#manifestPane")).toBeHidden();
	});

	test("資料に説明を書くと残る", async ({page}) => {
		await openProject(page);
		await page.click("#projectTreeTitle");

		const row = page.locator(".manifestItem", {hasText: SPEC});
		await expect(row.locator(".manifestNote")).toHaveClass(/empty/);
		await row.locator(".manifestNote").click();
		await page.locator(".manifestNoteEditor textarea").fill("3章が今回の変更点です。");
		await page.keyboard.press("Control+Enter");

		await expect(page.locator(".manifestItem", {hasText: SPEC}).locator(".manifestNote"))
			.toHaveText("3章が今回の変更点です。");

		// 読み込み直しても残る(画面上だけの変更になっていないこと)
		await openProject(page);
		await page.click("#projectTreeTitle");
		await expect(page.locator(".manifestItem", {hasText: SPEC}).locator(".manifestNote"))
			.toHaveText("3章が今回の変更点です。");
	});

	test("フォルダにも説明を書ける(章の前書きになる)", async ({page}) => {
		await openProject(page);
		await page.click("#projectTreeTitle");

		await page.locator(".manifestFolder > .manifestNote").click();
		await page.locator(".manifestNoteEditor textarea").fill("この案件で合意した範囲です。");
		await page.keyboard.press("Control+Enter");
		await expect(page.locator(".manifestFolder > .manifestNote")).toHaveText("この案件で合意した範囲です。");
	});

	test("Escでやめると書きかけは反映されない", async ({page}) => {
		await openProject(page);
		await page.click("#projectTreeTitle");

		const note = page.locator(".manifestItem", {hasText: SPEC}).locator(".manifestNote");
		await note.click();
		await page.locator(".manifestNoteEditor textarea").fill("書きかけの文章");
		await page.keyboard.press("Escape");
		await expect(page.locator(".manifestItem", {hasText: SPEC}).locator(".manifestNote"))
			.toHaveText("3章が今回の変更点です。");
	});

	test("資料名を押すとその文書のプレビューに切り替わる", async ({page}) => {
		await openProject(page);
		await page.click("#projectTreeTitle");

		await page.locator(`.manifestItemName .openLink:has-text("${COVER}")`).click();
		await expect(page.locator("#manifestPane")).toBeHidden();
		await expect(page.locator("#previewTitle")).toHaveText(COVER);
	});

	// 案件が大きくなると全体のおしながきは長い。「この章だけ」を見たい/渡したいことがある
	test("フォルダを押すと、開閉すると同時にその章のおしながきが出る", async ({page}) => {
		await openProject(page);
		const folderRow = page.locator(".treeFolderRow", {hasText: "要件"});
		await expect(folderRow).toBeVisible();

		await folderRow.click();
		await expect(page.locator("#manifestPane")).toBeVisible();
		await expect(page.locator("#manifestTitle")).toHaveText(`${PROJECT} › 要件 おしながき`);
		// その章の資料だけが並ぶ(プロジェクト直下の表紙は出ない)
		await expect(page.locator(".manifestItem")).toHaveCount(1);
		await expect(page.locator(".manifestItem")).toContainText(SPEC);
		// いま見ている章が、ツリー側でも分かる
		await expect(folderRow).toHaveClass(/manifestOpen/);
		// 同時に開閉もしている(1回押したので閉じている)
		await expect(page.locator(".treeFolderRow", {hasText: "要件"}).locator(".treeToggleIcon")).toHaveText("▶");

		// 全体へ戻れる
		await page.click("#manifestWholeLink");
		await expect(page.locator("#manifestTitle")).toHaveText(`${PROJECT} おしながき`);
		await expect(page.locator(".manifestItem")).toHaveCount(2);
	});

	test("章の前書きも、その場で書ける", async ({page}) => {
		await openProject(page);
		await page.locator(".treeFolderRow", {hasText: "要件"}).click();
		await expect(page.locator("#manifestPane")).toBeVisible();

		await page.locator("#manifestBody > .manifestNote").first().click();
		await page.locator(".manifestNoteEditor textarea").fill("この章だけ先に見てください。");
		await page.keyboard.press("Control+Enter");
		await expect(page.locator("#manifestBody > .manifestNote").first()).toHaveText("この章だけ先に見てください。");
	});

	// README のような「先に読む資料」は、フォルダより上に置きたい。
	// 同じ親の中のフォルダと資料は 1 本の並び順なので、上へ・下へで種類をまたいで入れ替わる
	test("資料を上へ動かすと、フォルダより上に来て、おしながきもその順になる", async ({page}) => {
		await openProject(page);
		await page.click("#projectTreeTitle");
		const top = page.locator("#manifestBody > .manifestFolder, #manifestBody > .manifestItem");
		await expect(top.nth(1)).toContainText(COVER);

		// 並べ替えは編集モードのときだけ(既定は表示モード)
		await page.click("#projectEditToggleButton");
		const coverRow = page.locator(".treeDocRow", {hasText: COVER});
		await coverRow.hover();
		await coverRow.locator(".treeDocUpButton").click();

		// ツリーでも表紙がフォルダより上に来る
		const rootRows = page.locator("#projectTreeList > ul > li");
		await expect(rootRows.nth(0)).toContainText(COVER);
		await expect(rootRows.nth(1)).toContainText("要件");
		// 開いていたおしながきも取り直される
		await expect(top.nth(0)).toContainText(COVER);
		await expect(top.nth(1).locator(".manifestFolderName")).toHaveText("要件");

		// 先頭では上へ押せない
		const movedRow = page.locator(".treeDocRow", {hasText: COVER});
		await movedRow.hover();
		await expect(movedRow.locator(".treeDocUpButton")).toBeDisabled();
	});

	// おしながきではツリーの並びがそのまま章の順番になる
	test("フォルダを上下に動かすと、おしながきの章の順番が変わる", async ({page, request}) => {
		const projects = await (await request.get("api/projects", {headers: rw})).json();
		const target = projects.find((p) => p.name === PROJECT);
		await request.post(`api/projects/${target.id}/folders`, {headers: rw, data: {name: "参考"}});

		// いまの並びは 表紙 → 要件 → 参考
		await openProject(page);
		await page.click("#projectTreeTitle");
		const chapters = page.locator("#manifestBody > .manifestFolder > .manifestFolderName");
		// allTextContents は自動待機しないので、描画を待ってから読む
		await expect(chapters).toHaveCount(2);
		const chapterNames = () => chapters.allTextContents();
		expect(await chapterNames()).toEqual(["要件", "参考"]);

		await page.click("#projectEditToggleButton");
		// 「参考」を上へ(操作ボタンは行に乗せたときだけ出る)
		const refRow = page.locator(".treeFolderRow", {hasText: "参考"});
		await refRow.hover();
		await refRow.locator(".treeFolderUpButton").click();
		await expect(chapters.first()).toHaveText("参考");
		expect(await chapterNames()).toEqual(["参考", "要件"]);

		// もう一度上へ押すと、資料(表紙)もまたいで先頭へ
		const again = page.locator(".treeFolderRow", {hasText: "参考"});
		await again.hover();
		await again.locator(".treeFolderUpButton").click();
		const top = page.locator("#manifestBody > .manifestFolder, #manifestBody > .manifestItem");
		await expect(top.nth(0).locator(".manifestFolderName")).toHaveText("参考");
		await expect(top.nth(1)).toContainText(COVER);

		// 先頭では上へ押せない(端で押しても何も起きない、が分かるように無効化する)
		const movedRow = page.locator(".treeFolderRow", {hasText: "参考"});
		await movedRow.hover();
		await expect(movedRow.locator(".treeFolderUpButton")).toBeDisabled();
	});

	test("Markdownをコピーできる", async ({page}) => {
		await openProject(page);
		await page.click("#projectTreeTitle");
		await page.click("#manifestCopyButton");
		await expect(page.locator("#manifestCopyButton")).toHaveText("コピーしました");

		const copied = await page.evaluate(() => navigator.clipboard.readText());
		expect(copied).toContain(`# ${PROJECT} おしながき`);
		expect(copied).toContain("## 要件");
		expect(copied).toContain("3章が今回の変更点です。");
	});
});

/*!
 * projects.spec.js : プロジェクト単位の管理のAPIテスト
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * プロジェクト作成→一覧→文書の配置→ツリー確認→アーカイブ/削除を、readwriteキーで検証する。
 */

const {test, expect} = require("@playwright/test");
const {loadKeys} = require("./config.js");

const keys = loadKeys();
const rw = {Authorization: `Bearer ${keys.readwrite}`};
const ro = {Authorization: `Bearer ${keys.readonly}`};

test.describe.serial("プロジェクト管理", () => {
	let projectId;
	let documentId;

	test.beforeAll(async ({request}) => {
		// 配置用の文書を1つ用意する
		const res = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "proj-doc.txt", mimeType: "text/plain", buffer: Buffer.from("project document body")}}
		});
		documentId = (await res.json()).id;
	});

	test("readonlyキーではプロジェクト作成できない(403)", async ({request}) => {
		const res = await request.post("api/projects", {headers: ro, data: {name: "denied"}});
		expect(res.status()).toBe(403);
	});

	test("readwriteキーでプロジェクトを作成できる", async ({request}) => {
		const res = await request.post("api/projects", {headers: rw, data: {name: "  テストPJ  "}});
		expect(res.status()).toBe(200);
		const body = await res.json();
		expect(body.id).toBeTruthy();
		expect(body.name).toBe("テストPJ"); // trimされる
		projectId = body.id;
	});

	test("一覧に作成したプロジェクトが含まれる", async ({request}) => {
		const list = await (await request.get("api/projects", {headers: rw})).json();
		expect(list.some((p) => p.id === projectId)).toBe(true);
	});

	test("プロジェクト直下に文書を配置してツリーに反映される", async ({request}) => {
		const place = await request.put(`api/projects/${projectId}/documents/${documentId}`, {headers: rw, data: {folderId: null}});
		expect(place.ok()).toBe(true);

		const tree = await (await request.get(`api/projects/${projectId}/tree`, {headers: rw})).json();
		expect(tree.documents.some((d) => d.documentId === documentId)).toBe(true);
	});

	test("アーカイブ→アーカイブ一覧に現れる", async ({request}) => {
		const res = await request.post(`api/projects/${projectId}/archive`, {headers: rw});
		expect(res.ok()).toBe(true);
		const archived = await (await request.get("api/projects/archived", {headers: rw})).json();
		expect(archived.some((p) => p.id === projectId)).toBe(true);
	});

	test("プロジェクトを削除できる(文書自体は残る)", async ({request}) => {
		const del = await request.delete(`api/projects/${projectId}`, {headers: rw});
		expect(del.status()).toBe(204);

		const list = await (await request.get("api/projects", {headers: rw})).json();
		expect(list.some((p) => p.id === projectId)).toBe(false);

		// プロジェクト削除後も文書一覧には残っている
		const docs = await (await request.get("api/documents", {headers: rw})).json();
		expect(docs.some((d) => d.id === documentId)).toBe(true);
	});
});

// プロジェクトの説明(空でもよい。Miro に十字で書き出したときの概要カードに出す)
test.describe.serial("プロジェクトの説明", () => {
	let projectId;

	test("作成のときに説明を付けられ、一覧・1 件の取得に載る", async ({request}) => {
		const res = await request.post("api/projects", {headers: rw, data: {name: `説明つき${Date.now()}`, description: "  受注管理の再構築\r\n2026 年度  "}});
		expect(res.status()).toBe(200);
		const project = await res.json();
		projectId = project.id;
		expect(project.description).toBe("受注管理の再構築\n2026 年度");
		const list = await (await request.get("api/projects", {headers: ro})).json();
		expect(list.find((p) => p.id === projectId).description).toBe("受注管理の再構築\n2026 年度");
	});

	test("説明だけ・名前だけを変えられ、空文字で消せる。どちらも無ければ 400、長すぎれば 400", async ({request}) => {
		await request.post(`api/projects/${projectId}/unlock`, {headers: rw});
		let res = await request.put(`api/projects/${projectId}`, {headers: rw, data: {description: "説明を変えた"}});
		expect(res.status()).toBe(200);
		const changed = await res.json();
		expect(changed.description).toBe("説明を変えた");
		res = await request.put(`api/projects/${projectId}`, {headers: rw, data: {name: `名前を変えた${Date.now()}`}});
		expect((await res.json()).description, "名前だけ変えても説明は残る").toBe("説明を変えた");
		res = await request.put(`api/projects/${projectId}`, {headers: rw, data: {description: "   "}});
		expect((await res.json()).description).toBeNull();
		expect((await request.put(`api/projects/${projectId}`, {headers: rw, data: {}})).status()).toBe(400);
		expect((await request.put(`api/projects/${projectId}`, {headers: rw, data: {description: "あ".repeat(2001)}})).status()).toBe(400);
		expect((await request.put(`api/projects/${projectId}`, {headers: ro, data: {description: "x"}})).status()).toBe(403);
	});

	test("説明の無いプロジェクトは description が null", async ({request}) => {
		const project = await (await request.post("api/projects", {headers: rw, data: {name: `説明なし${Date.now()}`}})).json();
		expect(project.description).toBeNull();
	});
});

// 同じ親の中のフォルダと文書は 1 本の並び順を持つ。README のような資料をフォルダより上に置くために、
// 種類をまたいで並べる API(PUT api/projects/:id/order)と、おしながきの items を確かめる
test.describe.serial("フォルダと文書をまたいだ並び替え", () => {
	let projectId;
	let folderId;
	let readmeId;

	test.beforeAll(async ({request}) => {
		projectId = (await (await request.post("api/projects", {headers: rw, data: {name: `並び順${Date.now()}`}})).json()).id;
		await request.post(`api/projects/${projectId}/unlock`, {headers: rw});
		folderId = (await (await request.post(`api/projects/${projectId}/folders`, {headers: rw, data: {name: "要件"}})).json()).id;
		readmeId = (await (await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "README.md", mimeType: "text/markdown", buffer: Buffer.from("# 先に読む")}}
		})).json()).id;
		// フォルダの後に置いたので、いまは フォルダ → README の順
		await request.put(`api/projects/${projectId}/documents/${readmeId}`, {headers: rw, data: {folderId: null}});
	});

	test.afterAll(async ({request}) => {
		await request.post(`api/projects/${projectId}/unlock`, {headers: rw});
		await request.delete(`api/projects/${projectId}`, {headers: rw});
	});

	test("おしながきの items は、ツリーと同じ順(足した順)", async ({request}) => {
		const manifest = await (await request.get(`api/projects/${projectId}/manifest`, {headers: rw})).json();
		expect(manifest.items).toEqual([{type: "folder", id: folderId}, {type: "document", documentId: readmeId}]);
	});

	test("readonly キーでは並べ替えられない(403)", async ({request}) => {
		const res = await request.put(`api/projects/${projectId}/order`, {headers: ro, data: {items: []}});
		expect(res.status()).toBe(403);
	});

	test("items の形が違えば 400", async ({request}) => {
		for (const items of [null, "x", [{type: "file", id: "a"}], [{type: "folder", id: 1}]]) {
			const res = await request.put(`api/projects/${projectId}/order`, {headers: rw, data: {items}});
			expect(res.status()).toBe(400);
		}
	});

	test("README をフォルダより上へ動かすと、ツリーもおしながきもその順になる", async ({request}) => {
		const res = await request.put(`api/projects/${projectId}/order`, {
			headers: rw,
			data: {parentFolderId: null, items: [{type: "document", id: readmeId}, {type: "folder", id: folderId}]}
		});
		expect(res.status()).toBe(200);
		const tree = await res.json();
		const readme = tree.documents.find((d) => d.documentId === readmeId);
		const folder = tree.folders.find((f) => f.id === folderId);
		expect(readme.sortOrder).toBeLessThan(folder.sortOrder);

		const manifest = await (await request.get(`api/projects/${projectId}/manifest`, {headers: rw})).json();
		expect(manifest.items).toEqual([{type: "document", documentId: readmeId}, {type: "folder", id: folderId}]);
		const markdown = await (await request.get(`api/projects/${projectId}/manifest.md?links=0`, {headers: rw})).text();
		expect(markdown.indexOf("README.md")).toBeGreaterThan(-1);
		expect(markdown.indexOf("README.md")).toBeLessThan(markdown.indexOf("## 要件"));
	});

	test("無いプロジェクトは 404、施錠中は 423", async ({request}) => {
		const missing = await request.put("api/projects/no-such-project/order", {headers: rw, data: {items: []}});
		expect(missing.status()).toBe(404);
		await request.post(`api/projects/${projectId}/lock`, {headers: rw});
		const locked = await request.put(`api/projects/${projectId}/order`, {headers: rw, data: {items: []}});
		expect(locked.status()).toBe(423);
	});
});

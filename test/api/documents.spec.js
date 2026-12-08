/*!
 * documents.spec.js : 文書のアップロード/一覧/タグ/メモ/アーカイブ(論理削除)/復元のAPIテスト
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * readwriteキーで実際のルートを一通り叩き、副作用(DB・ストレージ)込みで検証する。
 * 直列(serial)で実行し、アップロードした文書IDを後続テストで使い回す。
 */

const {test, expect} = require("@playwright/test");
const {loadKeys} = require("./config.js");

const keys = loadKeys();
const rw = {Authorization: `Bearer ${keys.readwrite}`};
const ro = {Authorization: `Bearer ${keys.readonly}`};

test.describe.serial("文書ライフサイクル", () => {
	let documentId;

	test("readonlyキーではアップロードできない(403)", async ({request}) => {
		const res = await request.post("api/documents", {
			headers: ro,
			multipart: {uploadfile: {name: "denied.txt", mimeType: "text/plain", buffer: Buffer.from("denied")}}
		});
		expect(res.status()).toBe(403);
	});

	test("readwriteキーで .txt をアップロードできる(200)", async ({request}) => {
		const res = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "テスト文書.txt", mimeType: "text/plain", buffer: Buffer.from("これは全文検索用のテスト本文です rangetest")}}
		});
		expect(res.status()).toBe(200);
		const body = await res.json();
		expect(body.id).toBeTruthy();
		expect(body.entryFile).toBe("テスト文書.txt");
		documentId = body.id;
	});

	test("スクリプトの無い文書の応答には warnings を付けない", async ({request}) => {
		const uploaded = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "warnings-none.html", mimeType: "text/html", buffer: Buffer.from("<html><body><h1>見出し</h1><p>本文</p></body></html>")}}
		});
		expect(uploaded.status()).toBe(200);
		const body = await uploaded.json();
		expect(body.warnings).toBeUndefined();
		await request.delete(`api/documents/${body.id}`, {headers: rw});
	});

	test("拡張子が許可外だと400", async ({request}) => {
		const res = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "bad.exe", mimeType: "application/octet-stream", buffer: Buffer.from("x")}}
		});
		expect(res.status()).toBe(400);
	});

	test("一覧にアップロードした文書が含まれる", async ({request}) => {
		const res = await request.get("api/documents", {headers: rw});
		expect(res.status()).toBe(200);
		const list = await res.json();
		expect(list.some((d) => d.id === documentId)).toBe(true);
	});

	test("タグを更新できる", async ({request}) => {
		const res = await request.put(`api/documents/${documentId}/tags`, {headers: rw, data: {tags: ["設計", "要件", "設計"]}});
		expect(res.status()).toBe(200);
		const body = await res.json();
		expect(body.tags).toEqual(["設計", "要件"]); // PUT応答は入力順から重複を除去したもの

		const listRes = await request.get("api/documents", {headers: rw});
		const doc = (await listRes.json()).find((d) => d.id === documentId);
		// 一覧のtagsはSQL側で ORDER BY tag のためソート順で返る。順序非依存で比較する
		expect([...doc.tags].sort()).toEqual(["設計", "要件"].sort());
	});

	test("メモを更新できる", async ({request}) => {
		const res = await request.put(`api/documents/${documentId}/memo`, {headers: rw, data: {memo: "テストメモ"}});
		expect(res.status()).toBe(200);
		expect((await res.json()).memo).toBe("テストメモ");
	});

	test("ファイル本体を取得できる(Range無し=200、Range指定=206)", async ({request}) => {
		const full = await request.get(`api/documents/${documentId}/file`, {headers: rw});
		expect(full.status()).toBe(200);
		// txtはスクリプトを実行しないためCSP対象外(プレビュー等のUXに影響させない)
		expect(full.headers()["content-security-policy"]).toBeFalsy();

		const partial = await request.get(`api/documents/${documentId}/file`, {headers: {...rw, Range: "bytes=0-3"}});
		expect(partial.status()).toBe(206);
		expect(partial.headers()["content-range"]).toBeTruthy();
	});

	// 保存型XSS対策: アップロードされたhtml/htm/svgは変換されずinline配信されるため、
	// 配信時にscript-src 'none'等のCSPを付けてスクリプト実行を無効化している(server.js参照)。
	// スクリプトを実行し得る形式にはCSPが付くこと・txt等の非実行形式には付かないこと(上記)を
	// 併せて検証し、防御の有無とスコープ(UX非影響)の両方を回帰から守る
	test("html/svg等のスクリプト実行可能形式にはCSP(script-src 'none')が付与される", async ({request}) => {
		const uploaded = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "xss-test.html", mimeType: "text/html", buffer: Buffer.from("<html><body><script>document.title='xss'</script>hello</body></html>")}}
		});
		expect(uploaded.status()).toBe(200);
		const uploadedBody = await uploaded.json();
		const htmlId = uploadedBody.id;
		// スクリプトが動かないことを、上げたその場で伝える(CLI から上げた AI にも届くように)
		expect(uploadedBody.warnings?.map((w) => w.code)).toEqual(["script_ignored"]);
		expect(uploadedBody.warnings[0].message).toContain("スクリプトは動きません");

		const res = await request.get(`api/documents/${htmlId}/file`, {headers: rw});
		expect(res.status()).toBe(200);
		const csp = res.headers()["content-security-policy"];
		expect(csp).toBeTruthy();
		expect(csp).toContain("script-src 'none'");

		// このテストで作成した文書は後続の一覧・件数に影響させないようアーカイブしておく
		await request.delete(`api/documents/${htmlId}`, {headers: rw});
	});

	// draw.io: 実体(.drawio)はダウンロード用に保持し、同時アップロードした画像(svg)を
	// プレビューに採用する。XML内のラベルは全文検索の対象になる。
	test(".drawio を プレビュー画像(svg)付きでアップロードできる", async ({request}) => {
		const drawioXml = `<mxfile><diagram name="構成図" id="p1"><mxGraphModel><root>`
			+ `<mxCell id="2" value="ドローアイオー検索対象ラベル" vertex="1"/></root></mxGraphModel></diagram></mxfile>`;
		const previewSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>`;
		const uploaded = await request.post("api/documents", {
			headers: rw,
			multipart: {
				uploadfile: {name: "構成図.drawio", mimeType: "application/xml", buffer: Buffer.from(drawioXml)},
				previewfile: {name: "構成図.svg", mimeType: "image/svg+xml", buffer: Buffer.from(previewSvg)}
			}
		});
		expect(uploaded.status()).toBe(200);
		const body = await uploaded.json();
		const drawioId = body.id;
		expect(body.entryFile).toBe("構成図.drawio");
		expect(body.previewFile).toBe("preview.svg");

		// ダウンロードは .drawio 実体(XML)を返す
		const dl = await request.get(`api/documents/${drawioId}/file?download=1`, {headers: rw});
		expect(dl.status()).toBe(200);
		expect(dl.headers()["content-type"]).toContain("application/xml");
		expect(await dl.text()).toContain("<mxfile>");

		// プレビューはsvg(script-src 'none'のCSP付き)
		const pv = await request.get(`api/documents/${drawioId}/file`, {headers: rw});
		expect(pv.status()).toBe(200);
		expect(pv.headers()["content-type"]).toContain("image/svg+xml");
		expect(pv.headers()["content-security-policy"]).toContain("script-src 'none'");

		// XMLラベルが全文検索でヒットする
		const search = await request.get("api/documents?q=" + encodeURIComponent("ドローアイオー検索対象ラベル"), {headers: rw});
		expect((await search.json()).some((d) => d.id === drawioId)).toBe(true);

		await request.delete(`api/documents/${drawioId}`, {headers: rw});
	});

	// 画像を添えなくても、画面では同梱のdraw.ioビューアがXMLをそのまま描画する
	// (?source=1 がそのXMLの取得口。ダウンロードではないので監査ログにも残さない)
	test(".drawio はプレビュー画像なしでもアップロードでき、図のXMLを取得できる", async ({request}) => {
		const xml = "<mxfile><diagram name='x'><mxGraphModel/></diagram></mxfile>";
		const uploaded = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "素の図.drawio", mimeType: "application/xml", buffer: Buffer.from(xml)}}
		});
		expect(uploaded.status()).toBe(200);
		const body = await uploaded.json();
		expect(body.previewFile).toBeNull();

		const source = await request.get(`api/documents/${body.id}/file?source=1`, {headers: rw});
		expect(source.status()).toBe(200);
		expect(await source.text()).toBe(xml);
		// ブラウザが直接開いてもマークアップとして解釈されないようにする
		expect(source.headers()["content-type"]).toContain("text/plain");
		expect(source.headers()["content-security-policy"]).toContain("script-src 'none'");
		expect(source.headers()["content-disposition"]).toContain("inline");

		// プレビュー画像は無いので、従来どおり ?source=1 無しは404
		expect((await request.get(`api/documents/${body.id}/file`, {headers: rw})).status()).toBe(404);

		await request.delete(`api/documents/${body.id}`, {headers: rw});
	});

	test("source=1 は .drawio 以外では400", async ({request}) => {
		const res = await request.get(`api/documents/${documentId}/file?source=1`, {headers: rw});
		expect(res.status()).toBe(400);
	});

	// Excel/Word/PowerPoint は、アップロード時に概要プレビュー用のHTMLへ変換し、
	// 中身のテキストを全文検索の対象にする(元の体裁は再現しない)
	const officeFixture = (name) => require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "fixtures", "office", name));
	for (const {name, type, keyword} of [
		{name: "sample.xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", keyword: "サンプル商事"},
		{name: "sample.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", keyword: "疎通確認"},
		{name: "sample.pptx", type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", keyword: "退職者の資料"}
	]) {
		test(`${name} をアップロードすると概要プレビューが作られ、中身で検索できる`, async ({request}) => {
			const uploaded = await request.post("api/documents", {
				headers: rw,
				multipart: {uploadfile: {name, mimeType: type, buffer: officeFixture(name)}}
			});
			expect(uploaded.status()).toBe(200);
			const body = await uploaded.json();
			expect(body.previewFile).toBe("preview.html");

			// プレビューは変換後のHTML(スクリプトはCSPで無効化される)
			const preview = await request.get(`api/documents/${body.id}/file`, {headers: rw});
			expect(preview.status()).toBe(200);
			expect(preview.headers()["content-type"]).toContain("text/html");
			expect(preview.headers()["content-security-policy"]).toContain("script-src 'none'");
			const html = await preview.text();
			expect(html).toContain(keyword);
			expect(html).toContain("概要を表示しています");

			// ダウンロードは元のファイル(ZIPで始まるOOXML)
			const download = await request.get(`api/documents/${body.id}/file?download=1`, {headers: rw});
			expect(download.status()).toBe(200);
			expect((await download.body()).subarray(0, 2).toString("latin1")).toBe("PK");

			// 中身が全文検索でヒットする
			const found = await (await request.get(`api/documents?q=${encodeURIComponent(keyword)}`, {headers: rw})).json();
			expect(found.some((d) => d.id === body.id)).toBe(true);

			await request.delete(`api/documents/${body.id}`, {headers: rw});
		});
	}

	test("Office文書として読めないファイルはプレビュー不可(登録・ダウンロードはできる)", async ({request}) => {
		const uploaded = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "壊れた.xlsx", mimeType: "application/octet-stream", buffer: Buffer.from("this is not a zip")}}
		});
		expect(uploaded.status()).toBe(200);
		const body = await uploaded.json();
		expect(body.previewFile).toBeNull();
		expect((await request.get(`api/documents/${body.id}/file?download=1`, {headers: rw})).status()).toBe(200);
		await request.delete(`api/documents/${body.id}`, {headers: rw});
	});

	test("プレビュー画像(previewfile)が svg/png 以外だと400", async ({request}) => {
		const res = await request.post("api/documents", {
			headers: rw,
			multipart: {
				uploadfile: {name: "図.drawio", mimeType: "application/xml", buffer: Buffer.from("<mxfile/>")},
				previewfile: {name: "preview.txt", mimeType: "text/plain", buffer: Buffer.from("x")}
			}
		});
		expect(res.status()).toBe(400);
	});

	test("アーカイブ(論理削除)すると一覧から消え、ゴミ箱に現れる", async ({request}) => {
		const del = await request.delete(`api/documents/${documentId}`, {headers: rw});
		expect(del.status()).toBe(204);

		const list = await (await request.get("api/documents", {headers: rw})).json();
		expect(list.some((d) => d.id === documentId)).toBe(false);

		const trash = await (await request.get("api/documents/trash", {headers: rw})).json();
		expect(trash.some((d) => d.id === documentId)).toBe(true);
	});

	test("アーカイブ一覧は archived / trash のどちらのパスでも同じ結果を返す", async ({request}) => {
		const archived = await request.get("api/documents/archived", {headers: rw});
		expect(archived.status()).toBe(200);
		const trash = await request.get("api/documents/trash", {headers: rw});
		expect(await archived.json()).toEqual(await trash.json());
		expect((await archived.json()).some((d) => d.id === documentId)).toBe(true);

		// 検索条件も同じ挙動(ファイル名の部分一致)
		const q = "テスト文書";
		const archivedSearch = await (await request.get(`api/documents/archived?q=${encodeURIComponent(q)}`, {headers: rw})).json();
		const trashSearch = await (await request.get(`api/documents/trash?q=${encodeURIComponent(q)}`, {headers: rw})).json();
		expect(archivedSearch).toEqual(trashSearch);
		expect(archivedSearch.some((d) => d.id === documentId)).toBe(true);
	});

	test("アーカイブ一覧は readonly キーでは403(trashと同じ)", async ({request}) => {
		expect((await request.get("api/documents/archived", {headers: ro})).status()).toBe(403);
		expect((await request.get("api/documents/trash", {headers: ro})).status()).toBe(403);
	});

	test("復元すると再び一覧に現れる", async ({request}) => {
		const res = await request.post(`api/documents/${documentId}/restore`, {headers: rw});
		expect(res.status()).toBe(200);

		const list = await (await request.get("api/documents", {headers: rw})).json();
		expect(list.some((d) => d.id === documentId)).toBe(true);
	});
});

test.describe("アップロードサイズ上限", () => {
	const rw = {Authorization: `Bearer ${loadKeys().readwrite}`};

	test("上限(テストでは1MB)を超えるファイルは413", async ({request}) => {
		const res = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "大きすぎるファイル.txt", mimeType: "text/plain", buffer: Buffer.alloc(2 * 1024 * 1024, "a")}}
		});
		expect(res.status()).toBe(413);
		expect((await res.json()).error).toContain("ファイルサイズが大きすぎます");
	});

	test("上限以下のファイルは登録できる", async ({request}) => {
		const res = await request.post("api/documents", {
			headers: rw,
			multipart: {uploadfile: {name: "上限以下.txt", mimeType: "text/plain", buffer: Buffer.alloc(100 * 1024, "a")}}
		});
		expect(res.status()).toBe(200);
	});
});

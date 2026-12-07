/*!
 * project-manifest.test.js : おしながきの組み立て(app/lib/project-manifest.js)の検証
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * 実行: リポジトリ直下で `npm test`
 *
 * 画面とMarkdownで並びが食い違わないよう、並べる処理はここ1か所に寄せてある。
 * 並び順・入れ子・説明書きの有無・壊れたデータの扱いを確かめる。
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const Manifest = require("../app/lib/project-manifest.js");

const project = {name: "受注管理の再構築"};

const doc = (id, entryFile, extra = {}) => ({
	documentId: id, entryFile, folderId: null, sortOrder: 0, note: null, archived: false, ...extra
});
const folder = (id, name, extra = {}) => ({
	id, name, parentFolderId: null, sortOrder: 0, note: null, ...extra
});

test("直下の資料とフォルダは、それぞれの種類の中で並び順どおり", () => {
	const tree = {
		folders: [
			folder("f2", "参考資料", {sortOrder: 1}),
			folder("f1", "要件", {sortOrder: 0})
		],
		documents: [
			doc("d3", "参考.pdf", {folderId: "f2"}),
			doc("d2", "要件定義.docx", {folderId: "f1"}),
			doc("d1", "表紙.md")
		]
	};
	const manifest = Manifest.build(project, tree);

	assert.deepEqual(manifest.rootDocuments.map((d) => d.entryFile), ["表紙.md"]);
	assert.deepEqual(manifest.folders.map((f) => f.name), ["要件", "参考資料"]);
	assert.equal(manifest.documentCount, 3);
});

test("フォルダの中の資料は並び順どおり", () => {
	const tree = {
		folders: [folder("f1", "要件")],
		documents: [
			doc("b", "2番目.md", {folderId: "f1", sortOrder: 1}),
			doc("a", "1番目.md", {folderId: "f1", sortOrder: 0}),
			doc("c", "3番目.md", {folderId: "f1", sortOrder: 2})
		]
	};
	const {folders} = Manifest.build(project, tree);
	assert.deepEqual(folders[0].documents.map((d) => d.entryFile), ["1番目.md", "2番目.md", "3番目.md"]);
});

test("入れ子のフォルダは深さを持って中に入る", () => {
	const tree = {
		folders: [
			folder("f1", "要件"),
			folder("f1a", "画面", {parentFolderId: "f1"}),
			folder("f1a1", "一覧画面", {parentFolderId: "f1a"})
		],
		documents: [doc("d", "画面一覧.xlsx", {folderId: "f1a1"})]
	};
	const {folders} = Manifest.build(project, tree);
	assert.equal(folders.length, 1);
	assert.equal(folders[0].depth, 1);
	assert.equal(folders[0].folders[0].name, "画面");
	assert.equal(folders[0].folders[0].depth, 2);
	assert.equal(folders[0].folders[0].folders[0].depth, 3);
	assert.equal(folders[0].folders[0].folders[0].documents[0].entryFile, "画面一覧.xlsx");
});

test("Markdownが章立てになり、説明書きが資料の後ろに付く", () => {
	const tree = {
		folders: [folder("f1", "要件", {sortOrder: 1, note: "この案件で合意した範囲です。"})],
		documents: [
			doc("d1", "表紙.md", {note: "最初に読んでください。"}),
			doc("d2", "要件定義.docx", {folderId: "f1", note: "3章が今回の変更点。"}),
			doc("d3", "旧要件.docx", {folderId: "f1", sortOrder: 1, archived: true})
		]
	};
	const markdown = Manifest.toMarkdown(Manifest.build(project, tree));

	assert.equal(markdown, [
		"# 受注管理の再構築 おしながき",
		"",
		"- **表紙.md** — 最初に読んでください。",
		"",
		"## 要件",
		"",
		"この案件で合意した範囲です。",
		"",
		"- **要件定義.docx** — 3章が今回の変更点。",
		"- **旧要件.docx**(アーカイブ済み)",
		""
	].join("\n").replace(/\n+$/, "\n"));
});

test("説明書きが無い資料は名前だけになる(空の区切りを出さない)", () => {
	const markdown = Manifest.toMarkdown(Manifest.build(project, {
		folders: [], documents: [doc("d", "説明なし.md")]
	}));
	assert.ok(markdown.includes("- **説明なし.md**\n"), markdown);
	assert.ok(!markdown.includes("—"), "区切りの — を出してはいけない");
});

test("入れ子が深くてもMarkdownの見出しは###### で止まる", () => {
	const folders = [];
	let parent = null;
	for (let i = 0; i < 8; i += 1) {
		folders.push(folder(`f${i}`, `第${i}層`, {parentFolderId: parent}));
		parent = `f${i}`;
	}
	const markdown = Manifest.toMarkdown(Manifest.build(project, {folders, documents: []}));
	assert.ok(!markdown.includes("####### "), "Markdownに無い深さの見出しを出してはいけない");
	assert.ok(markdown.includes("###### 第7層"));
});

test("資料が1件も無ければ、その旨を書く", () => {
	const markdown = Manifest.toMarkdown(Manifest.build(project, {folders: [], documents: []}));
	assert.ok(markdown.includes("(資料はまだありません)"));
});

test("文書が見つからない配置でも行は消さない", () => {
	const markdown = Manifest.toMarkdown(Manifest.build(project, {
		folders: [], documents: [doc("missing", null)]
	}));
	assert.ok(markdown.includes("(この資料は見つかりません)"), "黙って消えると、抜けに気づけない");
});

// データが壊れていても、おしながきから資料が消えないこと。
// 消えると「渡した一覧に載っていない資料がある」ことになり、いちばん困る
test("親が見つからないフォルダも、直下として出る", () => {
	const {folders} = Manifest.build(project, {
		folders: [folder("orphan", "親が消えたフォルダ", {parentFolderId: "いない"})],
		documents: [doc("d", "中身.md", {folderId: "orphan"})]
	});
	assert.deepEqual(folders.map((f) => f.name), ["親が消えたフォルダ"]);
	assert.equal(folders[0].documents[0].entryFile, "中身.md");
});

test("フォルダの親子が循環していても止まる", () => {
	const {folders} = Manifest.build(project, {
		folders: [
			folder("a", "A", {parentFolderId: "b"}),
			folder("b", "B", {parentFolderId: "a"})
		],
		documents: []
	});
	// どちらも親が相手で直下が無い。無限に潜らず、単に空で返ればよい
	assert.ok(Array.isArray(folders));
});

// 案件全体ではなく「この章だけ渡したい」ことがある(画面でフォルダ名を押したときもこれ)
test("章を指定すると、その章から下だけを切り出す", () => {
	const tree = {
		folders: [
			folder("f1", "要件", {note: "合意した範囲です。"}),
			folder("f1a", "画面", {parentFolderId: "f1"}),
			folder("f2", "設計")
		],
		documents: [
			doc("d0", "表紙.md"),
			doc("d1", "要件定義.docx", {folderId: "f1"}),
			doc("d2", "画面一覧.xlsx", {folderId: "f1a"}),
			doc("d3", "テーブル定義.md", {folderId: "f2"})
		]
	};
	const scoped = Manifest.build(project, tree, {folderId: "f1"});

	assert.equal(scoped.folderName, "要件");
	assert.equal(scoped.folderNote, "合意した範囲です。");
	// 直下の資料と、その下のフォルダだけ
	assert.deepEqual(scoped.rootDocuments.map((d) => d.entryFile), ["要件定義.docx"]);
	assert.deepEqual(scoped.folders.map((f) => f.name), ["画面"]);
	// 件数はその章から下にあるものだけ(表紙.md と テーブル定義.md は数えない)
	assert.equal(scoped.documentCount, 2);
});

test("章のMarkdownは、どの案件のどの章か分かる見出しになる", () => {
	const tree = {
		folders: [folder("f1", "要件", {note: "合意した範囲です。"})],
		documents: [doc("d1", "要件定義.docx", {folderId: "f1", note: "3章が変更点。"})]
	};
	const markdown = Manifest.toMarkdown(Manifest.build(project, tree, {folderId: "f1"}));
	assert.ok(markdown.startsWith("# 受注管理の再構築 › 要件 おしながき"), markdown);
	assert.ok(markdown.includes("合意した範囲です。"), "章の前書きが冒頭に出る");
	assert.ok(markdown.includes("- **要件定義.docx** — 3章が変更点。"));
});

test("存在しない章を指定したら null(呼び出し元が404にできる)", () => {
	const built = Manifest.build(project, {folders: [], documents: []}, {folderId: "いない"});
	assert.equal(built, null);
});

test("空のツリー・欠けた入力でも落ちない", () => {
	for (const input of [undefined, null, {}, {folders: null, documents: null}]) {
		const manifest = Manifest.build(undefined, input);
		assert.equal(manifest.documentCount, 0);
		assert.ok(typeof Manifest.toMarkdown(manifest) === "string");
	}
});

// ---- 資料を開くリンク ----
// 名前だけ渡すと、受け取った人が自分で探し直すことになる
const linkedTree = {
	folders: [folder("f1", "要件")],
	documents: [
		doc("d1", "表紙.md", {note: "最初に読むもの"}),
		doc("d2", "要件定義.docx", {folderId: "f1", archived: true})
	]
};
const urlOf = (d) => `https://docs.example.com/api/documents/alias/${d.documentId}/viewer`;

test("リンクを渡すと、資料の名前がリンクになる(説明書き・印はその後ろに残る)", () => {
	const markdown = Manifest.toMarkdown(Manifest.build(project, linkedTree), {documentUrl: urlOf});
	assert.ok(markdown.includes("- **[表紙.md](https://docs.example.com/api/documents/alias/d1/viewer)** — 最初に読むもの"), markdown);
	assert.ok(markdown.includes("- **[要件定義.docx](https://docs.example.com/api/documents/alias/d2/viewer)**(アーカイブ済み)"), markdown);
});

test("リンクを渡さなければ、これまでどおりの文面になる", () => {
	const manifest = Manifest.build(project, linkedTree);
	const plain = Manifest.toMarkdown(manifest);
	assert.ok(plain.includes("- **表紙.md** — 最初に読むもの"));
	assert.ok(!plain.includes("]("));
	assert.equal(Manifest.toMarkdown(manifest, {}), plain);
});

test("プロジェクトを開くURLは、見出しのすぐ下に1行で入る", () => {
	const markdown = Manifest.toMarkdown(Manifest.build(project, linkedTree), {projectUrl: "https://docs.example.com/?project=p1"});
	const lines = markdown.split("\n");
	assert.equal(lines[0], "# 受注管理の再構築 おしながき");
	assert.equal(lines[2], "プロジェクトを開く: <https://docs.example.com/?project=p1>");
});

// 何もしないと `[仕様[第1版].md](…)` となり、リンクが途中で切れたり別の場所に付いたりする
test("名前に [ ] や \\ が入っていても、リンクの範囲が壊れない", () => {
	const tree = {folders: [], documents: [doc("d1", "仕様[第1版]\\控え.md")]};
	const markdown = Manifest.toMarkdown(Manifest.build(project, tree), {documentUrl: urlOf});
	assert.ok(markdown.includes("- **[仕様\\[第1版\\]\\\\控え.md](https://docs.example.com/api/documents/alias/d1/viewer)**"), markdown);
});

test("文書が見つからない行と、URLが決まらない資料には、開けないリンクを付けない", () => {
	const tree = {folders: [], documents: [doc("gone", null), doc("d1", "ある.md"), doc("d2", "URLなし.md")]};
	const markdown = Manifest.toMarkdown(Manifest.build(project, tree), {documentUrl: (d) => (d.documentId === "d1" ? urlOf(d) : null)});
	assert.ok(markdown.includes("- **(この資料は見つかりません)**"), markdown);
	assert.ok(markdown.includes("- **[ある.md]("), markdown);
	assert.ok(markdown.includes("- **URLなし.md**"), markdown);
});

// ---- フォルダと資料を混ぜた並び(README をフォルダより上に置く) ----
// 同じ親の中のフォルダと資料は 1 本の並び順を持つ(lib/projects.js)。おしながきもツリーと同じ順になること
const mixedTree = {
	folders: [
		folder("f1", "要件", {sortOrder: 1}),
		folder("f2", "設計", {sortOrder: 3}),
		folder("f1a", "画面", {parentFolderId: "f1", sortOrder: 0})
	],
	documents: [
		doc("readme", "README.md", {sortOrder: 0, note: "最初に読む"}),
		doc("memo", "議事メモ.md", {sortOrder: 2}),
		doc("tail", "付録.md", {sortOrder: 4}),
		doc("in1", "要件の前書き.md", {folderId: "f1", sortOrder: 1}),
		doc("in2", "画面一覧.xlsx", {folderId: "f1a", sortOrder: 0})
	]
};

test("items は、資料とフォルダを混ぜた並び順を表す", () => {
	const manifest = Manifest.build(project, mixedTree);
	assert.deepEqual(manifest.items, [
		{type: "document", documentId: "readme"},
		{type: "folder", id: "f1"},
		{type: "document", documentId: "memo"},
		{type: "folder", id: "f2"},
		{type: "document", documentId: "tail"}
	]);
	// 章の中も同じ規則(フォルダ 画面 が 0、資料 前書き が 1)
	assert.deepEqual(manifest.folders[0].items, [{type: "folder", id: "f1a"}, {type: "document", documentId: "in1"}]);
	// これまでの項目は種類ごとのまま残る(混ぜた順を知らない使い手が壊れない)
	assert.deepEqual(manifest.rootDocuments.map((d) => d.documentId), ["readme", "memo", "tail"]);
	assert.deepEqual(manifest.folders.map((f) => f.id), ["f1", "f2"]);
});

test("並び順の番号が同じなら、フォルダが先(並び順を 1 本にする前のデータと同じ見た目)", () => {
	const manifest = Manifest.build(project, {
		folders: [folder("f1", "要件", {sortOrder: 0})],
		documents: [doc("d1", "表紙.md", {sortOrder: 0})]
	});
	assert.deepEqual(manifest.items.map((i) => i.type), ["folder", "document"]);
});

test("flattenDocuments は読む順に 1 列にし、入っているフォルダの並びも付ける", () => {
	const flat = Manifest.flattenDocuments(Manifest.build(project, mixedTree));
	assert.deepEqual(flat.map((p) => p.doc.documentId), ["readme", "in2", "in1", "memo", "tail"]);
	assert.deepEqual(flat.map((p) => p.chain.map((f) => f.name).join("/")), ["", "要件/画面", "要件", "", ""]);
});

test("items の無い古い形でも、資料 → フォルダの順で読める", () => {
	const legacy = {
		rootDocuments: [doc("d1", "表紙.md")],
		folders: [{id: "f1", name: "要件", depth: 1, documents: [doc("d2", "要件.md", {folderId: "f1"})], folders: []}]
	};
	assert.deepEqual(Manifest.flattenDocuments(legacy).map((p) => p.doc.documentId), ["d1", "d2"]);
});

test("Markdown: フォルダの後ろに来た資料は「(親 の続き)」の見出しの下に入る", () => {
	const markdown = Manifest.toMarkdown(Manifest.build(project, mixedTree));
	assert.equal(markdown, [
		"# 受注管理の再構築 おしながき",
		"",
		"- **README.md** — 最初に読む",
		"",
		"## 要件",
		"",
		"### 画面",
		"",
		"- **画面一覧.xlsx**",
		"",
		"### (要件 の続き)",
		"",
		"- **要件の前書き.md**",
		"",
		"## (受注管理の再構築 の続き)",
		"",
		"- **議事メモ.md**",
		"",
		"## 設計",
		"",
		"## (受注管理の再構築 の続き)",
		"",
		"- **付録.md**",
		""
	].join("\n"));
});

test("Markdown: 章を切り出したときの続きの見出しは、その章の名前になる", () => {
	const markdown = Manifest.toMarkdown(Manifest.build(project, mixedTree, {folderId: "f1"}));
	assert.ok(markdown.includes("## 画面\n"), markdown);
	assert.ok(markdown.includes("## (要件 の続き)\n\n- **要件の前書き.md**"), markdown);
});

/*!
 * project-manifest.js : プロジェクトの「おしながき」の組み立て
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * ツリー(フォルダ＋文書の配置)を、人が読む順番に並べ直したものを「おしながき」と呼んでいる。
 * フォルダが章の見出しになり、その下に資料が並び、それぞれに説明書きが付く。
 *
 * 画面とMarkdownの持ち出しで**同じ並び**になっている必要があるため、並べる処理はここ1か所に
 * 置き、画面もMarkdownもこの結果を描くだけにする(片方だけ直して食い違う、を防ぐ)。
 *
 * なお資料の説明書きは文書そのものではなく「プロジェクトへの紐づけ」に付く。1つの文書は
 * 複数のプロジェクトに登録できるので、案件ごとに位置づけが違ってよい(docs/project-manifest.md)。
 */

/**
 * ツリーを、読む順に並べたおしながきに組み直す。
 *
 * 並びの規則: ツリーと同じ順。同じ親の中では、フォルダと資料を 1 本の並び順で混ぜて並べる
 * (lib/projects.js の「並び順」。README のような「先に読む資料」をフォルダより上に置ける)。
 * 入れ子のフォルダは、その中に続く。
 *
 * 返す形: 階層ごとに `items`(混ぜた並び。[{type: "document", documentId} | {type: "folder", id}])を持つ。
 * 中身は同じ階層の `documents`(直下は `rootDocuments`)と `folders` にあり、`items` はその順番だけを指す
 * (入れ子のフォルダを二重に持たないため)。`documents`・`folders` は、それぞれの種類の中での順に並ぶ
 * (`items` より前からある項目で、混ぜた順を知らない使い手のために残している)。
 *
 * `folderId` を渡すと、**その章から下だけ**を切り出す。案件全体ではなく
 * 「この章の資料だけ渡したい」ことがあるため(画面でフォルダ名を押したときもこれを使う)。
 *
 * @param {{name: string}} project
 * @param {{folders: object[], documents: object[]}} tree
 * @param {{folderId?: ?string}} [options]
 * @returns {{projectName: string, folderId: ?string, folderName: ?string, folderNote: ?string,
 *            rootDocuments: object[], folders: object[], documentCount: number}}
 */
module.exports.build = (project, tree, options = {}) => {
	const folders = tree?.folders ?? [];
	const documents = tree?.documents ?? [];

	// フォルダIDごとに資料を仕分ける。並び順はツリー取得時点で付いている
	const byFolder = new Map();
	for (const doc of documents) {
		const key = doc.folderId ?? null;
		if (!byFolder.has(key)) byFolder.set(key, []);
		byFolder.get(key).push(doc);
	}
	for (const list of byFolder.values()) list.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));

	// 親子をたどって入れ子に組む。親が見つからないフォルダ(データの壊れ)は捨てずに
	// 直下として扱う ― 中の資料がおしながきから消えるより、位置がずれる方がまだよい
	const childrenOf = new Map();
	const known = new Set(folders.map((f) => f.id));
	for (const folder of folders) {
		const parent = folder.parentFolderId != null && known.has(folder.parentFolderId) ? folder.parentFolderId : null;
		if (!childrenOf.has(parent)) childrenOf.set(parent, []);
		childrenOf.get(parent).push(folder);
	}
	// 並び順はここで確定させる。呼び出し元(SQL)の順に頼ると、取得経路が増えたときに崩れる
	for (const list of childrenOf.values()) list.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));

	// 同じ階層の資料とフォルダを、混ぜた並び(ツリーと同じ順)にする。番号が同じならフォルダが先
	const itemsOf = (docs, subfolders) => [
		...docs.map((doc) => ({type: "document", documentId: doc.documentId, sortOrder: doc.sortOrder ?? 0, at: doc.addedAt ?? ""})),
		...subfolders.map((folder) => ({type: "folder", id: folder.id, sortOrder: folder.sortOrder ?? 0, at: folder.createdAt ?? ""}))
	].sort((a, b) => (a.sortOrder - b.sortOrder)
		|| ((a.type === "folder" ? 0 : 1) - (b.type === "folder" ? 0 : 1))
		|| String(a.at).localeCompare(String(b.at)))
		.map((item) => (item.type === "document" ? {type: "document", documentId: item.documentId} : {type: "folder", id: item.id}));

	const seen = new Set();
	const buildFolders = (parentId, depth) => (childrenOf.get(parentId) ?? []).flatMap((folder) => {
		// 万一の循環で無限に潜らないようにする
		if (seen.has(folder.id)) return [];
		seen.add(folder.id);
		const folderDocuments = byFolder.get(folder.id) ?? [];
		const subfolders = buildFolders(folder.id, depth + 1);
		return [{
			id: folder.id,
			name: folder.name,
			note: folder.note ?? null,
			depth,
			sortOrder: folder.sortOrder ?? 0,
			createdAt: folder.createdAt ?? null,
			documents: folderDocuments,
			folders: subfolders,
			items: itemsOf(folderDocuments, subfolders)
		}];
	});

	// 章を指定された場合は、その章の直下の資料と、その下のフォルダだけを返す
	const scopeId = options.folderId ?? null;
	const scope = scopeId == null ? null : folders.find((f) => f.id === scopeId);
	if (scopeId != null && scope == null) return null;

	const rootDocuments = scope == null ? (byFolder.get(null) ?? []) : (byFolder.get(scope.id) ?? []);
	const childFolders = buildFolders(scope == null ? null : scope.id, 1);

	// 件数はその章から下にあるものだけを数える(「この章には何件あるか」を答えるため)
	const countIn = (list) => list.reduce((sum, f) => sum + f.documents.length + countIn(f.folders), 0);

	return {
		projectName: project?.name ?? "",
		folderId: scope?.id ?? null,
		folderName: scope?.name ?? null,
		folderNote: scope?.note ?? null,
		rootDocuments,
		folders: childFolders,
		items: itemsOf(rootDocuments, childFolders),
		documentCount: scope == null ? documents.length : rootDocuments.length + countIn(childFolders)
	};
};

/**
 * 階層ごとの混ぜた並び(items)を、中身(資料・フォルダ)に置き換えて返す。
 * 描く側はこれを順に読めばよい([{type: "document", doc} | {type: "folder", folder}])
 * @param {{items?: object[], documents?: object[], rootDocuments?: object[], folders: object[]}} level build() の結果か、その中のフォルダ
 */
const resolveItems = (level) => {
	const docs = level.rootDocuments ?? level.documents ?? [];
	const docById = new Map(docs.map((doc) => [doc.documentId, doc]));
	const folderById = new Map((level.folders ?? []).map((folder) => [folder.id, folder]));
	// items が無い(古い形の)ときは、資料 → フォルダの順
	const items = level.items ?? [...docs.map((doc) => ({type: "document", documentId: doc.documentId})), ...(level.folders ?? []).map((folder) => ({type: "folder", id: folder.id}))];
	return items.flatMap((item) => {
		if (item.type === "document" && docById.has(item.documentId)) return [{type: "document", doc: docById.get(item.documentId)}];
		if (item.type === "folder" && folderById.has(item.id)) return [{type: "folder", folder: folderById.get(item.id)}];
		return [];
	});
};
module.exports.resolveItems = resolveItems;

/**
 * おしながきの資料を、読む順(ツリーと同じ順)に 1 列にする。chain はその資料が入っているフォルダ(上から順)。
 * Miro への書き出しや、Markdown のリンク作りが使う
 * @returns {{doc: object, chain: object[]}[]}
 */
module.exports.flattenDocuments = (manifest) => {
	const out = [];
	const walk = (level, chain) => {
		for (const entry of resolveItems(level)) {
			if (entry.type === "document") out.push({doc: entry.doc, chain});
			else walk(entry.folder, [...chain, entry.folder]);
		}
	};
	walk(manifest, []);
	return out;
};

/** 資料1件の表示名。文書が見つからない場合でも行は消さず、そうと分かるようにする */
const displayName = (doc) => doc.entryFile ?? "(この資料は見つかりません)";

/** Markdownのリンクの文字として安全にする(名前に [ や ] が入っていても、リンクが途中で切れないように) */
const escapeLinkText = (text) => String(text).replace(/[\\\[\]]/g, "\\$&");

const documentLine = (doc, documentUrl) => {
	const name = displayName(doc);
	const marks = [];
	if (doc.archived) marks.push("アーカイブ済み");
	const suffix = marks.length > 0 ? `(${marks.join("・")})` : "";
	const note = doc.note != null ? ` — ${doc.note}` : "";
	// 文書が見つからない行(entryFile が無い)には、開けないリンクを付けない
	const url = documentUrl != null && doc.entryFile != null ? documentUrl(doc) : null;
	return url != null
		? `- **[${escapeLinkText(name)}](${url})**${suffix}${note}`
		: `- **${name}**${suffix}${note}`;
};

/**
 * おしながきをMarkdownにする。議事録やメールにそのまま貼れることを狙った形。
 *
 * リンクを渡すと、受け取った人が**名前を頼りに探し直さなくても、そこから開ける**ようになる。
 * URLの組み立て(どのホストで公開しているか、どのAliasか)はここでは知らないので、呼び出し側から受け取る。
 *
 * @param {object} manifest build() の結果
 * @param {object} [links]
 * @param {string} [links.projectUrl] このプロジェクトを開くURL(見出しの下に1行で出す)
 * @param {function(object): (string|null)} [links.documentUrl] 資料1件のURLを返す関数
 */
module.exports.toMarkdown = (manifest, links = {}) => {
	const documentUrl = typeof links.documentUrl === "function" ? links.documentUrl : null;
	// 章だけを切り出した場合は、どの案件のどの章かが分かる見出しにする
	const title = manifest.folderName != null
		? `${manifest.projectName} › ${manifest.folderName} おしながき`
		: `${manifest.projectName} おしながき`;
	const lines = [`# ${title}`, ""];
	if (links.projectUrl != null) lines.push(`プロジェクトを開く: <${links.projectUrl}>`, "");
	if (manifest.folderNote != null) lines.push(manifest.folderNote, "");

	// 見出しの深さは入れ子に合わせる。深すぎる場合はMarkdownの最下位(######)で止める
	const heading = (depth, text) => `${"#".repeat(Math.min(depth, 6))} ${text}`;

	// 階層の中身をツリーと同じ順に書く。フォルダの後ろに来た資料は、そのままだと直前のフォルダの
	// 見出しの下に入って見えるため、「(親 の続き)」の見出しを挟んで親の資料だと分かるようにする
	const walk = (level, childDepth, parentName) => {
		let afterFolder = false;
		let inList = false;
		const closeList = () => {
			if (inList) lines.push("");
			inList = false;
		};
		for (const entry of resolveItems(level)) {
			if (entry.type === "document") {
				if (afterFolder && !inList) lines.push(heading(childDepth, `(${parentName} の続き)`), "");
				lines.push(documentLine(entry.doc, documentUrl));
				inList = true;
				continue;
			}
			closeList();
			const folder = entry.folder;
			lines.push(heading(folder.depth + 1, folder.name), "");
			if (folder.note != null) lines.push(folder.note, "");
			walk(folder, folder.depth + 2, folder.name);
			afterFolder = true;
		}
		closeList();
	};
	walk(manifest, 2, manifest.folderName ?? manifest.projectName);

	if (manifest.documentCount === 0) lines.push("(資料はまだありません)", "");

	// 末尾の空行が続かないようにしてから改行で閉じる
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return `${lines.join("\n")}\n`;
};

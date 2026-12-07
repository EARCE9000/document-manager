/*!
 * projects.js : プロジェクト(資料をフォルダ階層で整理する単位)の管理
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * 1文書は複数のプロジェクトに登録できるが、1プロジェクト内では1箇所
 * (あるフォルダ、またはNULL=プロジェクト直下)にしか置けない。
 *
 * ---- 並び順 ----
 * 同じ親(フォルダ、またはプロジェクト直下)の中では、フォルダ(project_folders.sort_order)と
 * 文書(project_documents.sort_order)を**1 本の通し番号**で並べる。フォルダと文書を混ぜて並べられる
 * (「このフォルダを読む前に読む資料」を、フォルダより上に置くため)。番号が同じときはフォルダを先にする。
 * 以前はフォルダと文書で別々に 0 から数えていたので、起動時に一度だけ「フォルダ → 文書」の順で
 * 付け直す(normalizeSiblingOrders。見た目は変わらない)。
 */

const path = require("path");
const crypto = require("crypto");
const logger = require("./logger.js")(path.basename(__filename));
const ds = require("./datastore.js");

const PROJECT_COLUMNS = "id, name, created_by, created_at, sort_order, archived_by, archived_at, locked, description";
const SQL_LIST_PROJECTS = `SELECT ${PROJECT_COLUMNS} FROM projects WHERE archived_at IS NULL ORDER BY sort_order ASC, created_at ASC`;
const SQL_LIST_ARCHIVED_PROJECTS = `SELECT ${PROJECT_COLUMNS} FROM projects WHERE archived_at IS NOT NULL ORDER BY archived_at DESC`;
const SQL_GET_PROJECT = `SELECT ${PROJECT_COLUMNS} FROM projects WHERE id = ?`;
const SQL_INSERT_PROJECT = `
	INSERT INTO projects (id, name, created_by, created_at, sort_order, description)
	VALUES (@id, @name, @created_by, @created_at, @sort_order, @description)
`;
const SQL_UPDATE_PROJECT_NAME = `UPDATE projects SET name = ? WHERE id = ?`;
const SQL_UPDATE_PROJECT_DESCRIPTION = `UPDATE projects SET description = ? WHERE id = ?`;
// 説明の長さの上限(画面・API の応答すべてに載るため)
const DESCRIPTION_MAX_CHARS = 2000;
module.exports.DESCRIPTION_MAX_CHARS = DESCRIPTION_MAX_CHARS;
/** 説明をそろえる。空・空白だけは「説明なし」(null)。長すぎるものは断る */
const normalizeDescription = (value) => {
	if (value == null) return null;
	const text = String(value).replace(/\r\n?/g, "\n").trim();
	if (text === "") return null;
	if (text.length > DESCRIPTION_MAX_CHARS) throw new Error(`description is too long (max ${DESCRIPTION_MAX_CHARS})`);
	return text;
};
const SQL_ARCHIVE_PROJECT = `UPDATE projects SET archived_by = ?, archived_at = ? WHERE id = ? AND archived_at IS NULL`;
const SQL_RESTORE_PROJECT = `UPDATE projects SET archived_by = NULL, archived_at = NULL WHERE id = ? AND archived_at IS NOT NULL`;
const SQL_UPDATE_PROJECT_LOCKED = `UPDATE projects SET locked = ? WHERE id = ?`;
const SQL_DELETE_PROJECT = `DELETE FROM projects WHERE id = ?`;
const SQL_DELETE_FOLDERS_BY_PROJECT = `DELETE FROM project_folders WHERE project_id = ?`;
const SQL_DELETE_WORK_GUIDE = `DELETE FROM work_guides WHERE scope = ?`;
const SQL_DELETE_DOCUMENTS_BY_PROJECT = `DELETE FROM project_documents WHERE project_id = ?`;
const SQL_MAX_PROJECT_SORT_ORDER = `SELECT MAX(sort_order) AS "maxOrder" FROM projects`;

const SQL_LIST_FOLDERS_BY_PROJECT = `
	SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note
	FROM project_folders WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC
`;
const SQL_GET_FOLDER = `SELECT id, project_id, parent_folder_id, name, note FROM project_folders WHERE id = ? AND project_id = ?`;
const SQL_INSERT_FOLDER = `
	INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
	VALUES (@id, @project_id, @parent_folder_id, @name, @sort_order, @created_by, @created_at)
`;
const SQL_UPDATE_FOLDER_NAME = `UPDATE project_folders SET name = ? WHERE id = ? AND project_id = ?`;
const SQL_UPDATE_FOLDER_NOTE = `UPDATE project_folders SET note = ? WHERE id = ? AND project_id = ?`;
const SQL_UPDATE_FOLDER_SORT_ORDER = `UPDATE project_folders SET sort_order = ? WHERE id = ? AND project_id = ?`;
const SQL_DELETE_FOLDER = `DELETE FROM project_folders WHERE id = ? AND project_id = ?`;
const SQL_COUNT_SUBFOLDERS = `SELECT COUNT(*) AS c FROM project_folders WHERE parent_folder_id = ?`;
const SQL_COUNT_DOCUMENTS_IN_FOLDER = `SELECT COUNT(*) AS c FROM project_documents WHERE project_id = ? AND folder_id = ?`;

// documentsとLEFT JOINしてプレビューに必要な情報も一緒に返す。文書がアーカイブ(論理削除)されて
// いても、ツリー側でファイル名の表示だけでなくプレビュー表示までできるようにするため
// (document_idしか持たないと、通常の文書一覧APIにはアーカイブ済み文書が含まれないため解決できない)
const SQL_LIST_DOCUMENTS_BY_PROJECT = `
	SELECT pd.project_id AS project_id, pd.document_id AS document_id, pd.folder_id AS folder_id,
		pd.sort_order AS sort_order, pd.added_by AS added_by, pd.added_at AS added_at, pd.note AS note,
		d.entry_file AS entry_file, d.preview_file AS preview_file, d.memo AS memo,
		d.uploaded_by AS uploaded_by, d.uploaded_at AS uploaded_at, d.deleted_at AS deleted_at
	FROM project_documents pd
	LEFT JOIN documents d ON d.id = pd.document_id
	WHERE pd.project_id = ? ORDER BY pd.folder_id ASC, pd.sort_order ASC
`;
const SQL_GET_PLACEMENT = `SELECT project_id, document_id, folder_id, sort_order FROM project_documents WHERE project_id = ? AND document_id = ?`;
const SQL_UPSERT_PLACEMENT = `
	INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
	VALUES (@project_id, @document_id, @folder_id, @sort_order, @added_by, @added_at)
	ON CONFLICT(project_id, document_id) DO UPDATE SET folder_id = excluded.folder_id, sort_order = excluded.sort_order
`;
const SQL_DELETE_PLACEMENT = `DELETE FROM project_documents WHERE project_id = ? AND document_id = ?`;
const SQL_LIST_PLACEMENTS_BY_DOCUMENT = `SELECT project_id FROM project_documents WHERE document_id = ?`;
const SQL_TRANSFER_PLACEMENT = `UPDATE project_documents SET document_id = ? WHERE project_id = ? AND document_id = ?`;
const SQL_UPDATE_DOCUMENT_SORT_ORDER = `UPDATE project_documents SET sort_order = ? WHERE project_id = ? AND document_id = ?`;
// 同じ親の中のフォルダと文書(並び順を 1 本にするため、両方を取る)。
// 親が NULL(プロジェクト直下)か否かで分ける(SQLite の `col IS ?` は Postgres では構文エラーになるため、IS NULL / = ? に分けて両DB可搬にする)
const SQL_SIBLING_FOLDERS_ROOT = `SELECT id, sort_order, created_at FROM project_folders WHERE project_id = ? AND parent_folder_id IS NULL`;
const SQL_SIBLING_FOLDERS_CHILD = `SELECT id, sort_order, created_at FROM project_folders WHERE project_id = ? AND parent_folder_id = ?`;
const SQL_SIBLING_DOCUMENTS_ROOT = `SELECT document_id AS id, sort_order, added_at AS created_at FROM project_documents WHERE project_id = ? AND folder_id IS NULL`;
const SQL_SIBLING_DOCUMENTS_FOLDER = `SELECT document_id AS id, sort_order, added_at AS created_at FROM project_documents WHERE project_id = ? AND folder_id = ?`;
const SQL_ALL_FOLDER_PARENTS = `SELECT DISTINCT project_id, parent_folder_id AS parent_id FROM project_folders`;
const SQL_ALL_DOCUMENT_PARENTS = `SELECT DISTINCT project_id, folder_id AS parent_id FROM project_documents`;
const SQL_UPDATE_DOCUMENT_NOTE = `UPDATE project_documents SET note = ? WHERE project_id = ? AND document_id = ?`;

// おしながきの説明書きの上限。1件ずつがツリー取得の応答すべてに載るため、長文は持たせない
// (長い説明は文書そのもののメモ側に書く)
const NOTE_MAX_CHARS = Number(process.env.PROJECT_NOTE_MAX_CHARS || 500);
module.exports.NOTE_MAX_CHARS = NOTE_MAX_CHARS;

// 空文字は「説明なし」としてNULLに寄せる(空文字とNULLが混ざると表示側で場合分けが増える)
const normalizeNote = (value) => {
	if (value == null) return null;
	const trimmed = String(value).trim();
	if (trimmed === "") return null;
	return trimmed.slice(0, NOTE_MAX_CHARS);
};

const toProjectResponse = (row) => ({
	id: row.id,
	name: row.name,
	createdBy: row.created_by,
	createdAt: row.created_at,
	sortOrder: row.sort_order,
	archivedBy: row.archived_by,
	archivedAt: row.archived_at,
	locked: row.locked === 1,
	description: row.description ?? null
});

const toFolderResponse = (row) => ({
	id: row.id,
	projectId: row.project_id,
	parentFolderId: row.parent_folder_id,
	name: row.name,
	sortOrder: row.sort_order,
	createdBy: row.created_by,
	createdAt: row.created_at,
	note: row.note ?? null
});

const toDocumentPlacementResponse = (row) => ({
	documentId: row.document_id,
	folderId: row.folder_id,
	sortOrder: row.sort_order,
	addedBy: row.added_by,
	addedAt: row.added_at,
	// この資料が「このプロジェクトでは」どういう位置づけかの説明(おしながき用)。
	// 1つの文書は複数のプロジェクトに登録できるため、文書側のメモとは別に持つ
	note: row.note ?? null,
	entryFile: row.entry_file ?? null,
	previewFile: row.preview_file ?? null,
	memo: row.memo ?? null,
	uploadedBy: row.uploaded_by ?? null,
	modified: row.uploaded_at ?? null,
	archived: row.deleted_at != null
});

// ---------------------------------------------------------------- 同じ親の中の並び順(フォルダと文書を 1 本で)

/** 並べる順の比べ方。番号 → (同じなら)フォルダが先 → 作った・置いた順 */
const compareSiblings = (a, b) => (a.sortOrder - b.sortOrder)
	|| ((a.type === "folder" ? 0 : 1) - (b.type === "folder" ? 0 : 1))
	|| String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""));

/**
 * 同じ親の中のフォルダと文書を、いまの並び順で返す([{type: "folder"|"document", id, sortOrder, createdAt}])
 * @param {object} db ds か、トランザクションの tx
 */
const loadSiblings = async (db, projectId, parentFolderId) => {
	const folders = parentFolderId == null
		? await db.all(SQL_SIBLING_FOLDERS_ROOT, [projectId])
		: await db.all(SQL_SIBLING_FOLDERS_CHILD, [projectId, parentFolderId]);
	const documents = parentFolderId == null
		? await db.all(SQL_SIBLING_DOCUMENTS_ROOT, [projectId])
		: await db.all(SQL_SIBLING_DOCUMENTS_FOLDER, [projectId, parentFolderId]);
	return [
		...folders.map((row) => ({type: "folder", id: row.id, sortOrder: Number(row.sort_order ?? 0), createdAt: row.created_at})),
		...documents.map((row) => ({type: "document", id: row.id, sortOrder: Number(row.sort_order ?? 0), createdAt: row.created_at}))
	].sort(compareSiblings);
};

/** 渡した順に 0 から番号を付け直す(変わったものだけ書く) */
const writeSiblingOrder = async (tx, projectId, list) => {
	for (let index = 0; index < list.length; index++) {
		const item = list[index];
		if (item.sortOrder === index) continue;
		if (item.type === "folder") await tx.run(SQL_UPDATE_FOLDER_SORT_ORDER, [index, item.id, projectId]);
		else await tx.run(SQL_UPDATE_DOCUMENT_SORT_ORDER, [index, projectId, item.id]);
	}
};

/** 同じ親の中で、次に足す物の番号(フォルダと文書の両方の後ろ) */
const nextSiblingOrder = async (projectId, parentFolderId) => {
	const siblings = await loadSiblings(ds, projectId, parentFolderId);
	return siblings.reduce((max, item) => Math.max(max, item.sortOrder), -1) + 1;
};

const NORMALIZED_KEY = "projects.siblingOrder.unified";

/**
 * 以前のデータ(フォルダと文書で別々に 0 から数えていた)を、1 本の通し番号に付け直す。起動時に呼ぶ。
 * 親ごとに「フォルダ(いまの順)→ 文書(いまの順)」の順で番号を付けるので、ツリーの見た目は変わらない。
 * 一度済ませたら app_settings に印を付け、二度目からは何もしない(利用者が混ぜて並べた順を崩さないため)。
 * @returns {Promise<boolean>} 付け直したら true
 */
module.exports.normalizeSiblingOrders = async () => {
	const AppSettings = require("./app-settings.js");
	if ((await AppSettings.getValue(NORMALIZED_KEY))?.value === "1") return false;
	await ds.transaction(async (tx) => {
		const parents = new Map();
		for (const row of [...await tx.all(SQL_ALL_FOLDER_PARENTS), ...await tx.all(SQL_ALL_DOCUMENT_PARENTS)]) {
			parents.set(`${row.project_id}\u0000${row.parent_id ?? ""}`, {projectId: row.project_id, parentId: row.parent_id ?? null});
		}
		for (const {projectId, parentId} of parents.values()) {
			const siblings = await loadSiblings(tx, projectId, parentId);
			const byType = (type) => siblings.filter((item) => item.type === type);
			await writeSiblingOrder(tx, projectId, [...byType("folder"), ...byType("document")]);
		}
	});
	await AppSettings.setValue(NORMALIZED_KEY, "1", "system");
	logger.info("project sibling orders normalized (folders and documents share one order)");
	return true;
};

module.exports.listProjects = async () => (await ds.all(SQL_LIST_PROJECTS)).map(toProjectResponse);
module.exports.listArchivedProjects = async () => (await ds.all(SQL_LIST_ARCHIVED_PROJECTS)).map(toProjectResponse);

module.exports.getProject = async (id) => {
	const row = await ds.get(SQL_GET_PROJECT, [id]);
	return row ? toProjectResponse(row) : null;
};

// プロジェクトをアーカイブする(論理的な非表示化。フォルダ構成・登録情報はそのまま保持され、
// 「元に戻す」で復元できる。完全削除はdeleteProjectで行う別操作)
module.exports.archiveProject = async (id, archivedBy) => {
	const result = await ds.run(SQL_ARCHIVE_PROJECT, [archivedBy, new Date().toISOString(), id]);
	return result.changes > 0;
};

module.exports.restoreProject = async (id) => {
	const result = await ds.run(SQL_RESTORE_PROJECT, [id]);
	return result.changes > 0;
};

/**
 * プロジェクトの施錠/解錠を切り替える。全利用者で共有される状態で、排他制御ではない
 * (解錠中は書き込み権限を持つ誰でも編集できる)。タイムアウトによる自動施錠はせず、
 * 明示的にlockされるまで解錠状態を維持する
 */
module.exports.setProjectLocked = async (id, locked) => {
	const result = await ds.run(SQL_UPDATE_PROJECT_LOCKED, [locked ? 1 : 0, id]);
	return result.changes > 0;
};

module.exports.createProject = async (name, createdBy, {description = null} = {}) => {
	const trimmed = String(name || "").trim();
	if (trimmed === "") {
		throw new Error("project name is required");
	}
	const normalizedDescription = normalizeDescription(description);
	const id = crypto.randomUUID();
	const maxRow = await ds.get(SQL_MAX_PROJECT_SORT_ORDER);
	const nextOrder = (maxRow.maxOrder ?? -1) + 1;
	await ds.run(SQL_INSERT_PROJECT, {
		id,
		name: trimmed,
		created_by: createdBy,
		created_at: new Date().toISOString(),
		sort_order: nextOrder,
		description: normalizedDescription
	});
	return module.exports.getProject(id);
};

/** プロジェクトの説明を変える(空文字・空白だけで消す)。対象が無ければ false */
module.exports.updateProjectDescription = async (id, description) => {
	const result = await ds.run(SQL_UPDATE_PROJECT_DESCRIPTION, [normalizeDescription(description), id]);
	return result.changes > 0;
};

module.exports.renameProject = async (id, name) => {
	const trimmed = String(name || "").trim();
	if (trimmed === "") {
		throw new Error("project name is required");
	}
	const result = await ds.run(SQL_UPDATE_PROJECT_NAME, [trimmed, id]);
	return result.changes > 0;
};

// プロジェクトを削除する(フォルダ・登録もまとめて削除するが、文書自体は消えない)
module.exports.deleteProject = async (id) => {
	try {
		return await ds.transaction(async (tx) => {
			await tx.run(SQL_DELETE_DOCUMENTS_BY_PROJECT, [id]);
			await tx.run(SQL_DELETE_FOLDERS_BY_PROJECT, [id]);
			// そのプロジェクトの作業の手引き(lib/work-guides.js)も消す。残すと、同じIDが二度と使われないので誰にも読まれない
			await tx.run(SQL_DELETE_WORK_GUIDE, [id]);
			const result = await tx.run(SQL_DELETE_PROJECT, [id]);
			return result.changes > 0;
		});
	} catch (err) {
		logger.error(err, "::deleteProject");
		throw err;
	}
};

/**
 * プロジェクトのツリー(フォルダ一覧 + 文書の配置一覧)を返す。
 * 文書自体のメタ情報(ファイル名等)は含まない(呼び出し側で /api/documents の結果と
 * documentIdを突き合わせる想定)
 */
module.exports.getProjectTree = async (projectId) => ({
	folders: (await ds.all(SQL_LIST_FOLDERS_BY_PROJECT, [projectId])).map(toFolderResponse),
	documents: (await ds.all(SQL_LIST_DOCUMENTS_BY_PROJECT, [projectId])).map(toDocumentPlacementResponse)
});

/**
 * 資料の説明書きを更新する。空文字・空白のみは「説明なし」として消す。
 * @returns {boolean} 対象の紐づけが無ければ false
 */
module.exports.updateDocumentNote = async (projectId, documentId, note) => {
	if ((await ds.get(SQL_GET_PLACEMENT, [projectId, documentId])) == null) return false;
	await ds.run(SQL_UPDATE_DOCUMENT_NOTE, [normalizeNote(note), projectId, documentId]);
	return true;
};

/** フォルダ(おしながきでは章の見出しになる)の説明書きを更新する */
module.exports.updateFolderNote = async (projectId, folderId, note) => {
	if ((await ds.get(SQL_GET_FOLDER, [folderId, projectId])) == null) return false;
	await ds.run(SQL_UPDATE_FOLDER_NOTE, [normalizeNote(note), folderId, projectId]);
	return true;
};

module.exports.createFolder = async (projectId, name, parentFolderId, createdBy) => {
	const trimmed = String(name || "").trim();
	if (trimmed === "") {
		throw new Error("folder name is required");
	}
	if (parentFolderId != null && (await ds.get(SQL_GET_FOLDER, [parentFolderId, projectId])) == null) {
		throw new Error("parent folder not found");
	}
	const id = crypto.randomUUID();
	// 同じ親の中のいちばん後ろ(文書も含めた通し番号。上の「並び順」)
	const nextOrder = await nextSiblingOrder(projectId, parentFolderId ?? null);
	await ds.run(SQL_INSERT_FOLDER, {
		id,
		project_id: projectId,
		parent_folder_id: parentFolderId ?? null,
		name: trimmed,
		sort_order: nextOrder,
		created_by: createdBy,
		created_at: new Date().toISOString()
	});
	return toFolderResponse(await ds.get(SQL_GET_FOLDER, [id, projectId]));
};

module.exports.renameFolder = async (projectId, folderId, name) => {
	const trimmed = String(name || "").trim();
	if (trimmed === "") {
		throw new Error("folder name is required");
	}
	const result = await ds.run(SQL_UPDATE_FOLDER_NAME, [trimmed, folderId, projectId]);
	return result.changes > 0;
};

/**
 * フォルダを削除する。サブフォルダまたは文書が入っている場合は削除できない
 * (誤操作防止。まず中身を空にしてもらう)
 * 戻り値: "deleted" | "not_found" | "not_empty"
 */
module.exports.deleteFolder = async (projectId, folderId) => {
	if ((await ds.get(SQL_GET_FOLDER, [folderId, projectId])) == null) {
		return "not_found";
	}
	const subfolders = await ds.get(SQL_COUNT_SUBFOLDERS, [folderId]);
	const documents = await ds.get(SQL_COUNT_DOCUMENTS_IN_FOLDER, [projectId, folderId]);
	if (subfolders.c > 0 || documents.c > 0) {
		return "not_empty";
	}
	await ds.run(SQL_DELETE_FOLDER, [folderId, projectId]);
	return "deleted";
};

/**
 * 文書をプロジェクトの指定フォルダ(またはプロジェクト直下 = folderId未指定)へ登録/移動する。
 * 既に別の場所にあった場合は移動として扱う(project_id+document_idがPRIMARY KEYのため)。
 * 並び順は移動先の末尾に追加する
 */
module.exports.placeDocument = async (projectId, documentId, folderId, addedBy) => {
	if (folderId != null && (await ds.get(SQL_GET_FOLDER, [folderId, projectId])) == null) {
		throw new Error("folder not found");
	}
	// 移動先のいちばん後ろ(フォルダも含めた通し番号。上の「並び順」)
	const nextOrder = await nextSiblingOrder(projectId, folderId ?? null);
	await ds.run(SQL_UPSERT_PLACEMENT, {
		project_id: projectId,
		document_id: documentId,
		folder_id: folderId ?? null,
		sort_order: nextOrder,
		added_by: addedBy,
		added_at: new Date().toISOString()
	});
	return toDocumentPlacementResponse(await ds.get(SQL_GET_PLACEMENT, [projectId, documentId]));
};

/**
 * 旧版文書のプロジェクト登録(フォルダ・並び順)を、そのまま新版文書へ付け替える
 * (新しい版のアップロード時に呼ぶ。旧版はアーカイブされるため、ツリー上では同じ位置が
 * 新版に置き換わる)。施錠中のプロジェクトも対象にする(配置自体は変えず版を差し替えるだけのため)。
 * 呼び出し側のトランザクション(tx)内で実行する。戻り値: 付け替えたプロジェクトID一覧
 */
module.exports.transferPlacements = async (tx, fromDocumentId, toDocumentId) => {
	const rows = await tx.all(SQL_LIST_PLACEMENTS_BY_DOCUMENT, [fromDocumentId]);
	if (rows.length === 0) {
		return [];
	}
	// 新版が既にそのプロジェクトに登録されている場合(後から版を紐づけたケース)は、
	// 主キー(project_id+document_id)が衝突するため付け替えず、旧版の登録を外すだけにする
	const existing = new Set((await tx.all(SQL_LIST_PLACEMENTS_BY_DOCUMENT, [toDocumentId])).map((row) => row.project_id));
	for (const row of rows) {
		if (existing.has(row.project_id)) {
			await tx.run(SQL_DELETE_PLACEMENT, [row.project_id, fromDocumentId]);
		} else {
			await tx.run(SQL_TRANSFER_PLACEMENT, [toDocumentId, row.project_id, fromDocumentId]);
		}
	}
	return rows.map((row) => row.project_id);
};

module.exports.removeDocument = async (projectId, documentId) => {
	const result = await ds.run(SQL_DELETE_PLACEMENT, [projectId, documentId]);
	return result.changes > 0;
};

/**
 * 同じ種類(フォルダだけ・文書だけ)の並びを付け直す(reorderFolders・reorderDocuments。ドラッグの並び替えや、
 * おしながきの章立てを直す API・Skill の folder-reorder から使う)。その種類がいま占めている位置はそのままにして、
 * 中身だけを渡した順に入れ替える(フォルダと文書を混ぜて並べた順を崩さない)。
 * 渡さなかったものは、渡したものの後ろに、いまの順のまま残る。別の親のIDは無視する
 */
const reorderWithinType = async (projectId, parentFolderId, type, ids) => {
	await ds.transaction(async (tx) => {
		const siblings = await loadSiblings(tx, projectId, parentFolderId ?? null);
		const ofType = siblings.filter((item) => item.type === type);
		const byId = new Map(ofType.map((item) => [item.id, item]));
		const listed = [...new Set(ids)].filter((id) => byId.has(id)).map((id) => byId.get(id));
		const listedIds = new Set(listed.map((item) => item.id));
		const reordered = [...listed, ...ofType.filter((item) => !listedIds.has(item.id))];
		let next = 0;
		const merged = siblings.map((item) => (item.type === type ? reordered[next++] : item));
		await writeSiblingOrder(tx, projectId, merged);
	});
};

module.exports.reorderFolders = (projectId, parentFolderId, folderIds) => reorderWithinType(projectId, parentFolderId, "folder", folderIds);

module.exports.reorderDocuments = (projectId, folderId, documentIds) => reorderWithinType(projectId, folderId, "document", documentIds);

/**
 * 同じ親の中のフォルダと文書を、混ぜて並べ替える(ツリーの上へ・下へ。README のような資料をフォルダより上に置く)。
 * items は [{type: "folder"|"document", id}] で、この順がそのまま並びになる。渡さなかったものは後ろに、いまの順のまま残る。
 * 別の親の物・知らない物は無視する
 */
module.exports.reorderItems = async (projectId, parentFolderId, items) => {
	await ds.transaction(async (tx) => {
		const siblings = await loadSiblings(tx, projectId, parentFolderId ?? null);
		const keyOf = (item) => `${item.type}:${item.id}`;
		const byKey = new Map(siblings.map((item) => [keyOf(item), item]));
		const listed = [];
		const seen = new Set();
		for (const item of items) {
			const key = keyOf(item ?? {});
			if (!byKey.has(key) || seen.has(key)) continue;
			seen.add(key);
			listed.push(byKey.get(key));
		}
		await writeSiblingOrder(tx, projectId, [...listed, ...siblings.filter((item) => !seen.has(keyOf(item)))]);
	});
};

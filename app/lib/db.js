/*!
 * db.js : SQLite Resource Module (documents / tags / api keys / allowed users)
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * ---- スキーマバージョニング ----
 * 破壊的なスキーマ変更(テーブルの追加・列構成の変更など)が必要になった場合は、
 * SCHEMA_VERSIONを1つ上げ、ファイル名にバージョン番号を付けた新しいsqliteファイル
 * (document_manager_v{N}.sqlite)を作る。旧バージョンのファイルは削除せずそのまま
 * 残すため、常に1つ前のバージョンへすぐ戻せる(安全性優先)。
 * v1のみ既存デプロイとの互換のため無印の document_manager.sqlite のまま。
 * 新バージョンへの移行手順はMIGRATIONS[新バージョン番号]に定義する
 * (旧ファイルをATTACHして、テーブルごとにコピーする。v22 からは、両方にある列を名前で合わせて全部の表を写す
 * copyAllTables を使い、列の列挙は要らない)。
 * v22 で、文書の本文(content_text)を documents から document_contents へ分けた(createSchema の注)。
 * v23 で、api_keys.role に audit(監査ログを読むだけのキー)を足した(SQLite は CHECK を後から変えられないため版を上げる)。
 */

const path = require("path");
const fs = require("fs");

const logger = require("./logger.js")(path.basename(__filename));

const DATA_DIR = process.env.DATA_DIR || "/data";
const DB_DIR = path.join(DATA_DIR, "db");

fs.mkdirSync(DB_DIR, {recursive: true});

// SQLite の一時のファイル(VACUUM のときはデータベースと同じくらいの大きさになる)を、コンテナの /tmp でなく
// データのフォルダに作らせる(./vacuum.js)。SQLite は始めのときに読むので、最初にファイルを開くより前に入れておく
if (!process.env.SQLITE_TMPDIR) process.env.SQLITE_TMPDIR = DB_DIR;

const Database = require("better-sqlite3");

const SCHEMA_VERSION = 23;

// v1のみ既存デプロイ互換のため無印ファイル名。v2以降は _v{N} を付ける
const dbFileNameForVersion = (version) => (version === 1 ? "document_manager.sqlite" : `document_manager_v${version}.sqlite`);
const dbPathForVersion = (version) => path.join(DB_DIR, dbFileNameForVersion(version));

/**
 * 現在の(最新)スキーマを定義する。CREATE TABLE IF NOT EXISTSなので、
 * 新規作成・移行直後・通常再起動のいずれに対しても安全に呼び出せる
 */
const createSchema = (targetDb) => {
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS documents (
			id TEXT PRIMARY KEY,
			entry_file TEXT NOT NULL,
			preview_file TEXT,
			size INTEGER NOT NULL DEFAULT 0,
			uploaded_by TEXT,
			uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
			deleted_by TEXT,
			deleted_at TEXT,
			memo TEXT,
			vector_index_status TEXT,
			vector_index_error TEXT,
			vector_indexed_at TEXT,
			previous_id TEXT,
			content_truncated INTEGER NOT NULL DEFAULT 0,
			render_status TEXT,
			render_error TEXT,
			render_file TEXT,
			rendered_at TEXT
		)
	`);
	// 版の紐付け(v10で追加): previous_idは「この文書が置き換えた旧版」の文書ID。
	// 旧版→新版の逆引き(nextの解決)に使うためインデックスを張る
	targetDb.exec(`
		CREATE INDEX IF NOT EXISTS idx_documents_previous_id ON documents (previous_id)
	`);

	// 文書の本文(全文検索用に取り出したテキスト。v22 で documents から分けた)。
	//
	// documents に本文を持っていると、長い本文は行の外のページ(オーバーフロー)へ続けて置かれ、
	// 本文より後ろの列(uploaded_at・deleted_at・memo など)を読むたびに、SQLite がそのページを順にたどる。
	// 一覧・検索は全行の deleted_at を見るため、アーカイブ済みも含めた全文書の本文を毎回読み通していた
	// (1万件・アーカイブ8割で、一覧 70ms → 分けた後 3ms。本文を最後の列へ回すだけでは、本文の頭が
	// 各行のページに残り 26ms までしか縮まない)。本文を読むのは、検索の LIKE・索引付け・版の差分など
	// 本文が要る所だけにする。1 文書 1 行で、文書を登録するときに一緒に入れる
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS document_contents (
			document_id TEXT PRIMARY KEY,
			content_text TEXT
		)
	`);

	// ---- モックアップ(ビルド済みの静的サイト一式。docs/mockup.md 参照) ----
	// 文書とは別のコレクションとして扱う。文書側は「実体は1ファイル」が前提で、
	// 多ファイルのZIPを同じ表に入れると入口の決め方もプレビューも歪むため混ぜない。
	// タグ・プロジェクトは持たない(割り切り)。版の鎖は文書と同じ考え方で持つ。
	// 全文検索は content_text への LIKE で行う(FTSの索引は作らない)。
	// モックアップは件数が少なく、抜けるのもHTMLのテキストだけで、
	// 索引を別に持つ手間に見合わないため
	// 版をまたいで変わらない共有用のID(v19で追加)。
	//
	// 文書は更新のたびに新しいIDになる(その仕様は変えない)。そのままだと、人に配った
	// リンクが古い版を指したままになり、受け取った側はどれが最新か分からない。
	// Aliasは「いまの版」を指す**入れ替え可能な矢印**で、新しい版を上げるとそちらへ向け直す。
	//
	// 文書側に列を足さず別表にしているのは、Aliasが指す先を差し替える操作であって
	// 文書の属性ではないため。版の紐付けを後から変えたときの挙動も、ここを動かすかどうかで
	// 明示的に決められる。
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS document_aliases (
			alias TEXT PRIMARY KEY,
			document_id TEXT NOT NULL UNIQUE,
			created_at TEXT NOT NULL
		)
	`);

	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS mockups (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			zip_file TEXT NOT NULL,
			entry_file TEXT,
			preview_file TEXT,
			file_count INTEGER NOT NULL DEFAULT 0,
			total_bytes INTEGER NOT NULL DEFAULT 0,
			zip_bytes INTEGER NOT NULL DEFAULT 0,
			content_text TEXT,
			memo TEXT,
			uploaded_by TEXT,
			uploaded_at TEXT NOT NULL,
			-- 一覧の並び順に使う。登録だけでなく、名前やメモを直したときも進む
			-- (「最後に触ったものが左上」にするため。v18で追加)
			updated_at TEXT,
			deleted_by TEXT,
			deleted_at TEXT,
			previous_id TEXT
		)
	`);
	targetDb.exec(`
		CREATE INDEX IF NOT EXISTS idx_mockups_previous_id ON mockups (previous_id)
	`);
	targetDb.exec(`
		CREATE INDEX IF NOT EXISTS idx_mockups_updated_at ON mockups (updated_at)
	`);

	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS document_tags (
			document_id TEXT NOT NULL,
			tag TEXT NOT NULL,
			PRIMARY KEY (document_id, tag)
		)
	`);

	// 関連文書(v11で追加): 文書同士の対等な(種類・方向を持たない)紐付け。
	// 1つの関係を1行で持ち、(document_id_a < document_id_b)に正規化して重複を防ぐ。
	// 版の紐付け(documents.previous_id)とは別で、そちらは新旧の直列関係を表す
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS document_links (
			document_id_a TEXT NOT NULL,
			document_id_b TEXT NOT NULL,
			created_by TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			PRIMARY KEY (document_id_a, document_id_b)
		)
	`);
	targetDb.exec(`
		CREATE INDEX IF NOT EXISTS idx_document_links_b ON document_links (document_id_b)
	`);

	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS api_keys (
			id TEXT PRIMARY KEY,
			label TEXT NOT NULL,
			key_hash TEXT NOT NULL UNIQUE,
			-- audit は監査ログを読むだけのキー(lib/api-keys.js の注)
			role TEXT NOT NULL CHECK (role IN ('readonly', 'readwrite', 'audit')),
			created_by TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			expires_at TEXT NOT NULL,
			last_used_at TEXT,
			revoked_at TEXT,
			-- このキーに対して「サーバーが更新された」と最後に知らせたときのビルド(VERSION.jsonのVERSION)。
			-- 現在のビルドと違うときだけ知らせ、知らせたら書き込む。これにより1回の更新につき
			-- キーごとに1回だけになる。起動時のリセットは行わない(クラッシュ復帰やホスト再起動でも
			-- 起動するため、起動を合図にすると何も変わっていないのに知らせてしまう)
			notified_build TEXT
		)
	`);

	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS allowed_users (
			email TEXT PRIMARY KEY,
			role TEXT NOT NULL DEFAULT 'readonly' CHECK (role IN ('admin', 'readwrite', 'readonly')),
			added_by TEXT,
			added_at TEXT NOT NULL DEFAULT (datetime('now'))
		)
	`);

	// タグ体系(タグツリー表示)用の並び順。document_tagsとは別で、
	// 「体系化したいタグだけ」をここに登録し表示順序を持たせる(v2で追加)
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS tag_order (
			tag TEXT PRIMARY KEY,
			sort_order INTEGER NOT NULL,
			updated_by TEXT,
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		)
	`);

	// プロジェクト機能(v3で追加): プロジェクト本体・プロジェクト内のフォルダ階層・
	// 文書のプロジェクトへの登録。1文書は複数プロジェクトに登録できるが、
	// 1プロジェクト内では1箇所(1フォルダ、またはNULL=プロジェクト直下)にしか置けない
	// (PRIMARY KEYがproject_id+document_id)。folder内の並び順はsort_orderで制御する
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS projects (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			created_by TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			sort_order INTEGER NOT NULL DEFAULT 0,
			archived_by TEXT,
			archived_at TEXT,
			locked INTEGER NOT NULL DEFAULT 0,
			-- プロジェクトの説明(空でもよい。Miro に十字で書き出したときの概要カードなどに出す)
			description TEXT
		)
	`);

	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS project_folders (
			id TEXT PRIMARY KEY,
			project_id TEXT NOT NULL,
			parent_folder_id TEXT,
			name TEXT NOT NULL,
			sort_order INTEGER NOT NULL DEFAULT 0,
			created_by TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			note TEXT
		)
	`);

	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS project_documents (
			project_id TEXT NOT NULL,
			document_id TEXT NOT NULL,
			folder_id TEXT,
			sort_order INTEGER NOT NULL DEFAULT 0,
			added_by TEXT,
			added_at TEXT NOT NULL DEFAULT (datetime('now')),
			note TEXT,
			PRIMARY KEY (project_id, document_id)
		)
	`);

	// 操作履歴(v5で追加): ユーザーが「自分が何をしたか」を後から確認できるようにするための
	// 監査ログ。標準出力の監査ログ("msg":"audit")とは別に、画面から検索・一覧できるよう
	// DBにも残す。document_id/project_idはそれぞれのレコードが後から削除されても参照が
	// 残るよう、表示に必要な情報(entry_file/project_name)をスナップショットとして
	// 一緒に保存する(JOIN不要にし、対象が消えても履歴自体は読めるようにするため)
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS audit_log (
			id TEXT PRIMARY KEY,
			user_identifier TEXT NOT NULL,
			action TEXT NOT NULL,
			document_id TEXT,
			entry_file TEXT,
			project_id TEXT,
			project_name TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			-- 文書やプロジェクトではなく「人」が対象の操作(セッションの切断など。v20で追加)。
			-- detail は操作ごとの付帯情報(JSON)。切断なら件数と、切ったセッションのIP等
			target_user TEXT,
			detail TEXT
		)
	`);
	targetDb.exec(`
		CREATE INDEX IF NOT EXISTS idx_audit_log_user_created ON audit_log (user_identifier, created_at)
	`);
	targetDb.exec(`
		CREATE INDEX IF NOT EXISTS idx_audit_log_action_created ON audit_log (action, created_at)
	`);

	// 利用者を切断した時刻(v20で追加)。これより前にログインしたセッション・発行した
	// モックアップ引換券は、行や署名が残っていても通さない(lib/sessions.js 参照)。
	// 利用者1人につき最後の1回だけを持つ(いつ誰が切ったかの履歴は audit_log に残る)
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS session_revocations (
			user_identifier TEXT PRIMARY KEY,
			revoked_at TEXT NOT NULL,
			revoked_by TEXT
		)
	`);

	// 全文検索用のFTS5仮想テーブル (trigramトークナイザ: 日本語等CJKでも単語分割不要で
	// 部分一致検索できるが、3文字未満のクエリはヒットしない制約があるため、
	// 短いクエリはアプリ側でLIKE検索にフォールバックする)。
	// タグは元々短い文字列でLIKEでも十分高速なため、ここには含めない。
	// アーカイブ(論理削除)された文書はこの索引から外す(アーカイブが増えても索引が肥大しないように)。
	// アーカイブ済みの検索は document_contents.content_text へのLIKEで行い、復元時にここへ入れ直す。
	targetDb.exec(`
		CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
			id UNINDEXED,
			entry_file,
			content_text,
			tokenize = 'trigram'
		)
	`);

	// ベクトル検索のチャンク分割設定(v8で追加)・ベクトライザー選択(v9で追加)。id=1固定の
	// シングルトン行。chunk_size/chunk_overlap/vectorizerがNULLの間は環境変数
	// (VECTOR_CHUNK_SIZE/VECTOR_CHUNK_OVERLAP/WEAVIATE_VECTORIZER)の既定値を使う
	// (admin画面から上書きされたらそちらを優先する。vector-search.js参照)。vectorizerの
	// 実際の認証情報(APIキー等)はDBには保存せず環境変数のまま(vector-search.js冒頭のコメント参照)
	// 機能のOn/Off等、管理画面から変えられる設定(v17で追加)。環境変数は「その環境の既定値」で、
	// ここに行があればそちらを優先する(vector_search_settingsと同じ考え方)。
	// キーと値の形にしているのは、この先トグルが増えても表を増やさずに済むようにするため
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS app_settings (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_by TEXT,
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		)
	`);

	// 作業の手引き(AI が作業を始める前に読む、資料の目次。lib/work-guides.js)。
	// scope は "global"(全体共通)かプロジェクトのID。v21 のうちに足した表(CREATE TABLE IF NOT EXISTS なので、
	// 先に v21 で作られたデータベースにも、起動したときに足される)
	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS work_guides (
			scope TEXT PRIMARY KEY,
			markdown TEXT NOT NULL,
			updated_by TEXT,
			updated_at TEXT NOT NULL
		)
	`);

	targetDb.exec(`
		CREATE TABLE IF NOT EXISTS vector_search_settings (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			chunk_size INTEGER,
			chunk_overlap INTEGER,
			vectorizer TEXT,
			updated_by TEXT,
			updated_at TEXT
		)
	`);

	// Miroとの連携(v21で追加)。資料をMiroのボードへ並べ、版の更新を反映するための記録。
	// 連携のトークンは更新のたびに入れ替わるため、環境変数ではなくここに暗号化して持つ
	targetDb.exec(`
		-- 連携(1行だけ)。トークンは暗号化して持つ(lib/miro-connection.js)
		CREATE TABLE IF NOT EXISTS miro_connection (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			team_id TEXT,
			team_name TEXT,
			miro_user_id TEXT,
			miro_user_name TEXT,
			access_token TEXT,
			refresh_token TEXT,
			access_expires_at TEXT,
			refresh_expires_at TEXT,
			scopes TEXT,
			board_id TEXT,
			board_name TEXT,
			board_url TEXT,
			connected_by TEXT,
			connected_at TEXT,
			updated_at TEXT,
			last_error TEXT,
			last_error_at TEXT,
			-- トークンを更新している台と、その期限(複数台で同時に更新しないための順番取り)
			refresh_lock_owner TEXT,
			refresh_lock_until TEXT,
			-- 資料の見出しに付ける、Document Manager を開くリンクの元(連携した画面の公開URL)
			public_base_url TEXT
		);
		-- プロジェクトごとの連動(ボード上の枠)。自動の同期をやめる前の表で、今は使わない(書き出しは miro_exports)
		CREATE TABLE IF NOT EXISTS miro_projects (
			project_id TEXT PRIMARY KEY,
			board_id TEXT NOT NULL,
			frame_id TEXT,
			state TEXT NOT NULL,
			linked_by TEXT,
			linked_at TEXT,
			stopped_by TEXT,
			stopped_at TEXT,
			last_synced_at TEXT,
			last_error TEXT,
			-- 枠の位置と大きさ(新しいプロジェクトの枠を、空いている場所に置くため)
			frame_x REAL,
			frame_y REAL,
			frame_width REAL,
			frame_height REAL,
			-- 同期している台と、その期限(複数台で同じプロジェクトを同時に同期しないための順番取り)
			sync_lock_owner TEXT,
			sync_lock_until TEXT,
			-- 枠の中に置いたフォルダの見出し(文字の項目のID。JSONの配列)。資料を片付けるときに一緒に消す
			header_ids TEXT,
			-- 並べ方の型(自動の同期をやめる前の列。今は使わない。miro_projects・miro_items も同じ)
			layout TEXT,
			-- Document Manager が置いた見出しの文字・図形の中身(JSON)。「元の型に戻す」で置き直すため
			layout_plan TEXT,
			-- 直前の配置(1世代だけ。型・資料の位置・見出しの文字・図形の JSON)。「元の型に戻す」に使う
			layout_undo TEXT,
			-- 最後に Miro 側を見回った時刻(今は使わない。自動の同期をやめる前の列)
			last_checked_at TEXT,
			-- 最後の書き出し(miro_exports.id)。書き出したあとの手直しは、この書き出しのフレームだけにできる
			last_export_id TEXT
		);
		-- 資料ごとに、ボードのどの項目に出したか。版をまたいで追いかけるため、資料は
		-- 共有用のID(document_aliases.alias)で覚える
		CREATE TABLE IF NOT EXISTS miro_items (
			project_id TEXT NOT NULL,
			alias TEXT NOT NULL,
			board_id TEXT NOT NULL,
			document_id TEXT,
			item_id TEXT,
			item_kind TEXT,
			caption_id TEXT,
			group_id TEXT,
			title TEXT,
			state TEXT NOT NULL,
			reason TEXT,
			x REAL,
			y REAL,
			width REAL,
			height REAL,
			updated_by TEXT,
			updated_at TEXT,
			-- Document Manager が最後に置いた位置(x・y は Miro から読み直した今の位置)。違えば人が動かしたとみなす
			placed_x REAL,
			placed_y REAL,
			-- 入っているフレーム(最後の書き出しのフレームのどれか)
			frame_id TEXT,
			PRIMARY KEY (project_id, alias)
		);
		-- Miro への書き出しの記録(1 回の書き出しで 1 行。フレームは書き出すたびに新しく作る)
		CREATE TABLE IF NOT EXISTS miro_exports (
			id TEXT PRIMARY KEY,
			-- 頼まれたときのプロジェクト(省ける)
			project_id TEXT,
			board_id TEXT NOT NULL,
			-- 書き出した場所: marker(目印の名前)・link(付箋・図形のリンク)・free(空いている所)
			anchor_kind TEXT NOT NULL,
			anchor_name TEXT,
			anchor_item_id TEXT,
			title TEXT,
			-- 頼まれた中身(向きごとの組。JSON)
			request TEXT,
			-- running・done・failed
			state TEXT NOT NULL,
			-- 作ったフレーム・概要カード・資料ごとの結果(JSON)
			frames TEXT,
			cards TEXT,
			documents TEXT,
			placed INTEGER,
			skipped INTEGER,
			failed INTEGER,
			error TEXT,
			created_by TEXT,
			created_at TEXT NOT NULL,
			finished_at TEXT,
			-- 手直しで置いた見出しの文字・図形(フレームごと。JSON)
			decorations TEXT,
			-- 手直しの順番取り(同じ書き出しを同時に直さない)
			lock_owner TEXT,
			lock_until TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_miro_exports_project ON miro_exports (project_id, created_at);
		CREATE INDEX IF NOT EXISTS idx_miro_exports_created ON miro_exports (created_by, created_at);
		-- 書き出した資料ごとに、ボードのどの項目に出したか(手直しで動かすため)。資料は共有用のID(document_aliases.alias)で覚える
		CREATE TABLE IF NOT EXISTS miro_export_items (
			export_id TEXT NOT NULL,
			alias TEXT NOT NULL,
			document_id TEXT,
			item_id TEXT,
			item_kind TEXT,
			caption_id TEXT,
			group_id TEXT,
			title TEXT,
			frame_id TEXT,
			x REAL,
			y REAL,
			width REAL,
			height REAL,
			updated_by TEXT,
			updated_at TEXT,
			PRIMARY KEY (export_id, alias)
		);
	`);
	addMissingColumns(targetDb);
	// 管理画面の監査ログ(全員ぶん)は、日時だけで新しい順に読む
	targetDb.exec("CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log (created_at)");
};

// v21 のうちに足した列。v21 を出したあとで足したため、先に v21 で作られたデータベースには無い。
// 無ければ足す(足すだけなので、何度呼んでも安全)
const ADDED_COLUMNS = Object.freeze({
	miro_projects: {layout: "TEXT", layout_plan: "TEXT", layout_undo: "TEXT", last_checked_at: "TEXT", last_export_id: "TEXT"},
	miro_items: {placed_x: "REAL", placed_y: "REAL", frame_id: "TEXT"},
	miro_exports: {decorations: "TEXT", lock_owner: "TEXT", lock_until: "TEXT"},
	projects: {description: "TEXT"},
	// 管理画面の利用者の一覧に出す、最後にログインした時刻
	allowed_users: {last_login_at: "TEXT"},
	// 管理画面の監査ログ(共通アーキテクチャ 構成 6.4)。対象の名前(文書・利用者でない物)、結果(success / denied / failed)、
	// 経路(screen / apikey)、APIキーの権限、接続元の IP
	audit_log: {target: "TEXT", result: "TEXT", via: "TEXT", key_role: "TEXT", ip: "TEXT"},
	// APIキーを最後に使ったクライアント(User-Agent)。管理画面で、だれが古い Skill のままかを見る
	api_keys: {last_client: "TEXT"}
});
const addMissingColumns = (targetDb) => {
	for (const [table, columns] of Object.entries(ADDED_COLUMNS)) {
		const existing = new Set(targetDb.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
		for (const [name, type] of Object.entries(columns)) {
			if (!existing.has(name)) targetDb.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
		}
	}
};

// v21 までの documents は本文(content_text)を列に持っていた。v21 以前への移し替え(MIGRATIONS[2]〜[21])は
// その列へ書くので、途中の版のファイルを作るときだけ列を足しておく(v22 の移し替えで document_contents へ移す)。
// 末尾に足すことになるが、途中の版のファイルは次の移し替えで読むだけなので、並び順は問わない
const addLegacyContentColumn = (targetDb) => {
	const columns = new Set(targetDb.prepare("PRAGMA table_info(documents)").all().map((column) => column.name));
	if (!columns.has("content_text")) targetDb.exec("ALTER TABLE documents ADD COLUMN content_text TEXT");
};

// 移し替えで写さない表: 全文検索の索引(仮想表とその内部の表。起動時に本文から作り直す)と、
// セッション(揮発するデータ。版が上がると空になる約束。lib/session-store.js)
const isCopiedTable = (name) => !name.startsWith("sqlite_") && !name.startsWith("documents_fts") && name !== "sessions";

/**
 * 旧ファイルの表を、新しいファイルの同じ名前の表へ写す。列は「両方にある列」だけを名前で合わせる。
 * 表や列を足すたびにコピーの列挙を直す必要がなく、写し忘れ(移し替えのたびにデータが消える)が起きない。
 */
const copyAllTables = (newDb) => {
	const tables = newDb.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all().map((row) => row.name).filter(isCopiedTable);
	const oldTables = new Set(newDb.prepare("SELECT name FROM old.sqlite_master WHERE type = 'table'").all().map((row) => row.name));
	for (const table of tables) {
		if (!oldTables.has(table)) continue;
		const oldColumns = new Set(newDb.prepare(`PRAGMA old.table_info(${table})`).all().map((column) => column.name));
		const columns = newDb.prepare(`PRAGMA main.table_info(${table})`).all().map((column) => column.name).filter((name) => oldColumns.has(name));
		if (columns.length === 0) continue;
		const list = columns.join(", ");
		newDb.exec(`INSERT INTO main.${table} (${list}) SELECT ${list} FROM old.${table}`);
	}
};

// 旧バージョンのファイルをATTACHし、テーブルごとに列を明示してデータをコピーする。
// 新バージョンで追加されたテーブル(tag_order等)はコピー元に存在しないため対象外とし、
// createSchema()で空のまま作られたものをそのまま使う
const MIGRATIONS = {
	// v23: api_keys.role の CHECK に audit を足す(createSchema の api_keys)。表の形はほかに変わらないので、すべてそのまま写す。
	// 全文検索の索引は写さず、起動時に本文から作り直す(アクティブな文書だけ)
	23: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.transaction(() => copyAllTables(newDb))();
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	// v22: 文書の本文を documents から document_contents へ分ける(createSchema の document_contents の注)。
	// それ以外の表は、すべてそのまま写す。全文検索の索引は写さず、起動時に本文から作り直す(アクティブな文書だけ)
	22: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.transaction(() => {
				copyAllTables(newDb);
				const oldDocumentColumns = new Set(newDb.prepare("PRAGMA old.table_info(documents)").all().map((column) => column.name));
				if (oldDocumentColumns.has("content_text")) {
					newDb.exec(`
						INSERT OR IGNORE INTO main.document_contents (document_id, content_text)
						SELECT id, content_text FROM old.documents
					`);
				}
			})();
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	// v21: Miro連携の表を追加(空で作る)。それ以外の表はすべてそのまま移す
	21: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at, note)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at, note FROM old.project_documents;

				-- 「人」が対象の操作(target_user・detail。v20で追加)も移す
				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at, target_user, detail)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at, target_user, detail FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;

				INSERT INTO app_settings (key, value, updated_by, updated_at)
				SELECT key, value, updated_by, updated_at FROM old.app_settings;

				INSERT INTO mockups (id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, updated_at, deleted_by, deleted_at, previous_id)
				SELECT id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, updated_at, deleted_by, deleted_at, previous_id FROM old.mockups;

				INSERT INTO document_aliases (alias, document_id, created_at)
				SELECT alias, document_id, created_at FROM old.document_aliases;

				-- 利用者の切断の記録(v20で追加)。移し忘れると、切断した人が最新化のあと入れるようになる
				INSERT INTO session_revocations (user_identifier, revoked_at, revoked_by)
				SELECT user_identifier, revoked_at, revoked_by FROM old.session_revocations;
			`);
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	2: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;
			`);
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	3: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;
			`);
			// projects/project_folders/project_documentsはv2に存在しないため対象外
			// (createSchema()で空のまま作られたものをそのまま使う)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	4: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order)
				SELECT id, name, created_by, created_at, sort_order FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;
			`);
			// projects.archived_by/archived_atはv3に存在しないため対象外(NULLのまま=未アーカイブとして移行される)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	5: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;
			`);
			// audit_logはv4に存在しないため対象外(createSchema()で空のまま作られたものをそのまま使う)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	6: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;
			`);
			// projects.lockedはv5に存在しないため対象外(既定値0=解錠として移行される)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	7: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;
			`);
			// documents.vector_index_status/vector_index_error/vector_indexed_atはv6に存在しないため対象外
			// (NULLのまま移行される。ベクトル検索の起動時バックフィルが未索引として拾い直す)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	8: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;
			`);
			// vector_search_settingsはv7に存在しないため対象外(空のまま=環境変数の既定値を使う)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	9: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, updated_by, updated_at FROM old.vector_search_settings;
			`);
			// vector_search_settings.vectorizerはv8に存在しないため対象外(NULLのまま=環境変数の既定値を使う)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	10: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;
			`);
			// documents.previous_idはv9に存在しないため対象外(NULLのまま=旧版の紐付けなしとして移行される)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	11: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;
			`);
			// document_linksはv10に存在しないため対象外(createSchema()で空のまま作られたものをそのまま使う)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	// v16: おしながき用の説明書き(project_documents.note / project_folders.note)を足した。
	// どちらも新しい列のため、引き継ぐものは無い(空で始まる)
	// v17: 機能のOn/Offを保存する app_settings を足した。新しい表のため引き継ぐものは無い
	20: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at, note)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at, note FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;

				-- 機能のOn/Off(モックアップ機能など。v17で追加)。ここでコピーし忘れると、最新化(スキーマ移行)の
				-- たびに設定が消えて既定(Off)へ戻ってしまう。移行元(v17/v18)には必ずこの表があるため直接コピーする
				INSERT INTO app_settings (key, value, updated_by, updated_at)
				SELECT key, value, updated_by, updated_at FROM old.app_settings;

				INSERT INTO mockups (id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, updated_at, deleted_by, deleted_at, previous_id)
				SELECT id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, updated_at, deleted_by, deleted_at, previous_id FROM old.mockups;

				-- 共有用のID(v19で追加)。ここでコピーし忘れると、配ってあるリンクが全部切れる
				-- (起動時のバックフィルは「無いものに新しく振る」だけで、元の値は戻らない)
				INSERT INTO document_aliases (alias, document_id, created_at)
				SELECT alias, document_id, created_at FROM old.document_aliases;
			`);
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	19: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at, note)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at, note FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;

				-- 機能のOn/Off(モックアップ機能など。v17で追加)。ここでコピーし忘れると、最新化(スキーマ移行)の
				-- たびに設定が消えて既定(Off)へ戻ってしまう。移行元(v17/v18)には必ずこの表があるため直接コピーする
				INSERT INTO app_settings (key, value, updated_by, updated_at)
				SELECT key, value, updated_by, updated_at FROM old.app_settings;

				-- updated_at は v18 で足した列。既存の行は登録時刻で埋める
				-- (これまで触った時刻を持っていないため。並びは従来と同じになる)
				INSERT INTO mockups (id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, updated_at, deleted_by, deleted_at, previous_id)
				SELECT id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, uploaded_at, deleted_by, deleted_at, previous_id FROM old.mockups;
			`);
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	18: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at, note)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at, note FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;

				-- 機能のOn/Off(モックアップ機能など。v17で追加)。ここでコピーし忘れると、最新化(スキーマ移行)の
				-- たびに設定が消えて既定(Off)へ戻ってしまう。移行元(v17/v18)には必ずこの表があるため直接コピーする
				INSERT INTO app_settings (key, value, updated_by, updated_at)
				SELECT key, value, updated_by, updated_at FROM old.app_settings;

				-- updated_at は v18 で足した列。既存の行は登録時刻で埋める
				-- (これまで触った時刻を持っていないため。並びは従来と同じになる)
				INSERT INTO mockups (id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, updated_at, deleted_by, deleted_at, previous_id)
				SELECT id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, uploaded_at, deleted_by, deleted_at, previous_id FROM old.mockups;
			`);
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	17: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at, note FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at, note)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at, note FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;

				INSERT INTO mockups (id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, deleted_by, deleted_at, previous_id)
				SELECT id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, deleted_by, deleted_at, previous_id FROM old.mockups;
			`);
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	16: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;

				INSERT INTO mockups (id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, deleted_by, deleted_at, previous_id)
				SELECT id, name, zip_file, entry_file, preview_file, file_count, total_bytes, zip_bytes, content_text, memo, uploaded_by, uploaded_at, deleted_by, deleted_at, previous_id FROM old.mockups;
			`);
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	15: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at, notified_build FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;
			`);
			// mockups はv15で新しく作る表のため、引き継ぐものが無い
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	14: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated, render_status, render_error, render_file, rendered_at FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;
			`);
			// api_keys.notified_build はv13に存在しないため対象外。NULLのまま移行されるので、
			// 移行後の最初のアクセスで「サーバーが更新された」と1回知らせることになる(意図どおり)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	13: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id, content_truncated FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;
			`);
			// documents.render_status/render_error/render_file/rendered_atはv12に存在しないため対象外
			// (移行後は未変換として扱われ、必要になったときに変換される)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	},
	12: (newDb, oldDbPath) => {
		newDb.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
		try {
			newDb.exec(`
				INSERT INTO documents (id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id)
				SELECT id, entry_file, preview_file, content_text, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, vector_index_status, vector_index_error, vector_indexed_at, previous_id FROM old.documents;

				INSERT INTO document_tags (document_id, tag)
				SELECT document_id, tag FROM old.document_tags;

				INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at)
				SELECT id, label, key_hash, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM old.api_keys;

				INSERT INTO allowed_users (email, role, added_by, added_at)
				SELECT email, role, added_by, added_at FROM old.allowed_users;

				INSERT INTO tag_order (tag, sort_order, updated_by, updated_at)
				SELECT tag, sort_order, updated_by, updated_at FROM old.tag_order;

				INSERT INTO projects (id, name, created_by, created_at, sort_order, archived_by, archived_at, locked)
				SELECT id, name, created_by, created_at, sort_order, archived_by, archived_at, locked FROM old.projects;

				INSERT INTO project_folders (id, project_id, parent_folder_id, name, sort_order, created_by, created_at)
				SELECT id, project_id, parent_folder_id, name, sort_order, created_by, created_at FROM old.project_folders;

				INSERT INTO project_documents (project_id, document_id, folder_id, sort_order, added_by, added_at)
				SELECT project_id, document_id, folder_id, sort_order, added_by, added_at FROM old.project_documents;

				INSERT INTO audit_log (id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at)
				SELECT id, user_identifier, action, document_id, entry_file, project_id, project_name, created_at FROM old.audit_log;

				INSERT INTO document_links (document_id_a, document_id_b, created_by, created_at)
				SELECT document_id_a, document_id_b, created_by, created_at FROM old.document_links;

				INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at)
				SELECT id, chunk_size, chunk_overlap, vectorizer, updated_by, updated_at FROM old.vector_search_settings;
			`);
			// documents.content_truncatedはv11に存在しないため対象外(0=切り詰めなしとして移行される)
		} finally {
			newDb.exec("DETACH DATABASE old");
		}
	}
};

const findHighestExistingVersion = () => {
	for (let v = SCHEMA_VERSION; v >= 1; v--) {
		if (fs.existsSync(dbPathForVersion(v))) return v;
	}
	return null; // どのバージョンのファイルも無い = 新規インストール
};

const existingVersion = findHighestExistingVersion();

if (existingVersion != null && existingVersion < SCHEMA_VERSION) {
	for (let v = existingVersion + 1; v <= SCHEMA_VERSION; v++) {
		const migrate = MIGRATIONS[v];
		if (migrate == null) {
			throw new Error(`schema migration to version ${v} is not defined`);
		}
		const oldPath = dbPathForVersion(v - 1);
		const newPath = dbPathForVersion(v);
		logger.warn({from: v - 1, to: v, oldPath, newPath}, `DBスキーマをv${v - 1}からv${v}へ移行します(旧ファイルはそのまま残します)`);
		const startedAt = Date.now();
		// 別の名前のファイルへ作り、写し終えてから正しい名前へ変える。写している途中でコンテナが止まっても、
		// 半端なファイルが新しい版として使われない(次に起動したときに、旧ファイルから写し直す)
		const workPath = `${newPath}.migrating`;
		for (const suffix of ["", "-wal", "-shm", "-journal"]) {
			fs.rmSync(workPath + suffix, {force: true});
		}
		const migrationDb = new Database(workPath);
		migrationDb.pragma("journal_mode = WAL");
		createSchema(migrationDb);
		// v21 以前の途中の版は、documents に本文の列を持つ形で作る(addLegacyContentColumn の注)
		if (v <= 21) addLegacyContentColumn(migrationDb);
		migrate(migrationDb, oldPath);
		// WAL の中身をファイル本体へ戻してから閉じる(名前を変えるのは本体だけ)
		migrationDb.pragma("wal_checkpoint(TRUNCATE)");
		migrationDb.pragma("journal_mode = DELETE");
		migrationDb.close();
		fs.renameSync(workPath, newPath);
		logger.info({newPath, ms: Date.now() - startedAt}, `DBスキーマのv${v}への移行が完了しました`);
	}
}

const DB_PATH = dbPathForVersion(SCHEMA_VERSION);
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
createSchema(db);

// 全文検索の索引を「アーカイブされていない文書だけ」の状態に揃える(起動のたびに実行して安全な差分処理)。
// 1) まだ索引に無いアクティブな文書を取り込む(移行直後・この対応より前のデータもここで拾われる)
// 2) 既に索引に入っているアーカイブ済み文書を外す(本文はdocument_contentsに残るため、復元時に入れ直せる)
// v22 への移し替えの直後は索引が空なので、ここでアクティブな文書の分を作り直す(文書の量に応じて時間がかかる)
{
	const missing = db.prepare("SELECT COUNT(*) AS n FROM documents WHERE deleted_at IS NULL AND id NOT IN (SELECT id FROM documents_fts)").get().n;
	if (missing > 0) {
		const startedAt = Date.now();
		db.exec(`
			INSERT INTO documents_fts (id, entry_file, content_text)
			SELECT d.id, d.entry_file, c.content_text
			FROM documents d LEFT JOIN document_contents c ON c.document_id = d.id
			WHERE d.deleted_at IS NULL AND d.id NOT IN (SELECT id FROM documents_fts)
		`);
		logger.info({count: missing, ms: Date.now() - startedAt}, "全文検索の索引に、まだ入っていない文書を入れました");
	}
}
db.exec(`
	DELETE FROM documents_fts
	WHERE id IN (SELECT id FROM documents WHERE deleted_at IS NOT NULL)
`);

logger.info({DB_PATH: DB_PATH, SCHEMA_VERSION}, "sqlite database ready");

/** 使っているページと空いているページの大きさ(バイト)。空いている所は、VACUUM で詰めると減る分 */
const pageStats = () => {
	const pageSize = Number(db.pragma("page_size", {simple: true}));
	const pageCount = Number(db.pragma("page_count", {simple: true}));
	const freelistCount = Number(db.pragma("freelist_count", {simple: true}));
	return {pageSize, usedBytes: (pageCount - freelistCount) * pageSize, freeBytes: freelistCount * pageSize};
};

/*
 * ファイルを詰めている間(./vacuum.js が別のスレッドで VACUUM を流す間)の、この接続の扱い。
 * この接続は better-sqlite3 の同期の接続で、要求の全部が共有している。
 * 詰めている間は busy_timeout を 0 にして、詰め始める前に受けた要求や裏で動く処理(変換の後の書き込みなど)を、
 * 待たせずに SQLITE_BUSY で失敗させる(待たせると、その間 本体のスレッドが止まり _ping も返らなくなる)。終わったら元に戻す。
 * 定期の掃除(セッション)は isMaintenance() を見て、その回を見送る
 */
const BUSY_TIMEOUT_MS = 5000;
let maintenance = false;
const isMaintenance = () => maintenance;
const runMaintenance = async (fn) => {
	if (maintenance) throw Object.assign(new Error("データベースのファイルを詰めています(VACUUM)"), {code: "DB_MAINTENANCE"});
	maintenance = true;
	db.pragma("busy_timeout = 0");
	try {
		return await fn();
	} finally {
		maintenance = false;
		try {
			db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
		} catch (err) {
			logger.error(err, "::runMaintenance:failed to restore busy_timeout");
		}
	}
};

module.exports = db;
// 生ハンドル(better-sqlite3)をそのまま返しているため、足す物はハンドルの上に載せる
module.exports.DB_PATH = DB_PATH;
module.exports.pageStats = pageStats;
module.exports.isMaintenance = isMaintenance;
module.exports.runMaintenance = runMaintenance;

/*!
 * schema-pg.js : Postgresバックエンド用スキーマDDL(DATABASE_BACKEND=postgres時に使用)
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * db.js(SQLite)のcreateSchemaに対応するPostgres版。テーブル構成は同一に保ちつつ、方言差を吸収する:
 *   - タイムスタンプ列はTEXTのまま(アプリがISO8601文字列を渡す運用。expires_at等の文字列比較を
 *     SQLiteと同一挙動にするため。timestamptzにするとpgがDateを返し比較が変わってしまう)
 *   - datetime('now')のデフォルトは廃止(挿入時にアプリが必ず値を渡すため不要)
 *   - locked等の真偽値はINTEGER(0/1)のまま(アプリが locked===1 / locked?1:0 で扱う)
 *   - FTS5仮想テーブル(documents_fts)は作らない。代わりにpg_trgm拡張とGIN trigramインデックスを
 *     用意し、全文部分一致検索をPostgres側で実現する(検索クエリの実装はserver.js側で別途対応)
 *   - sessionsテーブルも用意する(session-storeのpostgresバックエンド用。expires_atはepoch msのBIGINT)
 *
 * すべて IF NOT EXISTS のため、起動のたびに安全に実行できる(datastore.init()から呼ばれる)。
 *
 * ---- マイグレーション ----
 * 適用済みバージョンを schema_migrations テーブルで管理し、未適用のマイグレーションだけを
 * version昇順にトランザクション内で適用する(PostgresはDDLもトランザクション対応)。
 * マイグレーション1は現行スキーマ全体(下記DDL)で、すべて IF NOT EXISTS のため新規DB・既存DBの
 * どちらに対しても安全(冪等・自己修復的)。以降のスキーマ変更は MIGRATIONS 配列に
 * {version, sql} を追記する(既存DDLは破壊的に書き換えず、ALTER TABLE ... ADD COLUMN IF NOT EXISTS
 * 等の非破壊・冪等な文を使う。新規DB向けには下記のベースDDLにも同じ列を追記しておく)。
 */

const path = require("path");
const logger = require("./logger.js")(path.basename(__filename));

const PG_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS documents (
	id TEXT PRIMARY KEY,
	entry_file TEXT NOT NULL,
	preview_file TEXT,
	content_text TEXT,
	size INTEGER NOT NULL DEFAULT 0,
	uploaded_by TEXT,
	uploaded_at TEXT NOT NULL,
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
);
CREATE INDEX IF NOT EXISTS idx_documents_previous_id ON documents (previous_id);

CREATE TABLE IF NOT EXISTS document_tags (
	document_id TEXT NOT NULL,
	tag TEXT NOT NULL,
	PRIMARY KEY (document_id, tag)
);

CREATE TABLE IF NOT EXISTS document_links (
	document_id_a TEXT NOT NULL,
	document_id_b TEXT NOT NULL,
	created_by TEXT,
	created_at TEXT NOT NULL,
	PRIMARY KEY (document_id_a, document_id_b)
);
CREATE INDEX IF NOT EXISTS idx_document_links_b ON document_links (document_id_b);

CREATE TABLE IF NOT EXISTS api_keys (
	id TEXT PRIMARY KEY,
	label TEXT NOT NULL,
	key_hash TEXT NOT NULL UNIQUE,
	role TEXT NOT NULL CHECK (role IN ('readonly', 'readwrite', 'audit')),
	created_by TEXT,
	created_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	last_used_at TEXT,
	revoked_at TEXT,
	-- 「サーバーが更新された」と最後に知らせたときのビルド(app/lib/db.js の同名列のコメント参照)
	notified_build TEXT
);

-- モックアップ(ビルド済みの静的サイト一式。docs/mockup.md 参照)。
-- 文書とは別のコレクションとして扱う。全文検索は content_text への ILIKE で行う
CREATE TABLE IF NOT EXISTS document_aliases (
	alias TEXT PRIMARY KEY,
	document_id TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mockups (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	zip_file TEXT NOT NULL,
	entry_file TEXT,
	preview_file TEXT,
	file_count INTEGER NOT NULL DEFAULT 0,
	total_bytes BIGINT NOT NULL DEFAULT 0,
	zip_bytes BIGINT NOT NULL DEFAULT 0,
	content_text TEXT,
	memo TEXT,
	uploaded_by TEXT,
	uploaded_at TEXT NOT NULL,
	-- 一覧の並び順に使う。登録だけでなく、名前やメモを直したときも進む
	updated_at TEXT,
	deleted_by TEXT,
	deleted_at TEXT,
	previous_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_mockups_previous_id ON mockups (previous_id);
CREATE INDEX IF NOT EXISTS idx_mockups_updated_at ON mockups (updated_at);

CREATE TABLE IF NOT EXISTS allowed_users (
	email TEXT PRIMARY KEY,
	role TEXT NOT NULL DEFAULT 'readonly' CHECK (role IN ('admin', 'readwrite', 'readonly')),
	added_by TEXT,
	added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tag_order (
	tag TEXT PRIMARY KEY,
	sort_order INTEGER NOT NULL,
	updated_by TEXT,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	created_by TEXT,
	created_at TEXT NOT NULL,
	sort_order INTEGER NOT NULL DEFAULT 0,
	archived_by TEXT,
	archived_at TEXT,
	locked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS project_folders (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL,
	parent_folder_id TEXT,
	name TEXT NOT NULL,
	sort_order INTEGER NOT NULL DEFAULT 0,
	created_by TEXT,
	created_at TEXT NOT NULL,
	note TEXT
);

CREATE TABLE IF NOT EXISTS project_documents (
	project_id TEXT NOT NULL,
	document_id TEXT NOT NULL,
	folder_id TEXT,
	sort_order INTEGER NOT NULL DEFAULT 0,
	added_by TEXT,
	added_at TEXT NOT NULL,
	note TEXT,
	PRIMARY KEY (project_id, document_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
	id TEXT PRIMARY KEY,
	user_identifier TEXT NOT NULL,
	action TEXT NOT NULL,
	document_id TEXT,
	entry_file TEXT,
	project_id TEXT,
	project_name TEXT,
	created_at TEXT NOT NULL,
	target_user TEXT,
	detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_log_user_created ON audit_log (user_identifier, created_at);

CREATE TABLE IF NOT EXISTS app_settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_by TEXT,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vector_search_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	chunk_size INTEGER,
	chunk_overlap INTEGER,
	vectorizer TEXT,
	updated_by TEXT,
	updated_at TEXT
);

-- express-session の永続ストア(session-storeのpostgresバックエンド用)。
-- expires_atはepoch ms。sqlite版のsessionsと同じ役割(揮発データ)
CREATE TABLE IF NOT EXISTS sessions (
	sid TEXT PRIMARY KEY,
	data TEXT NOT NULL,
	expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);

-- 全文部分一致検索(SQLiteのFTS5 trigramの代替)。pg_trgmのGINインデックスで
-- entry_file/content_text/memo/tag のILIKE '%...%' 部分一致を高速化する。
-- (本文 content_text は MIGRATIONS の version 22 で document_contents へ移し、索引もそちらへ張り直す)
-- ファイル名・本文はアーカイブ(論理削除)されていない文書だけの部分インデックスにする
-- (アーカイブが増えても索引が肥大しないように。アーカイブ済みの検索は索引なしの走査になる)
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS idx_documents_entry_file_trgm ON documents USING gin (entry_file gin_trgm_ops) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_documents_content_text_trgm ON documents USING gin (content_text gin_trgm_ops) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_documents_memo_trgm ON documents USING gin (memo gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_document_tags_tag_trgm ON document_tags USING gin (tag gin_trgm_ops);
`;

// マイグレーション定義(version昇順)。新しいスキーマ変更はここに追記する。
// 例) {version: 2, sql: `ALTER TABLE documents ADD COLUMN IF NOT EXISTS foo TEXT;`}
const MIGRATIONS = [
	{version: 1, sql: PG_SCHEMA_DDL},
	// 版の紐付け: この文書が置き換えた旧版の文書ID(新規DBはベースDDLで作成済みのためIF NOT EXISTSで冪等)
	{version: 2, sql: `
		ALTER TABLE documents ADD COLUMN IF NOT EXISTS previous_id TEXT;
		CREATE INDEX IF NOT EXISTS idx_documents_previous_id ON documents (previous_id);
	`},
	// 関連文書(文書同士の対等な紐付け)
	{version: 3, sql: `
		CREATE TABLE IF NOT EXISTS document_links (
			document_id_a TEXT NOT NULL,
			document_id_b TEXT NOT NULL,
			created_by TEXT,
			created_at TEXT NOT NULL,
			PRIMARY KEY (document_id_a, document_id_b)
		);
		CREATE INDEX IF NOT EXISTS idx_document_links_b ON document_links (document_id_b);
	`},
	// 本文の切り詰め記録と、ファイル名・本文の索引のアクティブ限定(部分インデックス)化。
	// 既存の索引は作り直す必要があるため、DROPしてから貼り直す
	{version: 4, sql: `
		ALTER TABLE documents ADD COLUMN IF NOT EXISTS content_truncated INTEGER NOT NULL DEFAULT 0;
		DROP INDEX IF EXISTS idx_documents_entry_file_trgm;
		DROP INDEX IF EXISTS idx_documents_content_text_trgm;
		CREATE INDEX IF NOT EXISTS idx_documents_entry_file_trgm ON documents USING gin (entry_file gin_trgm_ops) WHERE deleted_at IS NULL;
		CREATE INDEX IF NOT EXISTS idx_documents_content_text_trgm ON documents USING gin (content_text gin_trgm_ops) WHERE deleted_at IS NULL;
	`},
	// Office文書の体裁つき表示(PDF変換)の状態。変換サービス(converter)が無い構成では使われない
	{version: 5, sql: `
		ALTER TABLE documents ADD COLUMN IF NOT EXISTS render_status TEXT;
		ALTER TABLE documents ADD COLUMN IF NOT EXISTS render_error TEXT;
		ALTER TABLE documents ADD COLUMN IF NOT EXISTS render_file TEXT;
		ALTER TABLE documents ADD COLUMN IF NOT EXISTS rendered_at TEXT;
	`},
	{version: 6, sql: `
		ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS notified_build TEXT;
	`},
	{version: 7, sql: `
		CREATE TABLE IF NOT EXISTS mockups (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			zip_file TEXT NOT NULL,
			entry_file TEXT,
			preview_file TEXT,
			file_count INTEGER NOT NULL DEFAULT 0,
			total_bytes BIGINT NOT NULL DEFAULT 0,
			zip_bytes BIGINT NOT NULL DEFAULT 0,
			content_text TEXT,
			memo TEXT,
			uploaded_by TEXT,
			uploaded_at TEXT NOT NULL,
			deleted_by TEXT,
			deleted_at TEXT,
			previous_id TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_mockups_previous_id ON mockups (previous_id);
	`},
	// おしながき用の説明書き。資料の説明はプロジェクトごとに違うため、文書ではなく紐づけ表に持つ
	{version: 8, sql: `
		ALTER TABLE project_documents ADD COLUMN IF NOT EXISTS note TEXT;
		ALTER TABLE project_folders ADD COLUMN IF NOT EXISTS note TEXT;
	`},
	// 機能のOn/Off等、管理画面から変えられる設定
	{version: 9, sql: `
		CREATE TABLE IF NOT EXISTS app_settings (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_by TEXT,
			updated_at TEXT NOT NULL
		);
	`},
	// 一覧を「最後に触ったものが左上」にするための列(v18相当)。
	// 既存の行は登録時刻で埋める(これまで触った時刻を持っていないため)
	{version: 10, sql: `
		ALTER TABLE mockups ADD COLUMN IF NOT EXISTS updated_at TEXT;
		UPDATE mockups SET updated_at = uploaded_at WHERE updated_at IS NULL;
		CREATE INDEX IF NOT EXISTS idx_mockups_updated_at ON mockups (updated_at);
	`},
	// 版をまたいで変わらない共有用のID(v19相当)。
	// 既存の文書へのAlias付与は、サーバ起動時のバックフィルで行う
	{version: 11, sql: `
		CREATE TABLE IF NOT EXISTS document_aliases (
			alias TEXT PRIMARY KEY,
			document_id TEXT NOT NULL UNIQUE,
			created_at TEXT NOT NULL
		);
	`},
	// 利用者単位のセッション切断(v20相当)。
	// audit_log に「人」が対象の操作を残せるようにし、切断した時刻を覚える表を足す
	// (これより前にログインしたセッション・発行した引換券を通さない。lib/sessions.js 参照)
	{version: 12, sql: `
		ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS target_user TEXT;
		ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS detail TEXT;
		CREATE INDEX IF NOT EXISTS idx_audit_log_action_created ON audit_log (action, created_at);
		CREATE TABLE IF NOT EXISTS session_revocations (
			user_identifier TEXT PRIMARY KEY,
			revoked_at TEXT NOT NULL,
			revoked_by TEXT
		);
	`},
	// Miroとの連携(SQLiteの v21 相当)。資料をMiroのボードへ並べ、版の更新を反映するための記録
	{version: 13, sql: `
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
		-- プロジェクトごとの連動(ボード上の枠)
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
			frame_x DOUBLE PRECISION,
			frame_y DOUBLE PRECISION,
			frame_width DOUBLE PRECISION,
			frame_height DOUBLE PRECISION,
			-- 同期している台と、その期限(複数台で同じプロジェクトを同時に同期しないための順番取り)
			sync_lock_owner TEXT,
			sync_lock_until TEXT,
			-- 枠の中に置いたフォルダの見出し(文字の項目のID。JSONの配列)。資料を片付けるときに一緒に消す
			header_ids TEXT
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
			x DOUBLE PRECISION,
			y DOUBLE PRECISION,
			width DOUBLE PRECISION,
			height DOUBLE PRECISION,
			updated_by TEXT,
			updated_at TEXT,
			PRIMARY KEY (project_id, alias)
		);
	`},
	// Miro に並べる型と、置いた位置の記憶(SQLite の v21 に後から足した列)。「元の型に戻す」と、人が動かしたかの見分けに使う
	{version: 14, sql: `
		ALTER TABLE miro_projects ADD COLUMN IF NOT EXISTS layout TEXT;
		ALTER TABLE miro_projects ADD COLUMN IF NOT EXISTS layout_plan TEXT;
		ALTER TABLE miro_projects ADD COLUMN IF NOT EXISTS layout_undo TEXT;
		ALTER TABLE miro_items ADD COLUMN IF NOT EXISTS placed_x DOUBLE PRECISION;
		ALTER TABLE miro_items ADD COLUMN IF NOT EXISTS placed_y DOUBLE PRECISION;
	`},
	// 最後に Miro 側を見回った時刻(複数台で同じ間隔のうちに 2 回見回らないため。SQLite の v21 に後から足した列)
	{version: 15, sql: `
		ALTER TABLE miro_projects ADD COLUMN IF NOT EXISTS last_checked_at TEXT;
	`},
	// プロジェクトの説明(空でもよい。SQLite の v21 に後から足した列)
	{version: 16, sql: `
		ALTER TABLE projects ADD COLUMN IF NOT EXISTS description TEXT;
	`},
	// Miro への書き出し(自動の同期をやめ、頼まれたときに毎回新しいフレームへ書き出す)。SQLite の v21 に後から足した表・列
	{version: 17, sql: `
		ALTER TABLE miro_projects ADD COLUMN IF NOT EXISTS last_export_id TEXT;
		ALTER TABLE miro_items ADD COLUMN IF NOT EXISTS frame_id TEXT;
		CREATE TABLE IF NOT EXISTS miro_exports (
			id TEXT PRIMARY KEY,
			project_id TEXT NOT NULL,
			board_id TEXT NOT NULL,
			anchor_kind TEXT NOT NULL,
			anchor_name TEXT,
			anchor_item_id TEXT,
			title TEXT,
			request TEXT,
			state TEXT NOT NULL,
			frames TEXT,
			cards TEXT,
			documents TEXT,
			placed INTEGER,
			skipped INTEGER,
			failed INTEGER,
			error TEXT,
			created_by TEXT,
			created_at TEXT NOT NULL,
			finished_at TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_miro_exports_project ON miro_exports (project_id, created_at);
	`},
	// Miro への書き出しをプロジェクトに縛らない(文書 ID だけで頼める)。手直しは書き出しの記録ごと(SQLite の v21 に後から足した表・列)
	{version: 18, sql: `
		ALTER TABLE miro_exports ALTER COLUMN project_id DROP NOT NULL;
		ALTER TABLE miro_exports ADD COLUMN IF NOT EXISTS decorations TEXT;
		ALTER TABLE miro_exports ADD COLUMN IF NOT EXISTS lock_owner TEXT;
		ALTER TABLE miro_exports ADD COLUMN IF NOT EXISTS lock_until TEXT;
		CREATE INDEX IF NOT EXISTS idx_miro_exports_created ON miro_exports (created_by, created_at);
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
			x DOUBLE PRECISION,
			y DOUBLE PRECISION,
			width DOUBLE PRECISION,
			height DOUBLE PRECISION,
			updated_by TEXT,
			updated_at TEXT,
			PRIMARY KEY (export_id, alias)
		);
	`},
	// 管理画面の利用者の最終ログインと、監査ログ(全員ぶん)の結果・経路・IP(SQLite の v21 に後から足した列)
	{version: 19, sql: `
		ALTER TABLE allowed_users ADD COLUMN IF NOT EXISTS last_login_at TEXT;
		ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS target TEXT;
		ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS result TEXT;
		ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS via TEXT;
		ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS key_role TEXT;
		ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS ip TEXT;
		CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log (created_at);
	`},
	// APIキーを最後に使ったクライアント(User-Agent。SQLite の v21 に後から足した列)
	{version: 20, sql: `
		ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS last_client TEXT;
	`},
	// 作業の手引き(AI が作業を始める前に読む、資料の目次。lib/work-guides.js)。scope は "global" かプロジェクトのID
	{version: 21, sql: `
		CREATE TABLE IF NOT EXISTS work_guides (
			scope TEXT PRIMARY KEY,
			markdown TEXT NOT NULL,
			updated_by TEXT,
			updated_at TEXT NOT NULL
		);
	`},
	// 文書の本文を documents から document_contents へ分ける(SQLite の v22 相当。理由は app/lib/db.js の document_contents の注)。
	// Postgres は大きな値を行の外(TOAST)に置くので SQLite ほどは遅くならないが、SQL を SQLite と同じにするためそろえる。
	// 本文の pg_trgm の索引もこちらへ移す。アーカイブ済みも含めて張る(documents の deleted_at では絞れないため。
	// アーカイブの検索も索引で引けるようになる)
	{version: 22, sql: `
		CREATE TABLE IF NOT EXISTS document_contents (
			document_id TEXT PRIMARY KEY,
			content_text TEXT
		);
		INSERT INTO document_contents (document_id, content_text)
		SELECT id, content_text FROM documents
		ON CONFLICT (document_id) DO NOTHING;
		DROP INDEX IF EXISTS idx_documents_content_text_trgm;
		ALTER TABLE documents DROP COLUMN IF EXISTS content_text;
		CREATE INDEX IF NOT EXISTS idx_document_contents_content_text_trgm ON document_contents USING gin (content_text gin_trgm_ops);
	`},
	// v23: APIキーの権限に audit(監査ログを読むだけ。lib/api-keys.js の注)を足す。
	// 名前を付けずに書いた CHECK は、Postgres が api_keys_role_check と名付ける
	{version: 23, sql: `
		ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_role_check;
		ALTER TABLE api_keys ADD CONSTRAINT api_keys_role_check CHECK (role IN ('readonly', 'readwrite', 'audit'));
	`}
];

/**
 * Postgresスキーマを用意する。schema_migrations で適用済みバージョンを管理し、
 * 未適用のマイグレーションだけを version昇順にトランザクション内で適用する
 * (DDLと適用記録を1トランザクションにまとめ、途中失敗時は全体をロールバックする)。
 * datastore.init()(postgresバックエンド)から起動時に呼ばれる。
 */
module.exports.ensureSchema = async (ds) => {
	await ds.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
	const row = await ds.get("SELECT COALESCE(MAX(version), 0) AS current FROM schema_migrations");
	const current = Number(row.current);
	for (const migration of MIGRATIONS) {
		if (migration.version <= current) {
			continue;
		}
		await ds.transaction(async (tx) => {
			await tx.exec(migration.sql);
			await tx.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [migration.version, new Date().toISOString()]);
		});
		logger.info({version: migration.version}, "postgres migration applied");
	}
};

module.exports.MIGRATIONS = MIGRATIONS;
module.exports.PG_SCHEMA_DDL = PG_SCHEMA_DDL;

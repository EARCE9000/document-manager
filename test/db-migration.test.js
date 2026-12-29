/*!
 * db-migration.test.js : スキーマ最新化(マイグレーション)でデータが失われないことの検証
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * 実行: リポジトリ直下で `npm test`
 *
 * 背景: SQLiteはバージョンごとにファイルを分け、最新化時に旧ファイルの各テーブルを
 * 新ファイルへコピーして移す方式。コピー対象の列挙から表が漏れると、その表のデータは
 * 最新化のたびに消える。特に app_settings(機能のOn/Off。例: モックアップ機能)は
 * 「最新化したら設定が既定へ戻る」という形で表面化していたため、ここで回帰を防ぐ。
 *
 * db.js はrequire時にDATA_DIRを見て初期化・移行まで済ませるシングルトンのため、
 * DATA_DIRを変えた検証は同一プロセスでは行えない。子プロセスでrequireして動かす。
 */

const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");

const APP_DIR = path.join(__dirname, "..", "app");
const DB_JS = path.join(APP_DIR, "lib", "db.js");
const Database = require("../app/node_modules/better-sqlite3");

// 指定したDATA_DIRで db.js をrequireして初期化/移行を走らせ、WALを畳んでから閉じる。
// (WALを畳んでおくと、.sqlite 単体のコピーで全データが入った状態になる)
const initDbInDir = (dataDir) => {
	const code = `const db=require(${JSON.stringify(DB_JS)});try{db.pragma("wal_checkpoint(TRUNCATE)")}catch(e){};db.close();`;
	execFileSync(process.execPath, ["-e", code], {
		env: {...process.env, DATA_DIR: dataDir, DATABASE_BACKEND: "sqlite", LOG_LEVEL: "error"},
		stdio: "pipe"
	});
};

const versionFiles = (dbDir) => fs.readdirSync(dbDir)
	.map((f) => /^document_manager_v(\d+)\.sqlite$/.exec(f))
	.filter(Boolean)
	.map((m) => Number(m[1]));

// 表を足したときに、移行のコピー対象へ入れ忘れる事故を防ぐ。1つ前の版の**すべての表**に行を入れ、
// 最新化のあとも残っていることを確かめる(新しく足した表は、移行元に無いので空のままでよい)
test("最新化で、すべての表の行が引き継がれる", () => {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-mig-all-"));
	const dbDir = path.join(dataDir, "db");
	try {
		initDbInDir(dataDir);
		const current = Math.max(...versionFiles(dbDir));
		const currentPath = path.join(dbDir, `document_manager_v${current}.sqlite`);
		const previousPath = path.join(dbDir, `document_manager_v${current - 1}.sqlite`);
		fs.copyFileSync(currentPath, previousPath);

		const old = new Database(previousPath);
		// 全文検索の索引(仮想表とその内部表)と、移行の対象外の表(セッション。版が上がると空になる約束)は除く
		const tables = old.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'documents_fts%' AND name <> 'sessions'").all();
		const counts = {};
		for (const {name} of tables) {
			const columns = old.prepare(`PRAGMA table_info(${name})`).all();
			// 列の型に合う値を入れる(主キーの CHECK (id = 1) にも合うよう、数値は 1。
			// role は CHECK で決まった値しか入らないので、どちらの表でも通る readonly にする)
			const values = columns.map((column) => (column.name === "role" ? "readonly"
				: /INT|REAL|NUM/i.test(column.type) ? 1 : `v_${name}_${column.name}`));
			old.prepare(`INSERT INTO ${name} (${columns.map((c) => c.name).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...values);
			counts[name] = old.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n;
		}
		old.pragma("wal_checkpoint(TRUNCATE)");
		old.close();
		for (const suffix of ["", "-wal", "-shm"]) {
			try { fs.rmSync(currentPath + suffix); } catch {}
		}

		initDbInDir(dataDir);

		const neu = new Database(currentPath, {readonly: true});
		try {
			// この版で新しく足した表は、移行元(1つ前の版)には無い。ここでは1つ前の版を最新と同形で作っているため、
			// 新しい表にも行が入っているが、移行では空で作る約束なので数えない
			// (v22 からは全部の表を写すので、ここに入れる表は無い)
			const addedInThisVersion = new Set([]);
			for (const [name, expected] of Object.entries(counts)) {
				if (addedInThisVersion.has(name)) continue;
				const actual = neu.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n;
				assert.equal(actual, expected, `表 ${name} の行が最新化で失われている(db.js の MIGRATIONS[${current}] にコピーを足すこと)`);
			}
		} finally {
			neu.close();
		}
	} finally {
		try { fs.rmSync(dataDir, {recursive: true, force: true, maxRetries: 3}); } catch {}
	}
});

// v22: 文書の本文を documents から document_contents へ分けた。v21 の形(documents に content_text がある)の
// ファイルから最新化して、本文が移り、全文検索の索引がアクティブな文書の分だけ作り直されることを確かめる
test("v21 から最新化すると、本文が document_contents へ移り、全文検索の索引が作り直される", () => {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-mig-v22-"));
	const dbDir = path.join(dataDir, "db");
	try {
		initDbInDir(dataDir);
		const current = Math.max(...versionFiles(dbDir));
		assert.ok(current >= 22);
		const currentPath = path.join(dbDir, `document_manager_v${current}.sqlite`);
		const v21Path = path.join(dbDir, "document_manager_v21.sqlite");
		fs.copyFileSync(currentPath, v21Path);

		// v21 の形にする: documents に本文の列があり、document_contents は無い。全文検索の索引も v21 のまま持っている
		const old = new Database(v21Path);
		old.exec("DROP TABLE document_contents");
		old.exec("ALTER TABLE documents ADD COLUMN content_text TEXT");
		const insert = old.prepare("INSERT INTO documents (id, entry_file, size, uploaded_at, deleted_at, memo, content_text) VALUES (?, ?, 0, ?, ?, ?, ?)");
		insert.run("doc-active", "active.md", "2026-12-01T00:00:00Z", null, "メモ", "アクティブな文書の本文です");
		insert.run("doc-archived", "archived.md", "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z", null, "アーカイブ済みの本文です");
		insert.run("doc-empty", "image.png", "2026-12-02T00:00:00Z", null, null, null);
		old.prepare("INSERT INTO documents_fts (id, entry_file, content_text) VALUES (?, ?, ?)").run("doc-active", "active.md", "アクティブな文書の本文です");
		old.prepare("INSERT INTO document_tags (document_id, tag) VALUES (?, ?)").run("doc-active", "設計");
		old.pragma("wal_checkpoint(TRUNCATE)");
		old.close();
		for (const suffix of ["", "-wal", "-shm"]) {
			try { fs.rmSync(currentPath + suffix); } catch {}
		}

		initDbInDir(dataDir);

		// 途中のファイル(*.migrating)は残らない
		assert.deepEqual(fs.readdirSync(dbDir).filter((f) => f.includes(".migrating")), []);
		const neu = new Database(currentPath, {readonly: true});
		try {
			const documentColumns = neu.prepare("PRAGMA table_info(documents)").all().map((c) => c.name);
			assert.ok(!documentColumns.includes("content_text"), "documents に本文の列が残っていない");
			const contents = Object.fromEntries(neu.prepare("SELECT document_id, content_text FROM document_contents").all().map((r) => [r.document_id, r.content_text]));
			assert.deepEqual(contents, {
				"doc-active": "アクティブな文書の本文です",
				"doc-archived": "アーカイブ済みの本文です",
				"doc-empty": null
			});
			const doc = neu.prepare("SELECT entry_file, memo, deleted_at FROM documents WHERE id = ?").get("doc-active");
			assert.deepEqual({...doc}, {entry_file: "active.md", memo: "メモ", deleted_at: null});
			assert.equal(neu.prepare("SELECT COUNT(*) AS n FROM document_tags").get().n, 1);
			// 索引はアクティブな文書だけ。本文で引ける(3 文字以上の語は FTS の trigram で引く)
			const ftsIds = neu.prepare("SELECT id FROM documents_fts ORDER BY id").all().map((r) => r.id);
			assert.deepEqual(ftsIds, ["doc-active", "doc-empty"]);
			const hit = neu.prepare("SELECT id FROM documents_fts WHERE documents_fts MATCH ?").all('"文書の本文"').map((r) => r.id);
			assert.deepEqual(hit, ["doc-active"]);
		} finally {
			neu.close();
		}
		// 旧ファイルはそのまま残る(すぐ戻せるように)
		assert.ok(fs.existsSync(v21Path));
	} finally {
		try { fs.rmSync(dataDir, {recursive: true, force: true, maxRetries: 3}); } catch {}
	}
});

// v23: APIキーの権限に audit(監査ログを読むだけ)を足した。SQLite は CHECK を後から変えられないので、
// v22 の形(role が readonly/readwrite だけの CHECK)のファイルから最新化して、キーが残り、audit が入るようになることを確かめる
test("v22 から最新化すると、APIキーが残り、audit のキーを入れられるようになる", () => {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-mig-v23-"));
	const dbDir = path.join(dataDir, "db");
	try {
		initDbInDir(dataDir);
		const current = Math.max(...versionFiles(dbDir));
		assert.ok(current >= 23);
		const currentPath = path.join(dbDir, `document_manager_v${current}.sqlite`);
		const v22Path = path.join(dbDir, "document_manager_v22.sqlite");
		fs.copyFileSync(currentPath, v22Path);

		// v22 の形にする: api_keys の CHECK に audit が無い
		const old = new Database(v22Path);
		const createSql = old.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'api_keys'").get().sql;
		assert.ok(createSql.includes("'readonly', 'readwrite', 'audit'"));
		old.exec("DROP TABLE api_keys");
		old.exec(createSql.replace("'readonly', 'readwrite', 'audit'", "'readonly', 'readwrite'"));
		const insertKey = old.prepare("INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
		insertKey.run("key-rw", "rw", "hash-rw", "readwrite", "someone@example.com", "2026-12-01T00:00:00Z", "2027-12-01T00:00:00Z");
		assert.throws(() => insertKey.run("key-audit", "audit", "hash-audit", "audit", "someone@example.com", "2026-12-01T00:00:00Z", "2027-12-01T00:00:00Z"), /CHECK/);
		old.pragma("wal_checkpoint(TRUNCATE)");
		old.close();
		for (const suffix of ["", "-wal", "-shm"]) {
			try { fs.rmSync(currentPath + suffix); } catch {}
		}

		initDbInDir(dataDir);

		const neu = new Database(currentPath);
		try {
			assert.deepEqual(neu.prepare("SELECT id, role FROM api_keys").all().map((r) => ({...r})), [{id: "key-rw", role: "readwrite"}]);
			neu.prepare("INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
				.run("key-audit", "audit", "hash-audit", "audit", "someone@example.com", "2026-12-01T00:00:00Z", "2027-12-01T00:00:00Z");
			assert.equal(neu.prepare("SELECT role FROM api_keys WHERE id = ?").get("key-audit").role, "audit");
			// 知らない値は、これまでどおり断る
			assert.throws(() => neu.prepare("INSERT INTO api_keys (id, label, key_hash, role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
				.run("key-admin", "admin", "hash-admin", "admin", "someone@example.com", "2026-12-01T00:00:00Z", "2027-12-01T00:00:00Z"), /CHECK/);
		} finally {
			neu.close();
		}
		assert.ok(fs.existsSync(v22Path));
	} finally {
		try { fs.rmSync(dataDir, {recursive: true, force: true, maxRetries: 3}); } catch {}
	}
});

test("最新化でapp_settings(機能On/Off)が引き継がれる", () => {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-mig-"));
	const dbDir = path.join(dataDir, "db");
	try {
		// 1) まず最新スキーマのDBを作る
		initDbInDir(dataDir);
		const current = Math.max(...versionFiles(dbDir));
		assert.ok(current >= 18, "app_settingsが存在するv18以降で検証する");
		const previous = current - 1;
		const currentPath = path.join(dbDir, `document_manager_v${current}.sqlite`);
		const previousPath = path.join(dbDir, `document_manager_v${previous}.sqlite`);

		// 2) 最新DBを「1つ前のバージョン」ファイルとして複製し、機能ONを書き込む
		//    (スキーマは最新と同形。移行はコピー対象の列挙だけが問題なので、これで十分検証できる)
		fs.copyFileSync(currentPath, previousPath);
		const old = new Database(previousPath);
		old.prepare("INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)")
			.run("mockups.enabled", "true", "tester", new Date().toISOString());
		old.pragma("wal_checkpoint(TRUNCATE)");
		old.close();

		// 3) 最新DBと付随WALを消して、previous→current の移行を強制する
		for (const suffix of ["", "-wal", "-shm"]) {
			try { fs.rmSync(currentPath + suffix); } catch {}
		}

		// 4) 再初期化 → 最新化(移行)が走る
		initDbInDir(dataDir);

		// 5) 最新DBに設定が引き継がれていること(これが欠けていると最新化のたびにOffへ戻る)
		const neu = new Database(currentPath, {readonly: true});
		const row = neu.prepare("SELECT value FROM app_settings WHERE key = ?").get("mockups.enabled");
		neu.close();
		assert.ok(row, "移行後も app_settings の行が残っている");
		assert.equal(row.value, "true", "モックアップ機能のOnが最新化後も保持される");
	} finally {
		try { fs.rmSync(dataDir, {recursive: true, force: true, maxRetries: 3}); } catch {}
	}
});

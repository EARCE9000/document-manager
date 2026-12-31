/*!
 * server.js : Document Manager
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 */

const path = require("path");
const fs = require("fs");
const _modulename = path.basename(require.main.filename);

const logger = require("./lib/logger.js")(_modulename);

// VERSION INFO
let versionInfo = null;
try { versionInfo = JSON.parse(fs.readFileSync('./VERSION.json', 'utf8')); } catch (err) {}
logger.info(versionInfo, "Version Information");

// API BASE_URL_PATH
const BASE_URL_PATH = process.env.BASE_URL_PATH || "/";
logger.info({BASE_URL_PATH}, "environment information");

// Listen Port
const LISTEN_PORT = process.env.LISTEN_PORT || 8080;
logger.info({LISTEN_PORT}, "environment information");

// Data directory (documents storage, mounted volume)
// res.sendFile()は絶対パスを要求するため、DATA_DIRが相対パス(ローカル開発時のDATA_DIR=../data等)
// で指定された場合に備えて絶対パスへ解決しておく
const DATA_DIR = path.resolve(process.env.DATA_DIR || "/data");
const DOCUMENTS_DIR = path.join(DATA_DIR, "documents");
logger.info({DOCUMENTS_DIR}, "environment information");

// 文書ファイルの保存先(ローカルディスク/S3)。STORAGE_BACKEND環境変数で切り替える(既定はローカルディスク)
const Storage = require("./lib/storage.js");
if (Storage.STORAGE_BACKEND !== "s3") {
	fs.mkdirSync(DOCUMENTS_DIR, {recursive: true});
}
const storage = Storage.createStorage(DOCUMENTS_DIR);


const express = require('express');
const app = new express();
const server = require('http').createServer(app);

// ReverseProxy(Apache等)配下で動くことを前提に X-Forwarded-* を信頼する。
// これが無いと req.protocol がプロキシ経由のHTTPホップを見て「非HTTPS」と
// 誤認し、OIDCコールバックURLの組み立てやSecure Cookieの挙動に影響する。
app.set('trust proxy', 1);

// すべての応答に付ける防御ヘッダー。setHTTPHeaders は各ルートが個別に呼ぶもので、
// 静的配信(express.static)には届かない = 画面本体(index.html)が無防備になるため、
// ここでミドルウェアとして入れる。
//   - X-Frame-Options: 画面を外部サイトのiframeに埋め込ませない(ログイン済みの利用者に
//     気づかせないまま操作させる攻撃を防ぐ)。アプリ自身のiframe(プレビュー・draw.ioビューア)は
//     同一オリジンなので影響しない
//   - Referrer-Policy: 外部サイトへ遷移するとき、文書IDを含むURLを渡さない
// CSPはここでは出さない。形式ごとに必要な内容が違い(html/svgはscript-src 'none'、
// draw.ioビューアは専用のもの、txtやpdfには付けない)、一律に出すと上書き合戦になる
app.use((req, res, next) => {
	res.setHeader("X-Frame-Options", "SAMEORIGIN");
	res.setHeader("Referrer-Policy", "same-origin");
	next();
});

// Apache等のProxyPass設定でX-Forwarded-Protoが転送されていない環境では、上記のtrust proxy
// があっても req.protocol/req.secure が常に「非HTTPS」と誤判定される(本番環境で実際に発生:
// redirect_uri_mismatchの原因になったほか、express-sessionはcookie.secure:trueの場合
// req.secureがfalseだとSet-Cookie自体を送らないため、ログインセッションが一切機能しなく
// なっていた)。OIDC_REDIRECT_URIがhttpsで始まっていれば、このアプリは常にHTTPS配下で
// 動く前提として、プロキシから届くヘッダーに関係なくX-Forwarded-Protoをhttpsとして扱う。
const OIDC_REDIRECT_URI_FOR_PROXY = process.env.OIDC_REDIRECT_URI || "";
if (OIDC_REDIRECT_URI_FOR_PROXY.startsWith("https://")) {
	logger.info("OIDC_REDIRECT_URI is https: forcing X-Forwarded-Proto=https for req.secure detection");
	app.use((req, res, next) => {
		req.headers["x-forwarded-proto"] = "https";
		next();
	});
}

// multipartのパース(express-fileupload)はアップロード先のルートにだけ限定して適用する。
// 認証チェック(requireAuth/requireWrite)より後ろに置くことで、未認証のリクエストは
// ファイル本体の読み取り自体が始まる前に401/403で弾かれるようにする(サイズ上限チェックは
// api/documents ルート側でfileUpload()自体に持たせている。UPLOAD_MAX_BYTES参照)
const fileUpload = require('express-fileupload');
// 1ファイルあたりのアップロード上限(バイト)。既定256MB
const UPLOAD_MAX_BYTES = Number(process.env.UPLOAD_MAX_BYTES || 256 * 1024 * 1024);

// セッション管理(express-session)。Cookieの寿命(maxAge)をOIDCプロバイダが発行する
// access_token自体のTTLから切り離すことで、短命なaccess_token(プロバイダ依存)でも
// ブラウザ側のログイン状態を安定して維持できるようにする。
const session = require('express-session');
const oidc = require('openid-client');

// セッションの保存先。既定のMemoryStore(プロセス内メモリ)はプロセス再起動でセッションが
// 消えるうえ、複数インスタンス(ECS/Cloud Run等の水平スケール・ローリングデプロイ)で
// 共有されないため、永続ストアに置き換える。DATABASE_BACKEND環境変数で保存先を切り替える
// (既定はsqlite。将来postgres等を追加すれば全インスタンスでセッションを共有できる)
const {createSessionStore} = require('./lib/session-store.js');

const SESSION_SECRET = process.env.SESSION_SECRET || "";
if (SESSION_SECRET === "") {
	logger.warn("SESSION_SECRET is not set. generating a random value (sessions will be invalidated on every restart)");
}
// ログイン状態の寿命。ログイン時点からの絶対時間で、操作しても延びない(rollingは使わない)。
// 16時間にしているのは、朝ログインしてその日のうちに作業を終える使い方で、途中で切れて
// 作業中の入力が飛ぶのを避けるため。短くしたい場合は SESSION_MAX_AGE_HOURS で上書きする。
// 既定値を変えるときは deploy/compose.yml と compose.env.example も合わせること
// (ずれると「入れたはずの設定が効かない」ことになる。test/deploy.test.js で見ている)
const SESSION_MAX_AGE_MS = Number(process.env.SESSION_MAX_AGE_HOURS || 16) * 60 * 60 * 1000;

// SQLite のファイルを詰める(VACUUM)。詰めている間はメンテナンス中にする(下の static の後ろの扱い)
const Vacuum = require("./lib/vacuum.js");

const sessionMiddleware = session({
	store: createSessionStore(session),
	secret: SESSION_SECRET || oidc.randomState(),
	resave: false,
	saveUninitialized: false,
	cookie: {
		path: '/',
		httpOnly: true,
		// trust proxy(+上記のX-Forwarded-Proto強制)と組み合わせ、HTTPS配下ではSecure Cookieに
		// なる('auto')。secure:true固定だと、req.secureがfalseの場合にexpress-sessionが
		// Set-Cookie自体を送らなくなるため使わないこと。
		secure: 'auto',
		sameSite: 'lax',
		maxAge: SESSION_MAX_AGE_MS
	}
});
app.use((req, res, next) => {
	// SQLite のファイルを詰めている間(./lib/vacuum.js)は、セッションを読まない(セッションも同じファイルの表にあるため)。
	// その間に通すのは画面の殻・_ping・api/maintenance だけで、どれもセッションを使わない(下のメンテナンス中の扱い)
	if (Vacuum.isRunning()) return next();
	sessionMiddleware(req, res, next);
});

/**
 * セッションに書いた値を、保存し終えるまで待つ。リダイレクトの直前に使う。
 * express-session は保存を待たずに応答のヘッダー(302 の行き先)を先に送るので、保存が非同期の
 * PostgreSQL では、ブラウザが次の URL を開いた時点でまだ保存されていないことがある
 * (ログインや Miro 連携の戻りで、覚えたはずの値が無い・ログインしていない扱いになる)
 */
const saveSession = (req) => new Promise((resolve, reject) => {
	req.session.save((err) => (err ? reject(err) : resolve()));
});

// アクセスログ(標準出力)。1リクエスト1行で method/url/status/所要時間/接続元IP/
// ログイン済みユーザー識別子 を記録する。疎通確認と監査の両方を兼ねる。
// (session ミドルウェアの後に置くことで req.session.user を参照できる)
app.use((req, res, next) => {
	const startNs = process.hrtime.bigint();
	res.on("finish", () => {
		const durationMs = Math.round(Number(process.hrtime.bigint() - startNs) / 1e6);
		logger.info({
			method: req.method,
			url: req.originalUrl,
			status: res.statusCode,
			durationMs,
			ip: req.ip,
			// 誰の要求か。**APIキー経由でも残す**(以前はブラウザのログインからしか取っておらず、
			// キーでの参照は誰のものか追えなかった)。認証を通った利用者を優先し、無ければ
			// セッションに残っている名前を出す(切断された利用者が試し続けている、等が見える)
			user: req.authData?.user_identifier ?? ((req.session && req.session.user) ? req.session.user.identifier : null),
			// APIキー経由なら、どのキーか(発行時に付けた用途。キー本体ではない)。画面からの操作は null
			apiKey: req.authData?.viaApiKey ?? null,
			// どのクライアント(AIエージェント用Skillのバージョン等)からの呼び出しかを追えるようにする
			userAgent: req.headers["user-agent"] || null,
			// Cookie到達性の診断用(セッションが引き継がれない不具合の切り分けに使う)
			hasCookieHeader: req.headers.cookie != null,
			// セッションIDはそれ自体がログインの鍵なので、ログには出さない
			// (ログを読める人が、他人になりすませてしまう)。同じセッションかどうかを
			// 見分けられれば診断には足りるので、元へ戻せない目印に置き換えている
			sessionId: req.sessionID == null ? null : Sessions.handleOf(req.sessionID),
			secure: req.secure
		}, "access");
	});
	next();
});

app.use(express.json({limit: '50mb'}));
app.use(express.urlencoded({extended: false}));

// 図を描くビューアのページ(drawio / mermaid)へ付けるCSP。static配信より前に置いてヘッダーを足す。
// どちらの図も**ラベルにHTMLを書ける**ため、図の中身は信用できない入力として扱う。
// スクリプトの出どころを自分自身に限定し、図に仕込まれたもの(インラインのイベントハンドラ等)が
// 動かないようにする。ビューア側のスクリプトを全て外部ファイルに分けているのはこのため。
// (iframeのsandboxでオリジンごと落とす手も取れるが、オリジンを持たない文書では
//  ビューア本体のスクリプトを読み込めないため、同一オリジンのままCSPで閉じる)
const DIAGRAM_VIEWER_CSP = [
	"default-src 'none'",
	// default-src では frame-ancestors は制限されないため個別に指定する
	// (このページを外部サイトのiframeに埋め込ませない)
	"frame-ancestors 'self'",
	"script-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"font-src 'self' data:",
	"connect-src 'self'",
	"base-uri 'none'",
	"form-action 'none'"
].join("; ");
/**
 * 共有リンクで挟む「包むページ」のCSP。
 *
 * このページは文書の中身をiframeで出すため、frame-src が要る。
 * default-src 'none' のままだと**枠が空のまま**になる(実際にそうなった。
 * スクリプトもfetchも通るので、見た目は読み込み中のまま止まるだけで気づきにくい)。
 * 図のビューアは自分で描くのでiframeを使わない。緩めるのはこのページだけに留める
 */
const ALIAS_VIEWER_CSP = `${DIAGRAM_VIEWER_CSP}; frame-src 'self'`;
// 管理の画面。スクリプトは自分のファイルだけ(admin.html・admin-page.js・admin/admin.js)。
// 監査ログや利用者の一覧には、利用者が書いた文字(文書の名前など)が出るので、紛れ込んだ物が動かないように閉じておく
const ADMIN_PAGE_CSP = DIAGRAM_VIEWER_CSP.replace("form-action 'none'", "form-action 'self'");
const VIEWER_PAGE_CSP = {
	'drawio-viewer.html': DIAGRAM_VIEWER_CSP,
	'mermaid-viewer.html': DIAGRAM_VIEWER_CSP,
	'alias-viewer.html': ALIAS_VIEWER_CSP,
	'admin.html': ADMIN_PAGE_CSP
};
for (const [page, csp] of Object.entries(VIEWER_PAGE_CSP)) {
	app.get(BASE_URL_PATH + page, (req, res) => {
		res.setHeader("Content-Security-Policy", csp);
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.sendFile(path.join(__dirname, 'static', page));
	});
}

// static contents (frontend shell; actual data access is gated by requireAuth on api/*)
app.use(express.static(path.join(__dirname, 'static')));

/*
	メンテナンス中(SQLite のファイルを詰めている間。./lib/vacuum.js)。共通アーキテクチャ「構成」の sqlite_vacuum のメンテナンス中。
	データベースを読み書きする要求は、どれも 503 で断る(ログインの確かめ・利用者の台帳・APIキーもデータベースにあるため、認証より前で断る)。
	通すのは、画面の殻(上の static)・_ping(生きているか)・api/maintenance(メンテナンス中か。認証なし)だけ。
	(api/version はデータベースを読まないが、前に置いた認証・回数の上限の段を通るので、通さない。フッターの版が出ないだけで、画面はメンテナンス中で覆う)
	  - API(api/...): 503 {code: "maintenance"} と Retry-After。画面はこれを見て、メンテナンス中の画面を出す(static/maintenance.js)
	  - それ以外の画面の要求(ログイン・共有リンクなど): メンテナンス中のページ(10 秒ごとに読み直し、終われば元の画面になる)
*/
const MAINTENANCE_MESSAGE = "メンテナンス中です(データベースのファイルを詰めています)。しばらくしてから、もう一度お試しください。";
const MAINTENANCE_PASS_PATHS = new Set([BASE_URL_PATH + "_ping", BASE_URL_PATH + "api/maintenance"]);
const sendMaintenance = (req, res) => {
	res.setHeader("Retry-After", "30");
	res.setHeader("Cache-Control", "no-store");
	// HTML を求める GET(ブラウザの画面の要求)だけページにする。API と、HTML を求めない要求は JSON
	const api = req.path.startsWith(BASE_URL_PATH + "api/");
	if (!api && req.method === "GET" && req.accepts(["json", "html"]) === "html") {
		renderMessagePage(res, {statusCode: 503, icon: "maintenance", iconColor: "#ee7800", title: "メンテナンス中",
			message: "データベースのメンテナンス中です<br>※数分かかることがあります。<br><br>完了すると自動で画面を読み直します。", refreshSeconds: 10});
		return;
	}
	res.status(503).json({error: MAINTENANCE_MESSAGE, code: "maintenance"});
};
app.use((req, res, next) => {
	if (!Vacuum.isRunning() || MAINTENANCE_PASS_PATHS.has(req.path)) return next();
	sendMaintenance(req, res);
});

// メンテナンス中か(認証なし。メンテナンス中は認証そのものができないため)。中身は、している理由と始めた時刻だけ
app.get(BASE_URL_PATH + 'api/maintenance', (req, res) => {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("X-Content-Type-Options", "nosniff");
	const running = Vacuum.isRunning();
	res.status(200).json({maintenance: running, reason: running ? "vacuum" : null, startedAt: running ? Vacuum.describe().startedAt : null});
});

const ApiKeys = require("./lib/api-keys.js");
const Sessions = require("./lib/sessions.js");
const {displayVersion} = require("./lib/version.js");

/**
 * いまのセッションでログインしている利用者(していなければ null)。
 *
 * **req.session.user を直接見ないこと。** 管理者に切断されたセッションは、行が残っていても
 * 通してはいけない(消した直後に処理中だった要求が、行を書き戻すことがある)。
 * セッションでの認証は、必ずここを通す
 */
const sessionUserOf = async (req) => {
	if (req.session?.user == null) return null;
	if (!await Sessions.isSessionAlive(req.session)) return null;
	return req.session.user.identifier;
};
const AllowedUsers = require("./lib/allowed-users.js");

// AUTH_DISABLED=true の間は認証を全てバイパスする(開発用。本番では未設定のこと)
const AUTH_DISABLED = /^(1|true)$/i.test(process.env.AUTH_DISABLED || "");
if (AUTH_DISABLED) {
	logger.warn("AUTH_DISABLED=true: 認証を無効化して起動しています(開発用途のみ)");
}
const DEV_AUTH_DATA = {user_identifier: "dev-user", role: AllowedUsers.ROLES.ADMIN};

// 権限の高さ。APIキーの発行(自分より上は発行できない)と、キーで使える権限の決定に使う
const API_KEY_ROLE_RANK = {
	[AllowedUsers.ROLES.READONLY]: 1,
	[AllowedUsers.ROLES.READWRITE]: 2,
	[AllowedUsers.ROLES.ADMIN]: 3
};
// 2 つの権限の低いほう(どちらかが知らない値なら readonly)
const lowerApiKeyRole = (keyRole, ownerRole) => {
	if (API_KEY_ROLE_RANK[keyRole] == null || API_KEY_ROLE_RANK[ownerRole] == null) return AllowedUsers.ROLES.READONLY;
	return API_KEY_ROLE_RANK[keyRole] <= API_KEY_ROLE_RANK[ownerRole] ? keyRole : ownerRole;
};

// resolveAuthは、requireAuthと同じ手順(Bearer APIキー→セッションの順)で認証情報を
// 解決するが、失敗しても401を返さずreq.authDataを未設定のまま次へ進める(このモジュールの
// 唯一の役割は、後段のレート制限で「認証済みかどうか」を判定できるようにすること)。
// 実際の認証必須化は従来通りrequireAuth(下部で定義)が担う
// datastore経由の認証判定(AllowedUsers/ApiKeys)がasyncになったため、この関数もasync。
// asyncミドルウェアの例外はExpress4では自動捕捉されずリクエストが宙吊りになるため、
// 全体をtry/catchで囲み、想定外エラー時は認証情報を付けず(=未認証扱いで)next()する
// (従来からresolveRole等がエラー時にnullを返し未認証扱いにしていた挙動を踏襲する)
const resolveAuth = async (req, res, next) => {
	try {
		if (AUTH_DISABLED) {
			req.authData = DEV_AUTH_DATA;
			next();
			return;
		}
		const authorizationHeader = req.headers.authorization || "";
		if (authorizationHeader.startsWith("Bearer ")) {
			const apiKey = authorizationHeader.slice("Bearer ".length).trim();
			const verifyResult = await ApiKeys.verifyApiKey(apiKey, {userAgent: req.headers["user-agent"]});
			if (verifyResult.status === "expired") {
				req.authError = {status: 401, body: {error: "APIキーの有効期限が切れています。新しいキーを発行してください。"}};
				next();
				return;
			}
			// キーで使える権限は、キーに記録した権限と、発行者のいまの権限の低いほう。
			// 権限を下げられた人のキーは、すぐ下がる(戻しても、発行したときの権限より上にはならない)。
			// 発行者が台帳から外れていれば、キーは通さない
			const ownerRole = verifyResult.status === "ok" ? await AllowedUsers.getRole(verifyResult.row.created_by) : null;
			if (ownerRole != null && verifyResult.row.role === ApiKeys.AUDIT_KEY_ROLE) {
				// 監査ログ用のキー(lib/api-keys.js の注)。強さの並び(lowerApiKeyRole)には入れない。
				// 全員ぶんの監査ログと利用者の一覧を読めるので、発行者がいまも管理者であるときだけ通す(下げられたら、すぐ止まる)。
				// 通す口は api/* の入口(AUDIT_KEY_ALLOWED_PATHS)が GET api/admin/audit・GET api/admin/users だけに絞る
				if (ownerRole !== AllowedUsers.ROLES.ADMIN) {
					req.authError = {status: 403, body: {error: "監査ログのキーは、発行した人が管理者のときだけ使えます", code: "admin_required"}};
					next();
					return;
				}
				const apiKeyRow = verifyResult.row;
				req.authData = {
					user_identifier: apiKeyRow.created_by,
					viaApiKey: apiKeyRow.label,
					role: ApiKeys.AUDIT_KEY_ROLE,
					auditKey: true,
					apiKeyId: apiKeyRow.id,
					notifiedBuild: apiKeyRow.notified_build ?? null
				};
			} else if (ownerRole != null) {
				const apiKeyRow = verifyResult.row;
				req.authData = {
					user_identifier: apiKeyRow.created_by,
					viaApiKey: apiKeyRow.label,
					role: lowerApiKeyRole(apiKeyRow.role, ownerRole),
					// 「サーバーが更新された」を1回だけ知らせるための情報(下記のミドルウェアで使う)。
					// 認証時の照会に相乗りしているため、この取得でクエリは増えていない
					apiKeyId: apiKeyRow.id,
					notifiedBuild: apiKeyRow.notified_build ?? null
				};
			}
			next();
			return;
		}
		const sessionUser = await sessionUserOf(req);
		if (sessionUser != null) {
			const role = await AllowedUsers.getRole(sessionUser);
			if (role != null) {
				req.authData = {user_identifier: sessionUser, role};
				// 最終アクセスを残す(5分に1回だけ書く)。SSEは数えない。タブを開いたままに
				// しているだけで繋ぎ直しが起き、「使われている」ように見えてしまうため
				if (!req.originalUrl.split("?")[0].endsWith("/api/documents/events")) {
					Sessions.touchLastSeen(req.session);
				}
			}
		}
		next();
	} catch (err) {
		logger.error(err, "::resolveAuth");
		next();
	}
};

// レート制限。/loginは総当たり対策のため未認証のまま厳しめの上限をかける。api/*は
// 未認証(総当たり・スクレイピング等の悪用が主目的)と認証済み(正規利用者・AI連携APIキー等)を
// 別枠にする。api/*は全リクエストが原則認証必須なため、未認証側の上限は低めのままでよい一方、
// 認証済み側は複数文書の一括操作等でまとまった量のリクエストが発生するAI連携の実利用を踏まえ、
// 大幅に緩めている(実機でのAI連携テスト中に旧来の一律300/5分へ到達した実績があったため。
// さらに 1000/5分 でも上限に当たる利用者が出たため、既定を 10000/5分 にし、管理画面と環境変数で変えられるようにした。
// 上限の決まり方と、上限に当たったときのログは lib/rate-limit.js)。
// 認証済み側は、trust proxy配下で複数利用者が同一IPに見える環境(社内共有ネットワーク等)でも
// 利用者ごとに正しく分離されるよう、IPではなく利用者識別子(APIキー発行者/ログインユーザー)で
// カウントする
//
// RATE_LIMIT_DISABLED=true の間は上限をかけない(開発・テスト用。本番では未設定のこと)。
// テストの通し実行は正規の利用者1人として数えられるため、本数が増えると上限に届き、
// 無関係なテストが429で落ちる(実際にそうなった。しかも落ちるのは後ろのテストなので
// 原因が分かりにくい)。本番の上限を緩めて誤魔化すのではなく、テスト側で切る
const {rateLimit} = require('express-rate-limit');
const RateLimit = require('./lib/rate-limit.js');
const RATE_LIMIT_DISABLED = /^(1|true)$/i.test(process.env.RATE_LIMIT_DISABLED || "");
if (RATE_LIMIT_DISABLED) {
	logger.warn("RATE_LIMIT_DISABLED=true: レート制限を無効化して起動しています(開発・テスト用途のみ)");
}
// 無効化時は素通しのミドルウェアに差し替える(上限ヘッダーも付かなくなる)
const rateLimiter = (options) => (RATE_LIMIT_DISABLED ? (req, res, next) => next() : rateLimit(options));
const RATE_LIMIT_MESSAGE = {error: "リクエストが多すぎます。しばらく待ってから再度お試しください。", code: "rate_limited"};
// api/* の上限(5 分あたり。未認証は IP ごと、認証済みは利用者ごと)。管理画面で保存した値 → 環境変数 → 既定
const rateLimitSettings = RateLimit.createLimitSettings({appSettings: require("./lib/app-settings.js")});
// 管理者が上限を見る・変える API は数えない(上限を下げすぎて自分も 429 になっても、管理画面から戻せるように)
const apiLimiters = RateLimit.createApiLimiters({limitOf: rateLimitSettings.limitOf, logger, disabled: RATE_LIMIT_DISABLED,
	exempt: (req) => req.authData?.role === AllowedUsers.ROLES.ADMIN
		&& ["/rate-limit", "/server-status/rate-limit"].some((p) => req.path === p || req.path.startsWith(p + "/"))});
const apiRateLimiterAnonymous = apiLimiters.anonymous;
const apiRateLimiterAuthenticated = apiLimiters.authenticated;
const loginRateLimiter = rateLimiter({
	windowMs: 15 * 60 * 1000,
	limit: 20,
	standardHeaders: 'draft-7',
	legacyHeaders: false,
	message: RATE_LIMIT_MESSAGE
});
// AIエージェント用クライアント(Skill同梱のdm_client)が古いとき、応答ヘッダーで新しい版を知らせる。
// クライアントはこれを見て、利用者(とそれを操作しているAI)へ更新を促す。
// 判定は User-Agent の "document-manager-skill/<版>" で行い、他の利用者には何も付けない
const SKILL_USER_AGENT = /^document-manager-skill\/(\d+)\.(\d+)\.(\d+)/;

// 数字3つの版を比較する(大きいほど新しい)。解釈できない版は比較しない
const parseVersion = (value) => {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(value || "").trim());
	return match == null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
};
const isOlder = (a, b) => {
	const left = parseVersion(a);
	const right = parseVersion(b);
	if (left == null || right == null) return false;
	for (let i = 0; i < 3; i++) {
		if (left[i] !== right[i]) return left[i] < right[i];
	}
	return false;
};

// 同梱クライアントの版は起動後に1度だけ読む(リクエストごとにファイルを読まない)
let bundledSkillClientVersionCache;
const bundledSkillClientVersion = () => {
	if (bundledSkillClientVersionCache === undefined) {
		bundledSkillClientVersionCache = ClaudeSkill.getBundledClientVersion();
	}
	return bundledSkillClientVersionCache;
};

// APIキーを最後に使ったクライアント。同梱の Skill なら版を取り出し、配っている版より古いかを添える
// (管理画面の「セッション」と、本人の「APIキー管理」で、だれが古い Skill のままかを見る)
const apiKeyClientView = (lastClient) => {
	const match = SKILL_USER_AGENT.exec(String(lastClient || ""));
	const clientVersion = match == null ? null : match[0].split("/")[1];
	const bundled = bundledSkillClientVersion();
	return {
		lastClient: lastClient ?? null,
		clientVersion,
		clientOutdated: clientVersion != null && bundled != null && isOlder(clientVersion, bundled)
	};
};

app.use(BASE_URL_PATH + 'api/', (req, res, next) => {
	const match = SKILL_USER_AGENT.exec(String(req.headers["user-agent"] || ""));
	if (match == null) {
		next();
		return;
	}
	const bundled = bundledSkillClientVersion();
	if (bundled != null && isOlder(match[0].split("/")[1], bundled)) {
		// 値はASCIIのみ(ヘッダーに日本語は載せられない)。文面はクライアント側で組み立てる
		res.setHeader("X-Skill-Latest-Version", bundled);
	}
	next();
});

// サーバーが更新されたことを、APIキーごとに1回だけ知らせる。
//
// 手元のクライアントや貼り付けた利用ガイドは、サーバーが新しくなっても古いままになる
// (対応形式やAPIが増えても、AIは知らないものを使わないだけでエラーにならず、誰も気づけない)。
// そこでサーバー側が「変わったこと」を覚えていて教える。
//
// 合図にするのはビルド(VERSION.jsonのVERSION)であって、起動ではない。コンテナはクラッシュ復帰・
// ホスト再起動・ただのrestartでも起動するため、起動を合図にすると何も変わっていないのに
// 知らせてしまい、「出たら本当に変わった」という信号の価値を失う。
// ビルドを記録しておけば、再起動では誰にも知らせず、実際に入れ替わったときだけ1回知らせられる。
//
// 手元のクライアントが古いことを知らせる X-Skill-Latest-Version とは別物。あちらは版の比較だけで
// 決まるので状態を持たない(本当に古いクライアントは毎回言われるべき)。
// 通常はVERSION.json(イメージのビルド時に生成される)から読む。SERVER_BUILD で上書きできる
// のは検証・テスト用(ローカル開発にはVERSION.jsonが無く、この経路を通れないため)
// このプロセスが起動した時刻。コンテナのENTRYPOINTはexec形式でnodeがPID 1のため、
// プロセスの寿命はコンテナの寿命と一致する。「展開して入れ替わったのか、ただ再起動しただけか」を
// 区別するために使う(ビルド時刻と並べて見せる)
const STARTED_AT = new Date().toISOString();

const SERVER_BUILD = process.env.SERVER_BUILD
	|| (versionInfo != null && versionInfo.VERSION ? String(versionInfo.VERSION) : null);
app.use(BASE_URL_PATH + 'api/', resolveAuth, apiRateLimiterAnonymous, apiRateLimiterAuthenticated, async (req, res, next) => {
	try {
		const auth = req.authData;
		if (SERVER_BUILD == null || auth == null || auth.apiKeyId == null || auth.notifiedBuild === SERVER_BUILD) {
			next();
			return;
		}
		// 記録できたリクエストだけが知らせる(同時に来ても二重に出ない)
		if (await ApiKeys.markNotifiedBuild(auth.apiKeyId, SERVER_BUILD)) {
			res.setHeader("X-Server-Updated", SERVER_BUILD);
		}
	} catch (err) {
		// 知らせられなくても業務に影響は無い
		logger.error(err, "::serverUpdatedNotice");
	}
	next();
});
// 監査ログ用のキー(lib/api-keys.js の注)は、GET api/admin/audit(監査ログ)と GET api/admin/users(利用者の一覧)だけを通す。
// 個々の口の requireAuth/requireAdmin に任せず、ここで一律に断る(読むだけの口は requireAuth だけで
// 通るので、口を足すたびに断り忘れが起きる。ここなら、新しい口も最初から断られる)。
// 通す口の側でも requireAdminOrAuditKey を付ける(ここで通しても、口の requireAdmin が断るため)
const AUDIT_KEY_ALLOWED_PATHS = Object.freeze(["/admin/audit", "/admin/users"]);
app.use(BASE_URL_PATH + 'api/', (req, res, next) => {
	if (req.authData?.auditKey !== true) {
		next();
		return;
	}
	if (req.method === "GET" && AUDIT_KEY_ALLOWED_PATHS.includes(req.path.replace(/\/+$/, ""))) {
		next();
		return;
	}
	recordDenied(req);
	setHTTPHeaders(res);
	res.status(403).json({error: "このAPIキーは監査ログと利用者の一覧(GET api/admin/audit・GET api/admin/users)を読むためだけのものです", code: "audit_only_key"});
});
app.use(BASE_URL_PATH + 'login', loginRateLimiter);

// 外部公開時のパスプレフィックス。ApacheのReverseProxyはこのプレフィックスを
// 剥がしてこのアプリへ転送するため、Express内部のルーティング(BASE_URL_PATH)は
// ルート基準のままでよい。一方でブラウザへ返すリダイレクト先(ログイン/ログアウト/
// ホームの遷移先)は外部から見えるこのプレフィックス基準で組み立てる。
// 環境変数名は他の社内サービス(docker_management等)とそろえてある。
const PUBLIC_BASE_PATH = (process.env.BASE_PATH || "/document_management").replace(/\/+$/, "");

// 外部から見たこのサービスのオリジン(例 https://docs.example.com)。
// リバースプロキシ配下では、リクエストのHostヘッダーは公開URLとして信用できない:
//   - ProxyPreserveHostがOffだと転送先の宛先(コンテナ名:ポート)になり、外から到達できない値になる
//   - 呼び出し側が任意の値を入れられるため、応答に載せると「偽のURLを名乗らせる」余地ができる
// OIDC_REDIRECT_URIは公開URLそのもので、deploy/compose.shが起動時に存在を検査している。
// 設定が無い開発環境(AUTH_DISABLED等)ではnullのままにし、リクエストからの組み立てに戻す
const PUBLIC_ORIGIN = (() => {
	try {
		return new URL(String(process.env.OIDC_REDIRECT_URI)).origin;
	} catch {
		return null;
	}
})();
logger.info({PUBLIC_ORIGIN}, "public origin for URLs in responses");
const APP_ROOT_URI = `${PUBLIC_BASE_PATH}/`;
const LOGIN_URI = `${PUBLIC_BASE_PATH}/login`;

// ログイン後の戻り先(next)として受け入れてよいURLか判定し、安全なら正規化した相対パスを返す
// (受け入れられなければnull)。このアプリ自身のパス配下に限定し、外部へのオープンリダイレクトを防ぐ。
//
// 文字列の前方一致で判定してはいけない。ブラウザ(WHATWG URL)は http/https のような特別スキームで
// バックスラッシュをスラッシュと同等に扱うため、`/\evil.example` はプロトコル相対URLとして
// 解釈され外部サイトへ飛ぶ。`//` だけを弾く実装では素通りする(Expressが通すencodeurlも
// バックスラッシュを符号化しない)。そこでブラウザと同じ規則で実際に解決し、
// オリジンが変わらないことを確かめる。
//
// 返すのは解決後の値であって、受け取った文字列そのものではない。検査した対象と
// リダイレクト先を必ず同じものにするため(表記の違いで判定をすり抜ける余地を残さない)
const SAFE_NEXT_BASE = "https://document-manager.invalid";
const safeNextPath = (value) => {
	if (typeof value !== "string" || value === "") return null;
	try {
		const url = new URL(value, SAFE_NEXT_BASE);
		if (url.origin !== SAFE_NEXT_BASE) return null;
		if (!url.pathname.startsWith(`${PUBLIC_BASE_PATH}/`)) return null;
		return `${url.pathname}${url.search}${url.hash}`;
	} catch {
		return null;
	}
};


const setHTTPHeaders = (res) => {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("X-Content-Type-Options", "nosniff");
};

// ログイン失敗時等に表示する簡易メッセージページ(フロントのカードUIと見た目を揃える。
// ほかの画面と同じく、いちばん下にフッターと版を出す。lib/message-page.js 参照)
const {messagePageHtml} = require("./lib/message-page.js");
const renderMessagePage = (res, {statusCode, ...page}) => {
	res.status(statusCode);
	res.setHeader("Content-Type", "text/html; charset=utf-8");
	const build = versionInfo != null ? String(versionInfo.VERSION || "") : "";
	res.end(messagePageHtml({...page, version: displayVersion(build)}));
};


/**
 * options method 共通処理
 */
app.options('*', function (req, res) {
	setHTTPHeaders(res);
	res.status(204);
	res.end();
});


// ping
app.all(BASE_URL_PATH + '_ping', async (req, res) => {
	setHTTPHeaders(res);
	res.json({
		sysdate: new Date().toISOString(),
		message: "pong"
	});
});

// バージョン情報(画面右下に小さく表示する用)。VERSION.jsonはDockerイメージのビルド時に
// 生成される(Dockerfile参照)ため、ローカル開発環境には無くversionInfoがnullのままになる。
// versionは画面に出す表記(YYYYMMDD.HHMM。Dockerイメージのタグと同じ)、buildは焼き込まれた値そのもの
app.get(BASE_URL_PATH + 'api/version', async (req, res) => {
	setHTTPHeaders(res);
	const build = versionInfo != null ? String(versionInfo.VERSION || "") : "";
	res.json({
		version: displayVersion(build),
		build: build || null,
		revision: versionInfo != null && versionInfo.REVISION ? String(versionInfo.REVISION) : null,
		builtAt: versionInfo != null && versionInfo.BUILT_AT ? String(versionInfo.BUILT_AT) : null
	});
});


// home uri
app.all(BASE_URL_PATH + 'home', async (req, res) => {
	setHTTPHeaders(res);
	res.redirect(APP_ROOT_URI);
});


/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
/*
	認証(OIDC)関連処理

	OIDCクライアントの初期化はWell-known URLへのdiscoveryフェッチを伴うため非同期
	(./lib/oidc-client.js)。main() で起動時に一度だけ解決してからapp.listen()する
	(下部参照)。ログイン状態自体はexpress-sessionのセッション(req.session.user)で
	管理し、プロバイダ側のaccess_tokenのTTLには依存しない。
*/
/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */

const initOidcClient = require("./lib/oidc-client.js");
const TagOrder = require("./lib/tag-order.js");
const Projects = require("./lib/projects.js");
const ProjectManifest = require("./lib/project-manifest.js");
const ClaudeSkill = require("./lib/claude-skill.js");
const SkillDownloadToken = require("./lib/skill-download-token.js");
const ApiSpec = require("./lib/api-spec.js");
const DocumentLinks = require("./lib/document-links.js");
const AuditLog = require("./lib/audit-log.js");

const OIDC_REDIRECT_URI = process.env.OIDC_REDIRECT_URI || "";
const OIDC_SCOPE = process.env.OIDC_SCOPE || "openid profile email";
// プロバイダ側でクライアント登録時に選択した「username claim」に合わせる (既定: email)
const OIDC_USERNAME_CLAIM = process.env.OIDC_USERNAME_CLAIM || "email";

let oidcConfig = null;

/**
 * login
 */
app.all(BASE_URL_PATH + 'login', async (req, res) => {
	try {
		setHTTPHeaders(res);

		if (AUTH_DISABLED) {
			res.redirect(APP_ROOT_URI);
			return;
		}

		if ("code" in req.query || "error" in req.query) {
			try {
				const transaction = req.session.oidcTransaction;
				delete req.session.oidcTransaction;
				// openid-clientはこのURLからクエリを除いた部分をtoken交換時のredirect_uriとして
				// 送信する。req.protocol/req.get("host")から組み立てると、リバースプロキシが
				// X-Forwarded-Protoを正しく渡していない場合にhttp://になってしまい、Googleに
				// 登録したredirect_uriと不一致でredirect_uri_mismatchエラーになる。認可リクエスト
				// 時に使った値そのものであるOIDC_REDIRECT_URIを基点にすれば、プロキシ構成に
				// 依存せず必ず一致する。
				const queryIndex = req.originalUrl.indexOf("?");
				const queryString = queryIndex === -1 ? "" : req.originalUrl.slice(queryIndex + 1);
				const currentUrl = new URL(queryString === "" ? OIDC_REDIRECT_URI : `${OIDC_REDIRECT_URI}?${queryString}`);
				const tokens = await oidc.authorizationCodeGrant(oidcConfig, currentUrl, {
					pkceCodeVerifier: transaction?.code_verifier,
					expectedState: transaction?.state,
					expectedNonce: transaction?.nonce
				});
				const claims = tokens.claims();
				const user_identifier = claims[OIDC_USERNAME_CLAIM] || claims.email || claims.preferred_username || claims.sub;

				// ADMIN_EMAIL/ホワイトリストとの比較内容を毎回ログに残す(許可・拒否どちらの場合も)
				const accessInfo = await AllowedUsers.describeAccess(user_identifier);
				logger.info({
					oidc_username_claim: OIDC_USERNAME_CLAIM,
					claims_email: claims.email,
					claims_preferred_username: claims.preferred_username,
					claims_sub: claims.sub,
					...accessInfo
				}, "::login:auth_check");

				if (accessInfo.role == null) {
					logger.warn({user_identifier}, "::login:not allowed");
					AuditLog.record({userIdentifier: user_identifier, action: "login", result: AuditLog.RESULTS.DENIED, via: "screen", ip: req.ip || null});
					renderMessagePage(res, {
						statusCode: 403,
						icon: "denied",
						iconColor: "#e03131",
						title: "アクセス権限がありません",
						message: "サービスへのアクセス権限がありません。心当たりがない場合は管理者にお問い合わせください。",
						retryHref: "./login",
						retryLabel: "別のアカウントでログインし直す"
					});
					return;
				}

				// **セッションIDを振り直す。** ログイン前から持っていたIDをそのまま使うと、
				// 先にIDを掴ませておいた第三者が、本人のログイン後に同じIDで入れてしまう
				// (セッション固定)。ログインが通った時点で新しいIDへ切り替える
				await new Promise((resolve, reject) => {
					req.session.regenerate((err) => (err ? reject(err) : resolve()));
				});
				req.session.user = {identifier: user_identifier};
				// 管理者が「切るべきか」を判断するための手がかり(いつ・どこから・何で)
				Object.assign(req.session, Sessions.describeLogin(req));
				// 管理画面の利用者の一覧(最終ログイン)と、監査ログに出す
				AllowedUsers.recordLogin(user_identifier, req.session.loginAt);
				AuditLog.record({userIdentifier: user_identifier, action: "login", via: "screen", ip: req.ip || null});
				// 戻った先の画面がすぐにログイン状態を確かめるので、保存し終えてから移す
				await saveSession(req);
				// セッションに入っているのは正規化済みの値だが、ここでも再検査する
				// (検査を1箇所の記憶だけに頼らない)
				res.redirect(safeNextPath(transaction?.next) || APP_ROOT_URI);
			} catch (err) {
				logger.error(err, "::login:callback");
				renderMessagePage(res, {
					statusCode: 401,
					icon: "error",
					iconColor: "#f08c00",
					title: "ログインに失敗しました",
					message: "予期しないエラーが発生しました。お手数ですが、もう一度お試しください。",
					retryHref: "./",
					retryLabel: "もう一度ログイン"
				});
			}
			return;
		}

		const code_verifier = oidc.randomPKCECodeVerifier();
		const code_challenge = await oidc.calculatePKCECodeChallenge(code_verifier);
		const state = oidc.randomState();
		const nonce = oidc.randomNonce();
		// 文書の共有リンク(別ウィンドウプレビュー)等、未ログイン状態で直接開かれた
		// URLへログイン後に戻れるようにする。安全な自ドメイン相対パスの場合のみ受け付ける
		const next = safeNextPath(req.query.next);
		req.session.oidcTransaction = {code_verifier, state, nonce, next};

		const url = oidc.buildAuthorizationUrl(oidcConfig, {
			redirect_uri: OIDC_REDIRECT_URI,
			response_type: "code",
			scope: OIDC_SCOPE,
			code_challenge,
			code_challenge_method: "S256",
			state,
			nonce
		});
		// IdP がすぐに戻してくる(ログイン済みなど)と、保存の前に戻り先が開かれる
		await saveSession(req);
		res.redirect(url.href);
	} catch (err) {
		logger.error(err, "::login");
		renderMessagePage(res, {
			statusCode: 500,
			icon: "error",
			iconColor: "#f08c00",
			title: "ログインに失敗しました",
			message: "予期しないエラーが発生しました。お手数ですが、もう一度お試しください。",
			retryHref: "./",
			retryLabel: "もう一度ログイン"
		});
	}
});

/**
 * 現在のログインセッションの有効性を確認する
 */
app.all(BASE_URL_PATH + 'api/check_access_token', async (req, res) => {
	try {
		setHTTPHeaders(res);

		if (AUTH_DISABLED) {
			// authDisabled: 画面はこれを見て、ヘッダーに「開発モード」を出す(共通アーキテクチャ 認証 2.6。画面の側でホスト名などから推測しない)
			res.status(200).json({user_identifier: DEV_AUTH_DATA.user_identifier, isAdmin: true, role: DEV_AUTH_DATA.role, authDisabled: true, vectorSearchEnabled: VectorSearch.isEnabled(), mockupsEnabled: await mockupsEnabled(), htmlPdfEnabled: HtmlPdf.isEnabled(), miroEnabled: await MiroConnection.isConfigured()});
			return;
		}

		const sessionUser = await sessionUserOf(req);
		if (sessionUser != null) {
			const role = await AllowedUsers.getRole(sessionUser);
			if (role != null) {
				res.status(200).json({
					user_identifier: sessionUser,
					isAdmin: role === AllowedUsers.ROLES.ADMIN,
					role,
					authDisabled: false,
					vectorSearchEnabled: VectorSearch.isEnabled(),
					// 画面側はこれを見てモックアップの入口を出すか決める
					mockupsEnabled: await mockupsEnabled(),
					// 同じく、「PDFでダウンロード」を出すか
					htmlPdfEnabled: HtmlPdf.isEnabled(),
					// 同じく、Miro 連携の入口を出すか(アプリの値が設定されている環境だけ)
					miroEnabled: await MiroConnection.isConfigured()
				});
				return;
			}
			// セッションは有効だが後からホワイトリストを外された場合はセッションごと破棄する
			req.session.destroy(() => {});
		}
		res.status(401).json({});
	} catch (err) {
		logger.error(err, "::api/check_access_token");
		res.status(500).end("Internal Error");
	}
});

/**
 * logout
 */
app.all(BASE_URL_PATH + 'logout', async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (AUTH_DISABLED || req.session == null) {
			res.redirect(APP_ROOT_URI);
			return;
		}
		req.session.destroy((err) => {
			if (err) {
				logger.error(err, "::logout");
			}
			res.redirect(APP_ROOT_URI);
		});
	} catch (err) {
		logger.error(err, "::logout");
		res.status(500).end("Internal Error");
	}
});

/**
 * 認証必須APIの前段ミドルウェア
 * ブラウザの対話的ログイン(セッション)に加え、Claude Desktop等のマシンクライアント向けに
 * Authorization: Bearer <APIキー> でも認証できるようにしている。
 */
// 実際の認証情報の解決(Bearer APIキー→セッションの順、APIキー発行者のホワイトリスト
// 失効チェック、有効期限切れの個別メッセージ等)はresolveAuth(上部、レート制限の直前に
// api/*全体へグローバル適用済み)が既に行っている。requireAuthはその結果(req.authData/
// req.authError)を見て、未認証なら401を返すだけの薄いゲートになっている
/**
 * エラー応答に添える「AI向け利用ガイドの場所」。手探りでAPIを叩いている相手
 * (自作クライアント、APIキーだけ渡されたAI)が、次に何を読めばよいか分かるようにする。
 *
 * インターネットに公開する前提のため、案内を出すのは「APIキーを提示した相手」に限る。
 * 鍵を一切出していない相手(無認証のスキャン)にまで返すと、鍵を持たない者への道案内に
 * なるだけで、こちらには何の利点もない。ガイド本体は requireAuth の内側にあるため、
 * 場所を知られても中身は読めないが、余計なことを喋らないに越したことはない。
 *
 * `?baseUrl=` は意図的に参照しない。仕様取得APIでは呼び出し側が自分のURLを渡せるようにして
 * いるが、ここで同じことをすると「攻撃者が渡した任意のURLを、ガイドの場所としてAIに読ませる」
 * ことができてしまう。必ずリクエスト自身から組み立てる
 */
/**
 * 人に渡すURLの土台(末尾のスラッシュなし)。公開しているホストが設定されていればそれを使い、
 * 無ければリクエスト自身から組み立てる。`?baseUrl=` のような呼び出し側の言い分は参照しない
 * (人に渡すURLの宛先を、呼び出し側が好きに差し替えられてしまうため)
 */
const publicBaseUrl = (req) => (PUBLIC_ORIGIN != null
	? `${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}`
	: `${req.protocol}://${req.get("host") || ""}${BASE_URL_PATH}`.replace(/\/+$/, ""));

/**
 * プロジェクトを開くURL。画面(index.html)が `?project=` を見て、そのプロジェクトを開く。
 * 未ログインで開かれた場合は、画面側がログイン画面へ迂回し、終わったらこのURLへ戻る
 */
const projectUrlOf = (req, projectId) => `${publicBaseUrl(req)}/?project=${encodeURIComponent(projectId)}`;

const apiGuideHint = (req) => {
	const base = publicBaseUrl(req);
	return `APIの使い方(AI向け利用ガイド)は GET ${base}/api/usage.md で取得できます(APIキーが必要)`;
};

const requireAuth = (req, res, next) => {
	if (req.authData != null) {
		next();
		return;
	}
	if (req.authError != null) {
		// キーを出したが通らなかった相手(期限切れ・失効・無効)。次に何を読めばよいか示す
		res.status(req.authError.status).json({...req.authError.body, guide: apiGuideHint(req)});
		return;
	}
	res.status(401).json({error: "unauthorized"});
};

/**
 * 管理者(adminロール)限定APIの前段ミドルウェア。requireAuthの後段で使う。
 */
const requireAdmin = (req, res, next) => {
	if (AUTH_DISABLED || req.authData.role === AllowedUsers.ROLES.ADMIN) {
		next();
		return;
	}
	recordDenied(req);
	res.status(403).json({error: "forbidden"});
};

/**
 * 監査ログ・利用者の一覧を読む口の前段ミドルウェア。管理者に加え、監査ログ用のキー(audit)を通す。
 * audit のキーは、発行者がいまも管理者であることを resolveAuth で確かめてある
 */
const requireAdminOrAuditKey = (req, res, next) => {
	if (req.authData?.auditKey === true) {
		next();
		return;
	}
	requireAdmin(req, res, next);
};

/**
 * ブラウザでログインしたセッションからのみ許可する操作の前段ミドルウェア。requireAuthの後段で使う。
 * APIキー管理(発行・一覧・失効)に使う。APIキーでAPIキーを発行できると、期限が切れる前に
 * キー自身が新しいキーを作り直せてしまい、有効期限の上限(最長1年)が意味を持たなくなるため。
 */
const requireSession = (req, res, next) => {
	if (req.authData.viaApiKey == null) {
		next();
		return;
	}
	recordDenied(req);
	res.status(403).json({error: "APIキーの管理は画面(ログイン)からのみ行えます"});
};

/**
 * 書き込み(文書の追加・削除・タグ編集)が可能なロール(admin/readwrite)限定の
 * 前段ミドルウェア。requireAuthの後段で使う。readonlyロールは閲覧のみ許可する。
 */
const requireWrite = (req, res, next) => {
	if (AUTH_DISABLED || req.authData.role === AllowedUsers.ROLES.ADMIN || req.authData.role === AllowedUsers.ROLES.READWRITE) {
		next();
		return;
	}
	recordDenied(req);
	res.status(403).json({error: "forbidden"});
};

/**
 * 監査ログ(DB)に残す、呼び出しの経路と接続元。管理画面の監査ログに出す(共通アーキテクチャ 構成 6.4)。
 * via は screen(画面のログイン)/ apikey、keyRole は APIキーの権限
 */
const auditVia = (req) => {
	const viaApiKey = req?.authData?.viaApiKey != null;
	return {via: viaApiKey ? "apikey" : "screen", keyRole: viaApiKey ? req.authData.role : null, ip: req?.ip || null};
};

/**
 * 管理の操作を、監査ログ(標準出力とDB)に残す。target は画面の「対象」に出す名前(人・設定の名前など)
 * @param {object} req
 * @param {string} action AuditLog.ACTION_LABELS の名前
 * @param {{target?: string|null, targetUser?: string|null, result?: string, detail?: object|null}} fields
 * @returns {Promise<void>} DBへの記録(失敗しても reject しない。応答の前に待つと、直後に読む監査ログに出る)
 */
const auditAdmin = (req, action, {target = null, targetUser = null, result = AuditLog.RESULTS.SUCCESS, detail = null} = {}) => {
	const user = req.authData?.user_identifier ?? null;
	logger.info({audit: action, user, target: target ?? targetUser, result, ...(detail ?? {})}, "audit");
	return AuditLog.record({...auditVia(req), userIdentifier: user, action, target, targetUser, result, detail});
};

// 権限で断った呼び出し(403)。同じ人が同じ口を何度も叩いても、1 分に 1 回だけ残す(DB を溢れさせない)
const DENIED_RECORD_INTERVAL_MS = 60 * 1000;
const DENIED_RECORD_MAX_KEYS = 1000;
const deniedRecordedAt = new Map();
const recordDenied = (req) => {
	try {
		const user = req.authData?.user_identifier;
		if (user == null) return;
		const urlPath = req.originalUrl.split("?")[0];
		const target = `${req.method} ${urlPath.startsWith(BASE_URL_PATH) ? urlPath.slice(BASE_URL_PATH.length) : urlPath}`.slice(0, 300);
		const key = `${user} ${target}`;
		const now = Date.now();
		if (now - (deniedRecordedAt.get(key) ?? -Infinity) < DENIED_RECORD_INTERVAL_MS) return;
		if (deniedRecordedAt.size >= DENIED_RECORD_MAX_KEYS) {
			for (const [k, at] of deniedRecordedAt) if (now - at >= DENIED_RECORD_INTERVAL_MS) deniedRecordedAt.delete(k);
			if (deniedRecordedAt.size >= DENIED_RECORD_MAX_KEYS) deniedRecordedAt.clear();
		}
		deniedRecordedAt.set(key, now);
		logger.warn({audit: "access_denied", user, target, role: req.authData.role, viaApiKey: req.authData.viaApiKey ?? null}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: user, action: "access_denied", target, result: AuditLog.RESULTS.DENIED});
	} catch (err) {
		logger.error(err, "::recordDenied");
	}
};


/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
/*
	文書管理(Document Manager)処理

	documents/ 配下は「年月_ユニークID」(例: 202608_3fa85f64-...)を1文書として
	フォルダ単位で管理する。フォルダの中にはアップロードされた元ファイル(入口ファイル)
	を格納する。html/htm/pdf/svg/png/jpg/jpeg/txt/log/json はブラウザがネイティブに描画できる
	ためそのままプレビュー対象とするが、mhtml/mht はブラウザでのプレビュー可否が不安定、
	md/markdown・csv/tsv はソースのままだと読みづらいため、それぞれ変換した単一HTML
	(preview.html) を同フォルダに追加生成し、プレビューはそちらを参照する
	(ダウンロードは元ファイルを返す)。
	id・ファイル名・サイズ・アップロード者/日時・削除者/日時などのメタ情報は
	sqlite (documents テーブル) で管理する。削除は論理削除
	(deleted_at/deleted_by を設定するのみで実体ファイルは残す)。
*/
/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */

// 文書・モックアップのID。Node の標準(crypto.randomUUID。UUID v4)で作る(以前は uuid の部品を使っていた)
const uuidv4 = () => require("node:crypto").randomUUID();
const {marked} = require("marked");
const {convert: htmlToText} = require("html-to-text");
const {parse: parseCsvSync} = require("csv-parse/sync");
const {PDFParse} = require("pdf-parse");
const ds = require("./lib/datastore.js");
const VectorSearch = require("./lib/vector-search.js");
const {extractDrawioText} = require("./lib/drawio.js");
const {OFFICE_EXTENSIONS, convertOfficeDocument} = require("./lib/office.js");
const OfficeRender = require("./lib/office-render.js");
const HtmlPdf = require("./lib/html-pdf.js");
const RuntimeInfo = require("./lib/runtime-info.js");
const MiroConnection = require("./lib/miro-connection.js");
const MiroExport = require("./lib/miro-export.js");
const MiroLayout = require("./lib/miro-layout.js");
const DbIntegrity = require("./lib/db-integrity.js");
const StorageReconcile = require("./lib/storage-reconcile.js");
const Mockups = require("./lib/mockups.js");
const MockupStorage = require("./lib/mockup-storage.js");
const MockupZip = require("./lib/mockup-zip.js");
const MockupToken = require("./lib/mockup-token.js");
const UploadWarnings = require("./lib/upload-warnings.js");
const AppSettings = require("./lib/app-settings.js");
const DocumentAliases = require("./lib/document-aliases.js");

const MHTML_EXTENSIONS = [".mhtml", ".mht"];
const MARKDOWN_EXTENSIONS = [".md", ".markdown"];
const IMAGE_EXTENSIONS = [".svg", ".png", ".jpg", ".jpeg"];
const CSV_EXTENSIONS = [".csv", ".tsv"];
// そのまま text/plain で出すもの。変換もプレビューの組み立ても要らず、元ファイル自体が
// プレビューになる(buildPreviewFile の最後で originalName を返す)。中身は全文検索にも載る。
//
// **text/plain で配信することが前提**。ここに入れたものをブラウザに解釈させてはいけない。
// 特に .xml 系は application/xml で返すとXSLTでスクリプトが動く余地がある。
// .html/.htm/.svg は別扱い(CSPを付けて配信する ACTIVE_CONTENT_EXTENSIONS)。
//
// 鍵・証明書(.env .pem .key .p12 .crt 等)は**意図的に入れていない**。置けるようにすると
// 置かれ、全文検索に載り、閲覧権限のある全員が読めるようになるため。
const PLAIN_TEXT_EXTENSIONS = [
	".txt", ".log", ".json",
	// 設定・データ記述
	".yaml", ".yml", ".xml", ".sql", ".ini", ".conf", ".cfg", ".properties", ".toml",
	".jsonl", ".ndjson",
	// 字幕・文字起こし(会議録画の書き起こしがそのまま入る)
	".srt", ".vtt",
	// Markdown以外の文書記法
	".rst", ".adoc", ".asciidoc", ".tex",
	// テキストで書く図。いまは文字として置けるだけだが、draw.ioと同じ要領で描画を足せる
	".mmd", ".mermaid", ".puml", ".plantuml", ".pu", ".dot", ".gv", ".bpmn", ".excalidraw",
	// 手順として渡すスクリプト。**読むためのもの**で、ここから実行されることはない
	".sh", ".ps1"
];
const NATIVE_PREVIEW_EXTENSIONS = [".html", ".htm", ".pdf"];
// draw.io のネイティブ形式。ブラウザでは直接描画できないため、実体(=ダウンロード対象)は
// .drawio のまま保持し、プレビューはアップロード時に一緒に送られた画像(svg/png等)を用いる
// (サーバ側ではXML→画像変換はしない)。XML内のラベルは全文検索用に抽出する。
const DRAWIO_EXTENSIONS = [".drawio"];
// Mermaid。図の定義はテキストなので、そのまま置けて全文検索にも載る(PLAIN_TEXT_EXTENSIONS)。
// 加えて、ブラウザ上で図として描くビューアへ回す(mermaid-viewer.html)
const MERMAID_EXTENSIONS = [".mmd", ".mermaid"];
// Excel/Word/PowerPoint(OOXML)。ブラウザは描画できないため、アップロード時に概要プレビュー用の
// HTMLへ変換する(lib/office.js)。元の体裁は再現しない。実体は元のまま保持しダウンロードできる
const OFFICE_FILE_EXTENSIONS = [...OFFICE_EXTENSIONS];
const ENTRY_FILE_EXTENSIONS = [...NATIVE_PREVIEW_EXTENSIONS, ...MHTML_EXTENSIONS, ...MARKDOWN_EXTENSIONS, ...IMAGE_EXTENSIONS, ...CSV_EXTENSIONS, ...PLAIN_TEXT_EXTENSIONS, ...DRAWIO_EXTENSIONS, ...OFFICE_FILE_EXTENSIONS];
// 版の差分を出せる形式(テキストの形式と HTML)。Office・PDF は取り出した本文が版ごとにずれやすいので外す(api/documents/:id/diff)
const TEXT_SOURCE_EXTENSIONS = [...MARKDOWN_EXTENSIONS, ...CSV_EXTENSIONS, ...PLAIN_TEXT_EXTENSIONS];
const DIFF_HTML_EXTENSIONS = [".html", ".htm", ...MHTML_EXTENSIONS];
const isDiffable = (entryFile) => {
	const extension = path.extname(String(entryFile || "")).toLowerCase();
	return TEXT_SOURCE_EXTENSIONS.includes(extension) || DIFF_HTML_EXTENSIONS.includes(extension);
};
/**
 * アップロードされたファイル名として受け入れてよいか。
 *
 * この名前は保存先の組み立てに使われる。しかも使うのはサーバだけではなく、応答(entryFile)
 * として利用者とAIエージェントへ渡り、クライアント(同梱のdm_client等)がローカルの保存先
 * としても使う。区切り文字が混じった名前が記録されると、受け取った側で作業場所の外へ
 * 書かせることができてしまう。
 *
 * 現時点では、ここへ届く前に busboy(multipartの解析)が独自のbasenameで `/` と `\` の
 * 両方を落とし、".."と"."は空文字にしている(app/node_modules/busboy/lib/utils.js)。
 * つまりこの判定は今のところ通過するだけで、脆弱性を塞いでいるわけではない。
 * それでも置いておくのは、安全性が「上流ライブラリの実装詳細」だけに依存している状態を
 * 避けるため(バージョン更新や別ライブラリへの差し替えで静かに崩れる)。
 * 判定はプラットフォームに依存しない形にしてある。
 */
const isSafeEntryFileName = (name) =>
	typeof name === "string" &&
	name !== "" &&
	name !== "." &&
	name !== ".." &&
	!name.includes("/") &&
	!name.includes("\\") &&
	// 制御文字(NUL・改行等)。NULはfsが例外を投げて500になっていたため、ここで400にする
	!/[\u0000-\u001f\u007f]/.test(name);

/**
 * Content-Disposition の値を組み立てる。
 *
 * ファイル名は利用者が決めた値なので、ヘッダーを壊されないことが第一。従来は
 * `filename="${encodeURIComponent(name)}"` としていて安全ではあったが、日本語名が
 * `%E6%97%A5...` のまま保存されてしまう。RFC 6266 のとおり、ASCIIに落とした
 * `filename` と、UTF-8を明示した `filename*` の両方を出す(対応する環境では後者が使われる)。
 * どちらの値も符号化済み・引用符を含まないため、ヘッダーの分割はできない。
 */
const contentDisposition = (type, name) => {
	const safe = String(name || "download");
	// ASCII以外・引用符・制御文字を落とした控えめな名前(古い環境向けのフォールバック)
	// eslint-disable-next-line no-control-regex
	const ascii = safe.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
	return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
};

const PREVIEW_FILENAME = "preview.html";
// .drawio に添付できるプレビュー画像の拡張子(IMAGE_EXTENSIONSと同じ。保存名は preview<ext>)
const DRAWIO_PREVIEW_EXTENSIONS = IMAGE_EXTENSIONS;

// ブラウザ上でスクリプトを実行し得る(=アップロードされた内容がそのまま配信されると
// 保存型XSSになり得る)形式。これらをinline配信する際は、下記ACTIVE_CONTENT_CSPを付けて
// スクリプト実行を無効化する。mhtml/md/markdown/csv/tsv は preview.html(=.html)へ変換して
// 配信されるためこの.htmlで捕捉される。png/jpg/pdf/txt/log/json はスクリプトを実行しないため
// 対象外(特にpdfはブラウザのネイティブPDFビューアの挙動を尊重してCSPを付けない)
const ACTIVE_CONTENT_EXTENSIONS = [".html", ".htm", ".svg"];
// プレビュー表示(画像・CSS・フォント等の描画)は一切損なわず、スクリプト実行・プラグイン・
// フォーム送信・baseタグ乗っ取りだけを無効化する。default-srcは指定しないため、文書内の
// 画像/スタイル等の読み込みは従来どおり動く。アプリ内iframe(sandbox="allow-same-origin")では
// 元々スクリプトが動かないが、別ウィンドウ/共有リンク(api/documents/:id/viewer)や
// api/documents/:id/file への直接アクセスはトップレベル文書となりサンドボックスが効かないため、
// レスポンスヘッダーのCSPで防ぐ(SVGのトップレベル配信にも効かせるためmetaではなくヘッダーで付与する)
const ACTIVE_CONTENT_CSP = "script-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

const CONTENT_TYPE_BY_EXTENSION = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".pdf": "application/pdf",
	".mhtml": "message/rfc822",
	".mht": "message/rfc822",
	".md": "text/markdown; charset=utf-8",
	".markdown": "text/markdown; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".csv": "text/csv; charset=utf-8",
	".tsv": "text/tab-separated-values; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".log": "text/plain; charset=utf-8",
	".json": "application/json; charset=utf-8",
	// 下記はすべて text/plain で返す。ブラウザに解釈させないための既定であって、
	// 正しいMIMEを知らないわけではない(例: .xml は application/xml だが、それで返すと
	// XSLTの処理命令でスクリプトが動く余地がある)
	".yaml": "text/plain; charset=utf-8",
	".yml": "text/plain; charset=utf-8",
	".xml": "text/plain; charset=utf-8",
	".sql": "text/plain; charset=utf-8",
	".ini": "text/plain; charset=utf-8",
	".conf": "text/plain; charset=utf-8",
	".cfg": "text/plain; charset=utf-8",
	".properties": "text/plain; charset=utf-8",
	".toml": "text/plain; charset=utf-8",
	".jsonl": "text/plain; charset=utf-8",
	".ndjson": "text/plain; charset=utf-8",
	".srt": "text/plain; charset=utf-8",
	".vtt": "text/plain; charset=utf-8",
	".rst": "text/plain; charset=utf-8",
	".adoc": "text/plain; charset=utf-8",
	".asciidoc": "text/plain; charset=utf-8",
	".tex": "text/plain; charset=utf-8",
	".mmd": "text/plain; charset=utf-8",
	".mermaid": "text/plain; charset=utf-8",
	".puml": "text/plain; charset=utf-8",
	".plantuml": "text/plain; charset=utf-8",
	".pu": "text/plain; charset=utf-8",
	".dot": "text/plain; charset=utf-8",
	".gv": "text/plain; charset=utf-8",
	".bpmn": "text/plain; charset=utf-8",
	".excalidraw": "text/plain; charset=utf-8",
	".sh": "text/plain; charset=utf-8",
	".ps1": "text/plain; charset=utf-8",
	".drawio": "application/xml; charset=utf-8",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".docm": "application/vnd.ms-word.document.macroEnabled.12",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".pptm": "application/vnd.ms-powerpoint.presentation.macroEnabled.12"
};

// 年月(YYYYMM)
const currentYearMonth = () => {
	const now = new Date();
	const month = String(now.getMonth() + 1).padStart(2, "0");
	return `${now.getFullYear()}${month}`;
};

// express-fileupload(busboy)はmultipartのファイル名をlatin1として解釈するため、
// 日本語等のファイル名が文字化けする。UTF-8バイト列として再解釈して復元する。
const fixUploadedFilenameEncoding = (name) => {
	const fixed = Buffer.from(name, "latin1").toString("utf8");
	// 変換で U+FFFD (無効なバイト列) が出た場合は、元々UTF-8化けしていなかった
	// 可能性が高いため元の文字列を使う
	return fixed.includes("�") ? name : fixed;
};

// プレビューの版。表の折り返し方などを変えたらここを上げる。
// 既に作ってあるpreview.htmlは中身にこの印を持っており、古ければ配信時に作り直す
// (作り直さないと、直しても既存の文書には反映されない)
const PREVIEW_TEMPLATE_VERSION = 2;
const PREVIEW_VERSION_MARK = (version) => `<meta name="dm-preview-version" content="${version}">`;

// 表を横スクロールできる枠で包む。markedは <table> をそのまま出すので、ここで被せる。
// (コードブロックに書かれた "<table>" は marked が &lt;table&gt; へ直すため巻き込まれない)
const wrapMarkdownTables = (html) => html
	.replace(/<table>/g, '<div class="tableWrap"><table>')
	.replace(/<\/table>/g, "</table></div>");

const MARKDOWN_PREVIEW_TEMPLATE = (bodyHtml) => `<!DOCTYPE html>
<html><head><meta charset="utf-8">
${PREVIEW_VERSION_MARK(PREVIEW_TEMPLATE_VERSION)}
<meta http-equiv="content-security-policy" content="default-src 'none'; img-src 'self' data: https:; style-src 'unsafe-inline'; script-src 'none';">
<style>
body { font-family: -apple-system, "Segoe UI", "Hiragino Kaku Gothic ProN", Meiryo, sans-serif; max-width: 800px; margin: 2em auto; padding: 0 1em; line-height: 1.7; color: #24292f; }
pre { background: #f6f8fa; padding: 1em; overflow-x: auto; border-radius: 4px; }
code { background: #f6f8fa; padding: 0.15em 0.35em; border-radius: 3px; font-size: 0.9em; }
pre code { background: none; padding: 0; }
blockquote { border-left: 4px solid #ddd; margin: 0; padding-left: 1em; color: #666; }
/* 表のセルは折り返さない。途中で改行が入ると意味が取りにくくなるため
   (「2026年9月30日まで」が「2026年9月 / 30日まで」に割れる、など)。
   本文の幅(800px)に収めようとすると狭い列から先に折り返されるので、表には内容なりの幅
   (max-content)を取らせ、はみ出す分を枠側の横スクロールへ逃がす。
   ただし1つのセルが際限なく伸びると読む側が横に振られ続けるため、640pxで頭打ちにし、
   そこを超えるものだけ折り返す */
.tableWrap { overflow-x: auto; max-width: 100%; }
.tableWrap table { width: max-content; }
table { border-collapse: collapse; }
th, td { border: 1px solid #ddd; padding: 0.4em 0.8em; max-width: 640px; overflow-wrap: anywhere; }
img { max-width: 100%; }
</style>
</head><body>${bodyHtml}</body></html>`;

const CSV_PREVIEW_TEMPLATE = (tableHtml) => `<!DOCTYPE html>
<html><head><meta charset="utf-8">
${PREVIEW_VERSION_MARK(PREVIEW_TEMPLATE_VERSION)}
<meta http-equiv="content-security-policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none';">
<style>
body { font-family: -apple-system, "Segoe UI", "Hiragino Kaku Gothic ProN", Meiryo, sans-serif; margin: 1em; }
.tableWrap { overflow-x: auto; }
table { border-collapse: collapse; font-size: 0.85em; white-space: nowrap; }
th, td { border: 1px solid #ddd; padding: 0.3em 0.7em; text-align: left; }
thead th { background: #f4f5f7; position: sticky; top: 0; }
tbody tr:nth-child(even) { background: #fafbfc; }
</style>
</head><body><div class="tableWrap"><table>${tableHtml}</table></div></body></html>`;

// Office(Excel/Word/PowerPoint)の概要プレビュー。元の体裁は再現しないため、
// 「概要表示であること」を上部に明示し、原本はダウンロードしてもらう
const OFFICE_PREVIEW_TEMPLATE = (bodyHtml) => `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="content-security-policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none';">
<style>
body { font-family: -apple-system, "Segoe UI", "Hiragino Kaku Gothic ProN", Meiryo, sans-serif; margin: 1em; line-height: 1.7; color: #24292f; }
.previewNotice { background: #fff8e6; border: 1px solid #f0d58c; color: #8a6d00; border-radius: 4px; padding: 6px 10px; font-size: 0.85em; margin-bottom: 1em; }
h2 { font-size: 1.1em; border-bottom: 1px solid #ddd; padding-bottom: 0.2em; margin-top: 1.6em; }
h3 { font-size: 1em; }
section.slide { border-left: 3px solid #9cc2ff; padding-left: 0.8em; }
.tableWrap { overflow-x: auto; }
table { border-collapse: collapse; font-size: 0.85em; white-space: nowrap; }
td, th { border: 1px solid #ddd; padding: 0.3em 0.7em; text-align: left; }
tr:nth-child(even) td { background: #fafbfc; }
ul { margin: 0.3em 0; }
.note { color: #666; font-size: 0.85em; }
</style>
</head><body>
<div class="previewNotice">内容の概要を表示しています(書式・図・グラフは再現しません)。原本はダウンロードしてください。</div>
${bodyHtml}</body></html>`;

const escapeHtml = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// CSV/TSVをHTMLテーブルに変換する(1行目をヘッダーとして扱う)
const buildCsvPreviewHtml = (csvText, extension) => {
	const delimiter = extension === ".tsv" ? "\t" : ",";
	const records = parseCsvSync(csvText, {delimiter, skip_empty_lines: true, relax_column_count: true});
	if (records.length === 0) {
		return CSV_PREVIEW_TEMPLATE("<tbody><tr><td>(空のファイルです)</td></tr></tbody>");
	}
	const [header, ...body] = records;
	const theadHtml = `<thead><tr>${header.map((cell) => `<th>${escapeHtml(cell)}</th>`).join("")}</tr></thead>`;
	const tbodyHtml = `<tbody>${body.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody>`;
	return CSV_PREVIEW_TEMPLATE(theadHtml + tbodyHtml);
};

/**
 * 既に作ってあるpreview.htmlが古い版なら作り直す。
 *
 * preview.htmlはアップロード時に1度だけ作られ、あとは保存されたものを配信している。
 * そのため見た目を直しても、既にある文書には反映されない。かといって全件を一括で
 * 作り直すと、大量の書き込みが一度に走る(S3構成では特に)。
 *
 * 配信するときに、その1件だけを見て古ければ作り直す形にしている。1文書につき1回で済み、
 * 触られない文書には何も起きない。作り直しに失敗しても、古いものをそのまま配信する
 * (見た目が古いだけで読めるため、ここで404にする方が困る)。
 *
 * 元ファイルから作り直せるものだけが対象。mhtmlは元の構造を解いて作っており、
 * 作り直しても同じ結果になる保証が無いので触らない。
 */
const REBUILDABLE_PREVIEW_EXTENSIONS = [...MARKDOWN_EXTENSIONS, ...CSV_EXTENSIONS];

const rebuildPreviewIfOutdated = async (document) => {
	const extension = path.extname(document.entry_file || "").toLowerCase();
	if (!REBUILDABLE_PREVIEW_EXTENSIONS.includes(extension)) return;
	if (document.preview_file == null) return;
	try {
		const current = (await storage.readFile(document.id, document.preview_file)).toString("utf-8");
		if (current.includes(PREVIEW_VERSION_MARK(PREVIEW_TEMPLATE_VERSION))) return;

		const source = (await storage.readFile(document.id, document.entry_file)).toString("utf-8");
		const html = MARKDOWN_EXTENSIONS.includes(extension)
			? MARKDOWN_PREVIEW_TEMPLATE(wrapMarkdownTables(marked.parse(source)))
			: buildCsvPreviewHtml(source, extension);
		await storage.writeFile(document.id, document.preview_file, Buffer.from(html, "utf-8"));
		logger.info({documentId: document.id, entryFile: document.entry_file}, "古い版のプレビューを作り直しました");
	} catch (err) {
		// 作り直せなくても、今あるものを配信すれば読める
		logger.warn({err, documentId: document.id}, "::rebuildPreviewIfOutdated");
	}
};

// mhtml/mht・md/markdown・csv/tsv を単一HTMLに変換する (対象外/失敗時は null を返し、プレビュー不可として扱う)
const buildPreviewFile = async (documentId, originalName, extension, officeContent) => {
	try {
		// Office文書は概要HTMLへ変換する(変換できなければプレビュー不可。ダウンロードは可能)
		if (OFFICE_FILE_EXTENSIONS.includes(extension)) {
			if (officeContent == null) return null;
			await storage.writeFile(documentId, PREVIEW_FILENAME, Buffer.from(OFFICE_PREVIEW_TEMPLATE(officeContent.bodyHtml), "utf-8"));
			return PREVIEW_FILENAME;
		}
		if (MHTML_EXTENSIONS.includes(extension)) {
			const {convert} = await import("mhtml-to-html");
			const mhtmlContent = (await storage.readFile(documentId, originalName)).toString("utf-8");
			const {data} = await convert(mhtmlContent);
			await storage.writeFile(documentId, PREVIEW_FILENAME, Buffer.from(data, "utf-8"));
			return PREVIEW_FILENAME;
		}
		if (MARKDOWN_EXTENSIONS.includes(extension)) {
			const markdownContent = (await storage.readFile(documentId, originalName)).toString("utf-8");
			const html = MARKDOWN_PREVIEW_TEMPLATE(wrapMarkdownTables(marked.parse(markdownContent)));
			await storage.writeFile(documentId, PREVIEW_FILENAME, Buffer.from(html, "utf-8"));
			return PREVIEW_FILENAME;
		}
		if (CSV_EXTENSIONS.includes(extension)) {
			const csvText = (await storage.readFile(documentId, originalName)).toString("utf-8");
			const html = buildCsvPreviewHtml(csvText, extension);
			await storage.writeFile(documentId, PREVIEW_FILENAME, Buffer.from(html, "utf-8"));
			return PREVIEW_FILENAME;
		}
		return originalName;
	} catch (err) {
		logger.error(err, "::buildPreviewFile");
		return null;
	}
};

// .drawio と一緒にアップロードされたプレビュー画像(svg/png等)を保存し、保存名を返す。
// 画像が無ければ null(=プレビュー不可。ダウンロードは可能)。呼び出し元で拡張子は検証済み。
const storeDrawioPreview = async (documentId, previewUpload) => {
	if (previewUpload == null) return null;
	const previewName = path.basename(fixUploadedFilenameEncoding(String(previewUpload.name || "")));
	const previewExt = path.extname(previewName).toLowerCase();
	// 保存名は preview<ext> に統一(プレビュー配信時の Content-Type は拡張子から決まる)
	const storedName = `preview${previewExt}`;
	await storage.writeFile(documentId, storedName, previewUpload.data);
	return storedName;
};

// 全文検索用に本文のプレーンテキストを抽出する (失敗時は null。検索対象から外れるだけで他の処理には影響しない)
const extractContentText = async (documentId, originalName, extension, previewFile, officeContent) => {
	try {
		// Office文書はプレビュー用の変換で取り出したテキストをそのまま使う(二重に解析しない)
		if (OFFICE_FILE_EXTENSIONS.includes(extension)) {
			return officeContent == null || officeContent.text === "" ? null : officeContent.text;
		}
		// .drawio はXMLなので、ページ名・図形ラベルを入口ファイル(=XML)から直接抽出する
		// (プレビューは画像のためテキストは取れない。画像向け分岐より先に捕捉する)
		if (DRAWIO_EXTENSIONS.includes(extension)) {
			const xml = (await storage.readFile(documentId, originalName)).toString("utf-8");
			const text = extractDrawioText(xml);
			return text === "" ? null : text;
		}
		if (MARKDOWN_EXTENSIONS.includes(extension)) {
			return (await storage.readFile(documentId, originalName)).toString("utf-8");
		}
		// csv/tsv・txt/log/json はいずれも元々プレーンテキストなので、変換せずそのまま検索対象にする
		if (CSV_EXTENSIONS.includes(extension) || PLAIN_TEXT_EXTENSIONS.includes(extension)) {
			return (await storage.readFile(documentId, originalName)).toString("utf-8");
		}
		if (extension === ".pdf") {
			const buffer = await storage.readFile(documentId, originalName);
			const parser = new PDFParse({data: buffer});
			try {
				const result = await parser.getText();
				return result.text;
			} finally {
				await parser.destroy();
			}
		}
		// 画像(svg/png/jpg/jpeg)からはテキストを抽出しない(OCR等は対象外。
		// previewFile != null のためこのガードが無いと、次のhtml向け分岐が画像バイナリを
		// UTF-8文字列として読もうとして化ける)
		if (IMAGE_EXTENSIONS.includes(extension)) {
			return null;
		}
		// html/htm/mhtml/mht は入口ファイルではなく、変換済み(または元のまま)の
		// previewFile を対象にすることで、mhtmlのMIME構造等に影響されず統一的に扱う
		if (previewFile != null) {
			const htmlContent = (await storage.readFile(documentId, previewFile)).toString("utf-8");
			return htmlToText(htmlContent, {wordwrap: false});
		}
		return null;
	} catch (err) {
		logger.error(err, "::extractContentText");
		return null;
	}
};

/* _/_/_/ Office文書の体裁つき表示(PDF変換) _/_/_/ */

const SQL_UPDATE_RENDER_STATUS = `
	UPDATE documents SET render_status = @status, render_error = @error, render_file = @file, rendered_at = @rendered_at WHERE id = @id
`;

// アップロード直後に裏で変換する。結果はDBに記録し、画面はSSEの更新通知で拾う。
// 失敗しても文書の登録・検索・概要プレビューには影響させない(体裁つき表示が出ないだけ)
const renderOfficeDocument = async (documentId, buffer, extension) => {
	await ds.run(SQL_UPDATE_RENDER_STATUS, {id: documentId, status: "pending", error: null, file: null, rendered_at: null});
	try {
		const pdf = await OfficeRender.renderToPdf(buffer, extension, documentId);
		await storage.writeFile(documentId, OfficeRender.RENDER_FILENAME, pdf);
		await ds.run(SQL_UPDATE_RENDER_STATUS, {
			id: documentId, status: "ok", error: null,
			file: OfficeRender.RENDER_FILENAME, rendered_at: new Date().toISOString()
		});
		logger.info({documentId, bytes: pdf.length}, "::officeRender:ok");
	} catch (err) {
		await ds.run(SQL_UPDATE_RENDER_STATUS, {
			id: documentId, status: "failed", error: String(err.message).slice(0, 500), file: null, rendered_at: null
		});
		logger.warn({documentId, error: err.message}, "::officeRender:failed");
	}
	// 画面の「体裁つきで開く」ボタンの出し分けを更新させる
	broadcastDocumentsChanged();
};

// 検索用に保存する本文の上限(文字数)。巨大なログ・CSV等を1つ登録しただけでDBが膨らむのを防ぐ。
// 超過分は検索対象から外れるだけで、ファイルの登録・プレビュー・ダウンロードには影響しない
// (ファイル名・タグ・メモは量に関係なく検索できる)
const CONTENT_TEXT_MAX_CHARS = Number(process.env.CONTENT_TEXT_MAX_CHARS || 300000);
// メモ・タグの上限。これらは文書一覧・検索の応答すべてに載り、AIエージェントが必ず読む。
// 人が書くメモとして十分な長さを残しつつ、応答を埋め尽くせないようにする
const MEMO_MAX_CHARS = Number(process.env.MEMO_MAX_CHARS || 4000);
const TAG_MAX_CHARS = 50;
const DOCUMENT_MAX_TAGS = 50;

const truncateContentText = (contentText) => {
	if (contentText == null || contentText.length <= CONTENT_TEXT_MAX_CHARS) {
		return {contentText, truncated: false};
	}
	return {contentText: contentText.slice(0, CONTENT_TEXT_MAX_CHARS), truncated: true};
};

const SQL_INSERT_DOCUMENT = `
	INSERT INTO documents (id, entry_file, preview_file, size, uploaded_by, uploaded_at, previous_id, content_truncated)
	VALUES (@id, @entry_file, @preview_file, @size, @uploaded_by, @uploaded_at, @previous_id, @content_truncated)
`;
// 本文は documents とは別の表に持つ(一覧・検索のたびに全文書の本文を読み通さないため。lib/db.js の document_contents の注)。
// 文書を登録するときは、SQL_INSERT_DOCUMENT と同じトランザクションで入れる
const SQL_INSERT_DOCUMENT_CONTENT = `
	INSERT INTO document_contents (document_id, content_text)
	VALUES (@id, @content_text)
`;

const SQL_INSERT_DOCUMENT_FTS = `
	INSERT INTO documents_fts (id, entry_file, content_text)
	VALUES (@id, @entry_file, @content_text)
`;

// アーカイブ(論理削除)された文書は全文検索の索引から外し、復元時に document_contents の本文から入れ直す。
// これでアーカイブがいくら増えても索引は「アクティブな文書の分」だけに保たれる(SQLite専用。
// Postgresは pg_trgm の部分インデックス(deleted_at IS NULL)で同じ効果を得ている)
const SQL_DELETE_DOCUMENT_FTS = `DELETE FROM documents_fts WHERE id = ?`;
const SQL_REINSERT_DOCUMENT_FTS = `
	INSERT INTO documents_fts (id, entry_file, content_text)
	SELECT d.id, d.entry_file, c.content_text
	FROM documents d LEFT JOIN document_contents c ON c.document_id = d.id
	WHERE d.id = ? AND d.id NOT IN (SELECT id FROM documents_fts)
`;

const SQL_SELECT_ACTIVE_DOCUMENTS = `
	SELECT id, entry_file, preview_file, size, uploaded_by, uploaded_at, memo, previous_id, content_truncated, render_status, render_error, render_file
	FROM documents
	WHERE deleted_at IS NULL
	ORDER BY uploaded_at DESC
`;

// 体裁つき表示(PDF)の状態で絞り込む。変換に失敗した文書を探す手段がこれまで無く、
// 管理画面からも「再実行すべき文書」を見つけられなかった
const SQL_SELECT_ACTIVE_DOCUMENTS_BY_RENDER_STATUS = `
	SELECT id, entry_file, preview_file, size, uploaded_by, uploaded_at, memo, previous_id, content_truncated, render_status, render_error, render_file
	FROM documents
	WHERE deleted_at IS NULL AND render_status = ?
	ORDER BY uploaded_at DESC
`;
// 値は限られているため、受け取った文字列をそのままSQLへ渡さず許可リストで確かめる
const RENDER_STATUS_VALUES = ["ok", "pending", "failed"];


// ファイル名・本文はFTS5(trigramトークナイザ)で部分一致検索する。日本語等CJKでも
// 単語分割不要で高速だが、3文字未満のクエリはヒットしないためLIKEにフォールバックする
// (タグは元々短い文字列でLIKEで十分高速なため、こちらは常にLIKEのまま)。
const MIN_FTS_QUERY_LENGTH = 3;

// ユーザー入力をFTS5のフレーズクエリとして安全に組み立てる(演算子等として解釈させない)
const toFtsPhraseQuery = (q) => `"${q.replace(/"/g, '""')}"`;

/**
 * 検索語をスペースで区切る。全角スペースも区切りとして扱う。
 *
 * 日本語入力のままスペースを打つと全角になるため、半角だけを見ていると
 * 「setup　md」が1語として扱われ、何も見つからない状態になる。
 */
const splitSearchTerms = (q) => String(q || "").split(/[\s\u3000]+/).filter((term) => term !== "");

/**
 * 複数の語を「すべて含む」条件(AND)として組み立てる。
 *
 * 語ごとの条件は ファイル名 / 本文 / メモ / タグ のいずれかに当たればよい(OR)。
 * 語と語はANDでつなぐ。「setup md」でファイル名 rpi_python_setup.md を見つけたい一方、
 * 「請求書 2026」のようにファイル名とタグにまたがる指定もしたいため。
 *
 * 本文とファイル名はFTS5(trigram)で引く。trigramは3文字ないと索引を引けないので、
 * それより短い語だけLIKEに落とす(「md」「AI」のような短い語は実際によく使われる)。
 *
 * @param useFts false のときは全部LIKEで組み立てる(Postgres・FTSが失敗したときの退避)
 * @param like   'LIKE' か 'ILIKE'(Postgresは大文字小文字を無視するためILIKE)
 * @returns {{where: string, params: object}}
 */
const buildSearchConditions = (terms, {useFts, like}) => {
	const params = {};
	const conditions = terms.map((term, index) => {
		const key = `q${index}`;
		params[key] = term;
		const parts = [];
		if (useFts && term.length >= MIN_FTS_QUERY_LENGTH) {
			params[`fts${index}`] = toFtsPhraseQuery(term);
			parts.push(`d.id IN (SELECT id FROM documents_fts WHERE documents_fts MATCH @fts${index})`);
		} else {
			parts.push(`d.entry_file ${like} '%' || @${key} || '%'`);
			// 本文は別の表(document_contents)。Postgres はこの表の本文に pg_trgm の索引がある
			parts.push(`d.id IN (SELECT document_id FROM document_contents WHERE content_text ${like} '%' || @${key} || '%')`);
		}
		parts.push(`d.memo ${like} '%' || @${key} || '%'`);
		// タグはJOINではなくEXISTSで見る。JOINだと語ごとに別の行へ当たったときに
		// 「すべて含む」を表せない(1行では1つのタグしか見えないため)
		parts.push(`EXISTS (SELECT 1 FROM document_tags t WHERE t.document_id = d.id AND t.tag ${like} '%' || @${key} || '%')`);
		return `(${parts.join(" OR ")})`;
	});
	return {where: conditions.join(" AND "), params};
};

const DOCUMENT_SEARCH_COLUMNS = "d.id, d.entry_file, d.preview_file, d.size, d.uploaded_by, d.uploaded_at, d.memo, d.previous_id";
const DELETED_SEARCH_COLUMNS = `${DOCUMENT_SEARCH_COLUMNS}, d.deleted_by, d.deleted_at`;

const buildSearchSql = (terms, {archived, useFts, like}) => {
	const {where, params} = buildSearchConditions(terms, {useFts, like});
	const sql = `
		SELECT ${archived ? DELETED_SEARCH_COLUMNS : DOCUMENT_SEARCH_COLUMNS}
		FROM documents d
		WHERE d.deleted_at IS ${archived ? "NOT NULL" : "NULL"}
		AND ${where}
		ORDER BY d.${archived ? "deleted_at" : "uploaded_at"} DESC
	`;
	return {sql, params};
};

/**
 * 文書を検索する。語がスペースで区切られていれば、すべてを含むものだけを返す。
 *
 * FTSが使えない語(3文字未満)や、FTSそのものが失敗した場合はLIKEへ落とす。
 * 落としても結果が減らないようにしているので、利用者からは同じに見える(速さだけ違う)。
 */
const searchDocuments = async (q, {archived = false} = {}) => {
	const terms = splitSearchTerms(q);
	if (terms.length === 0) return [];
	const isPostgres = ds.backend === "postgres";
	const like = isPostgres ? "ILIKE" : "LIKE";
	// アーカイブ済みはFTSの索引から外してあるので、索引を引くと何も出ない。LIKEで走査する
	// (索引なしだが、1万件規模でも実測100ms未満。アーカイブ画面は利用頻度も低い)
	if (!isPostgres && !archived) {
		try {
			const {sql, params} = buildSearchSql(terms, {archived, useFts: true, like});
			return await ds.all(sql, params);
		} catch (err) {
			logger.error(err, "::searchDocuments:fts_fallback");
		}
	}
	const {sql, params} = buildSearchSql(terms, {archived, useFts: false, like});
	return ds.all(sql, params);
};

const searchActiveDocuments = (q) => searchDocuments(q, {archived: false});

// アーカイブ(論理削除済み)の検索。アクティブと同じ組み立てを使い、対象だけを入れ替える。
// アーカイブ済みはFTSの索引に載せていないため本文へのLIKEになる(索引なしの走査だが、
// 1万件規模でも実測で100ms未満。アーカイブ画面は利用頻度も低い)
const searchDeletedDocuments = (q) => searchDocuments(q, {archived: true});

const SQL_SELECT_ACTIVE_DOCUMENT_BY_ID = `
	SELECT id, entry_file, preview_file, size, uploaded_by, uploaded_at, memo, previous_id, content_truncated, render_status, render_error, render_file
	FROM documents
	WHERE id = ? AND deleted_at IS NULL
`;

// アーカイブ済み文書もプレビュー/ダウンロードできるよう、状態を問わずidだけで引く
const SQL_SELECT_DOCUMENT_BY_ID = `
	SELECT id, entry_file, preview_file, size, uploaded_by, uploaded_at, memo, previous_id, deleted_by, deleted_at, content_truncated, render_status, render_error, render_file
	FROM documents
	WHERE id = ?
`;

// 文書復元時、ベクトル検索インデックス(Weaviate)へ再登録するためだけに使う
const SQL_SELECT_CONTENT_TEXT_BY_ID = `SELECT content_text FROM document_contents WHERE document_id = ?`;

const SQL_SOFT_DELETE_DOCUMENT = `
	UPDATE documents SET deleted_at = @deleted_at, deleted_by = @deleted_by
	WHERE id = @id AND deleted_at IS NULL
`;

const SQL_SELECT_DELETED_DOCUMENTS = `
	SELECT id, entry_file, preview_file, size, uploaded_by, uploaded_at, deleted_by, deleted_at, memo, previous_id, content_truncated, render_status, render_error, render_file
	FROM documents
	WHERE deleted_at IS NOT NULL
	ORDER BY deleted_at DESC
`;

const SQL_RESTORE_DOCUMENT = `
	UPDATE documents SET deleted_at = NULL, deleted_by = NULL
	WHERE id = ? AND deleted_at IS NOT NULL
`;

const SQL_UPDATE_DOCUMENT_MEMO = `UPDATE documents SET memo = ? WHERE id = ?`;
// 後から版を紐づける/解除する(アップロード時以外でprevious_idを書き換えるのはここだけ)
const SQL_UPDATE_DOCUMENT_PREVIOUS_ID = `UPDATE documents SET previous_id = ? WHERE id = ?`;

const SQL_SELECT_TAGS_BY_DOCUMENT_ID = `SELECT tag FROM document_tags WHERE document_id = ? ORDER BY tag`;
const SQL_DELETE_TAGS_BY_DOCUMENT_ID = `DELETE FROM document_tags WHERE document_id = ?`;
// ON CONFLICT DO NOTHING はSQLite(3.24+)・Postgres双方で有効(旧 INSERT OR IGNORE の可搬形)。
// document_tags は PRIMARY KEY(document_id, tag) のため重複挿入は無視される
const SQL_INSERT_TAG = `INSERT INTO document_tags (document_id, tag) VALUES (?, ?) ON CONFLICT DO NOTHING`;
// 版の紐付け: previous_idで「この文書が置き換えた旧版」を持つ。新版(next)は逆引きで求める。
// 旧版1つにつき新版は1つだけ(アップロード時に既に新版がある旧版の指定は409で拒否する)だが、
// 念のため新しいものを優先して1件に絞る
const SQL_SELECT_NEXT_VERSION_ID = `SELECT id FROM documents WHERE previous_id = ? ORDER BY uploaded_at DESC LIMIT 1`;
// 版履歴を辿る上限(循環や異常データで無限ループしないための保険)
const MAX_VERSION_CHAIN = 200;

const replaceDocumentTags = async (documentId, tags) => {
	await ds.transaction(async (tx) => {
		await tx.run(SQL_DELETE_TAGS_BY_DOCUMENT_ID, [documentId]);
		for (const tag of tags) await tx.run(SQL_INSERT_TAG, [documentId, tag]);
	});
};

const toDocumentResponse = async (row) => ({
	id: row.id,
	entryFile: row.entry_file,
	previewFile: row.preview_file,
	size: row.size,
	uploadedBy: row.uploaded_by,
	modified: row.uploaded_at,
	memo: row.memo,
	previousId: row.previous_id ?? null,
	nextId: (await ds.get(SQL_SELECT_NEXT_VERSION_ID, [row.id]))?.id ?? null,
	// 版をまたいで変わらない共有用のID。人に渡すリンクはこちらを使う
	alias: await DocumentAliases.aliasOf(row.id),
	contentTruncated: row.content_truncated === 1,
	// 版の差分を画面で出せる形式か(テキストと HTML。api/documents/:id/diff)
	diffable: isDiffable(row.entry_file),
	contentTextMaxChars: CONTENT_TEXT_MAX_CHARS,
	// 体裁つき表示(PDF変換)の状態。null=対象外、pending/ok/failed
	renderStatus: row.render_status ?? null,
	renderError: row.render_error ?? null,
	tags: (await ds.all(SQL_SELECT_TAGS_BY_DOCUMENT_ID, [row.id])).map((tagRow) => tagRow.tag)
});

const toDeletedDocumentResponse = async (row) => ({
	id: row.id,
	entryFile: row.entry_file,
	previewFile: row.preview_file,
	size: row.size,
	uploadedBy: row.uploaded_by,
	modified: row.uploaded_at,
	deletedBy: row.deleted_by,
	deletedAt: row.deleted_at,
	memo: row.memo,
	previousId: row.previous_id ?? null,
	nextId: (await ds.get(SQL_SELECT_NEXT_VERSION_ID, [row.id]))?.id ?? null,
	// 版をまたいで変わらない共有用のID。人に渡すリンクはこちらを使う
	alias: await DocumentAliases.aliasOf(row.id),
	tags: (await ds.all(SQL_SELECT_TAGS_BY_DOCUMENT_ID, [row.id])).map((tagRow) => tagRow.tag)
});

/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
/*
	文書一覧の変更(アップロード/削除)をSSEで全クライアントに通知する。
	接続はメモリ上のSetで保持するため、単一プロセス構成であることが前提。
*/
/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */

const sseClients = new Set();

// このプロセスに接続しているSSEクライアントへ実際に書き込む(ローカル配信)
const deliverDocumentsChanged = () => {
	for (const client of sseClients) {
		client.write("event: documents-changed\ndata: {}\n\n");
	}
};
const deliverProjectsChanged = () => {
	for (const client of sseClients) {
		client.write("event: projects-changed\ndata: {}\n\n");
	}
};
const deliverMockupsChanged = () => {
	for (const client of sseClients) {
		client.write("event: mockups-changed\ndata: {}\n\n");
	}
};
// 誰かの操作(アップロード・新しい版・タグ付け・アーカイブ・復元)を画面右下のポップアップ通知用に配信する。
// payloadは broadcastActivity() が作るJSON文字列(改行を含まない)をそのまま流す
const deliverDocumentActivity = (payload) => {
	for (const client of sseClients) {
		client.write(`event: document-activity\ndata: ${payload}\n\n`);
	}
};

// 変更通知は datastore の pub/sub 経由で発火する。SQLite(単一インスタンス)ではプロセス内で
// 即座にローカル配信され、Postgres(複数インスタンス)ではLISTEN/NOTIFYで全インスタンスへ伝播し、
// 各インスタンスが自分に繋がるSSEクライアントへ配信する(発行元インスタンスにも届く)。
// 呼び出し側の使い勝手は従来と同じ(broadcast*()を呼ぶだけ)。
// Miro へは自動で書き出さない(人が頼んだときだけ: lib/miro-export.js)
const broadcastDocumentsChanged = () => {
	ds.notify("documents_changed").catch((err) => logger.error({err}, "::notify:documents_changed"));
};
const broadcastProjectsChanged = () => {
	ds.notify("projects_changed").catch((err) => logger.error({err}, "::notify:projects_changed"));
};
const broadcastMockupsChanged = () => {
	ds.notify("mockups_changed").catch((err) => logger.error({err}, "::notify:mockups_changed"));
};

// 操作通知(ポップアップ用)のペイロードは Postgres の NOTIFY 上限(8000バイト)に収まるよう、
// ファイル名・タグを切り詰めて小さく保つ。userは操作者(APIキー経由ならキーの発行者)、
// viaApiKeyはAPIキー(AIエージェント等)経由の操作かどうか(自分自身の操作でも、APIキー経由なら
// 画面に通知を出すための判定に使う)
const ACTIVITY_MAX_TEXT = 200;
const ACTIVITY_MAX_TAGS = 20;
const truncateText = (value) => (value == null ? null : String(value).slice(0, ACTIVITY_MAX_TEXT));
const broadcastActivity = (req, {action, documentId, entryFile, tags, relatedEntryFile}) => {
	const payload = JSON.stringify({
		action,
		documentId,
		entryFile: truncateText(entryFile),
		relatedEntryFile: relatedEntryFile == null ? undefined : truncateText(relatedEntryFile),
		tags: Array.isArray(tags) ? tags.slice(0, ACTIVITY_MAX_TAGS).map((tag) => String(tag).slice(0, 50)) : undefined,
		user: truncateText(req.authData.user_identifier),
		viaApiKey: req.authData.viaApiKey != null,
		at: new Date().toISOString()
	});
	ds.notify("document_activity", payload).catch((err) => logger.error({err}, "::notify:document_activity"));
};

// 切断された利用者のSSEを閉じる。
// SSEは**繋いだ時にしか認証しない**ので、セッションやAPIキーを無効にしただけでは、
// 開いたままの接続に通知が流れ続ける(誰が何を上げたかが見え続ける)。
// keep は、管理者が自分自身を切ったときに操作していたセッションの目印
const closeRevokedSseClients = (payload) => {
	let info;
	try {
		info = JSON.parse(payload);
	} catch (err) {
		return;
	}
	for (const client of [...sseClients]) {
		const owner = client.sseOwner;
		if (owner == null || owner.user !== info.user) continue;
		if (owner.session != null && owner.session === info.keep) continue;
		client.sseCleanup();
		client.end();
	}
};

// 通知チャンネルを購読し、受信したら対応するローカル配信を行う
ds.subscribe(["documents_changed", "projects_changed", "mockups_changed", "document_activity", "sessions_revoked"], (channel, payload) => {
	if (channel === "sessions_revoked") {
		if (payload) closeRevokedSseClients(payload);
		return;
	}
	if (channel === "documents_changed") {
		deliverDocumentsChanged();
	} else if (channel === "projects_changed") {
		deliverProjectsChanged();
	} else if (channel === "mockups_changed") {
		deliverMockupsChanged();
	} else if (channel === "document_activity" && payload) {
		deliverDocumentActivity(payload);
	}
});

// ベクトル索引の状態(processing/ok/error)がバックグラウンドで変化するたびに、SSE経由で
// 「ベクトル索引」画面を開いている全クライアントへ反映する(indexDocumentはawaitせず
// fire-and-forgetで呼ぶため、完了をこの通知でしか知る術がない。詳細はvector-search.js参照)
VectorSearch.setStatusChangeListener(broadcastDocumentsChanged);

/**
 * 文書一覧変更通知 (SSE)
 * ブラウザ(ログインセッション)だけでなく、APIキー(Authorization: Bearer)でも購読できる
 * (readonlyキー可)。イベント: documents-changed / projects-changed / mockups-changed
 * (中身は{}。再取得のきっかけ)、
 * document-activity(誰が・どの文書に・何をしたか。JSON)。30秒ごとにコメント行(:heartbeat)を送る。
 * 切断中のイベントは再送しない(Last-Event-IDは未対応)ため、再接続後は必要に応じて一覧を取り直すこと
 */
app.get(BASE_URL_PATH + 'api/documents/events', requireAuth, (req, res) => {
	setHTTPHeaders(res);
	res.setHeader("Content-Type", "text/event-stream");
	res.setHeader("Connection", "keep-alive");
	// nginx等のリバースプロキシがレスポンスをバッファリングしてイベントが遅延・滞留しないようにする
	res.setHeader("X-Accel-Buffering", "no");
	res.flushHeaders();
	res.write(":connected\n\n");

	// 誰の接続か(利用者が切断されたときに閉じるため)。セッション経由なら、その目印も持つ
	res.sseOwner = {
		user: req.authData.user_identifier,
		session: req.authData.viaApiKey == null && req.sessionID != null ? Sessions.handleOf(req.sessionID) : null
	};
	sseClients.add(res);
	const heartbeat = setInterval(() => res.write(":heartbeat\n\n"), 30000);
	// 閉じた後に書き込むと例外になるので、止めるものを1か所にまとめておく
	res.sseCleanup = () => {
		clearInterval(heartbeat);
		sseClients.delete(res);
	};

	req.on("close", res.sseCleanup);
});

/**
 * 文書一覧
 */
app.get(BASE_URL_PATH + 'api/documents', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const q = String(req.query.q || "").trim();
		const renderStatus = String(req.query.renderStatus || "").trim();
		if (renderStatus !== "" && !RENDER_STATUS_VALUES.includes(renderStatus)) {
			res.status(400).json({error: `renderStatus は ${RENDER_STATUS_VALUES.join(" / ")} のいずれかを指定してください`});
			return;
		}
		let rows;
		if (renderStatus !== "") {
			// 絞り込みは検索語と併用しない(用途が「失敗した文書を探す」に限られるため)
			rows = await ds.all(SQL_SELECT_ACTIVE_DOCUMENTS_BY_RENDER_STATUS, [renderStatus]);
		} else {
			rows = q === "" ? await ds.all(SQL_SELECT_ACTIVE_DOCUMENTS) : await searchActiveDocuments(q);
		}
		const documents = await Promise.all(rows.map(toDocumentResponse));
		res.status(200).json(documents);
	} catch (err) {
		logger.error(err, "::api/documents:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 文書のベクトル(意味)検索。キーワードの部分一致ではなく、言い換え・表記ゆれを含めて
 * 意味的に近い文書を探す。Weaviate(WEAVIATE_URL環境変数)が設定されていない場合は
 * 任意機能として503を返す(既存のキーワード検索・文書管理には影響しない)
 */
app.get(BASE_URL_PATH + 'api/documents/search/vector', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!VectorSearch.isEnabled()) {
			res.status(503).json({error: "ベクトル検索は設定されていません(WEAVIATE_URL未設定)"});
			return;
		}
		const q = String(req.query.q || "").trim();
		if (q === "") {
			res.status(400).json({error: "q is required"});
			return;
		}
		const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
		const hits = await VectorSearch.search(q, limit);
		const documents = [];
		for (const hit of hits) {
			const row = await ds.get(SQL_SELECT_ACTIVE_DOCUMENT_BY_ID, [hit.documentId]);
			if (row == null) {
				continue;
			}
			documents.push({...(await toDocumentResponse(row)), snippet: hit.snippet, distance: hit.distance});
		}
		res.status(200).json(documents);
	} catch (err) {
		logger.error(err, "::api/documents/search/vector");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ベクトル検索のアクティブな全文書の索引状態(要 admin/readwrite ロール)。
 * 「ベクトル索引」画面(index.html)から呼ばれる。失敗した文書の再実行だけでなく、
 * チャンク分割方法や埋め込みモデルの変更後に成功済みの文書を再索引したい場合にも使う。
 * Weaviate未設定の場合もエラーにはせず enabled:false を返す(その場合 documents は常に空)
 */
app.get(BASE_URL_PATH + 'api/documents/vector-index/status', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json({
			enabled: VectorSearch.isEnabled(),
			documents: VectorSearch.isEnabled() ? await VectorSearch.listIndexStatuses() : []
		});
	} catch (err) {
		logger.error(err, "::api/documents/vector-index/status");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ベクトル検索の索引付けを1文書だけ再実行する(要 admin/readwrite ロール)
 */
app.post(BASE_URL_PATH + 'api/documents/:id/vector-index/retry', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!VectorSearch.isEnabled()) {
			res.status(503).json({error: "ベクトル検索は設定されていません(WEAVIATE_URL未設定)"});
			return;
		}
		const result = await VectorSearch.retryDocument(req.params.id);
		if (result == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(200).json(result);
	} catch (err) {
		logger.error(err, "::api/documents/:id/vector-index/retry");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 「全件を再索引」(要 admin/readwrite ロール)。アクティブな全文書を未処理へ戻し、サーバーが順に索引付けする。
 * 待たずに返る(進み具合は status で見る)。ブラウザを閉じても、途中で再起動しても続く
 */
app.post(BASE_URL_PATH + 'api/vector-index/reindex-all', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!VectorSearch.isEnabled()) {
			res.status(503).json({error: "ベクトル検索は設定されていません(WEAVIATE_URL未設定)"});
			return;
		}
		res.status(200).json({pending: await VectorSearch.queueReindexAll()});
	} catch (err) {
		logger.error(err, "::api/vector-index/reindex-all");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 「失敗・未処理を再実行」(要 admin/readwrite ロール)。失敗した文書を未処理へ戻し、
 * 未処理の文書をサーバーが順に索引付けする。待たずに返る
 */
app.post(BASE_URL_PATH + 'api/vector-index/retry-failed', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!VectorSearch.isEnabled()) {
			res.status(503).json({error: "ベクトル検索は設定されていません(WEAVIATE_URL未設定)"});
			return;
		}
		res.status(200).json({pending: await VectorSearch.queueRetryFailed()});
	} catch (err) {
		logger.error(err, "::api/vector-index/retry-failed");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ベクトル検索のチャンク分割設定を取得する(要 admin/readwrite ロール。画面表示用)。
 * GUIで上書きされていなければ環境変数(VECTOR_CHUNK_SIZE/VECTOR_CHUNK_OVERLAP)の既定値を返す
 */
app.get(BASE_URL_PATH + 'api/vector-index/settings', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await VectorSearch.getChunkSettings());
	} catch (err) {
		logger.error(err, "::api/vector-index/settings:get");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ベクトル検索のチャンク分割設定をGUIから変更する(要 admin ロール。システム全体に影響するため)。
 * 変更は新規に索引付けする文書からのみ反映され、既存の索引付け済み文書には遡って適用されない
 */
/**
 * DBと実ファイルの照合(要 admin ロール)。読み取りのみで、何も変更しない。
 */
app.get(BASE_URL_PATH + 'api/storage-reconcile', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await StorageReconcile.scan(DOCUMENTS_DIR));
	} catch (err) {
		logger.error(err, "::api/storage-reconcile");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 孤立ファイル(実ファイルはあるがDBに無い文書)をDBへ登録し直す(要 admin ロール)。
 *
 * **アーカイブ済みとして登録する**。元がアーカイブ済みだったかを知る手段が無いため、
 * 現役として復活させると一覧が汚れ、版の鎖も壊れて見える。アーカイブなら一覧は汚れず、
 * 必要なら既存の「復元」操作で戻せる(そのとき全文検索とベクトル索引にも入る)。
 *
 * タグ・メモ・版の鎖・アップロード者は、ファイルからは再生できないため空のままになる。
 */
app.post(BASE_URL_PATH + 'api/storage-reconcile/restore', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!StorageReconcile.isSupported()) {
			res.status(503).json({error: "このストレージ構成では対応していません(ローカル保存のみ)"});
			return;
		}
		const id = String(req.body?.id ?? "").trim();
		if (!StorageReconcile.isValidDocumentId(id)) {
			res.status(400).json({error: "文書IDの形式が正しくありません"});
			return;
		}
		if (await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [id]) != null) {
			res.status(409).json({error: "この文書は既にDBへ登録されています"});
			return;
		}
		const found = StorageReconcile.inspectOrphan(DOCUMENTS_DIR, id);
		if (!found.ok) {
			res.status(400).json({error: found.reason});
			return;
		}
		const extension = path.extname(found.entryFile).toLowerCase();
		if (!ENTRY_FILE_EXTENSIONS.includes(extension)) {
			res.status(400).json({error: "対応していない拡張子のため復元できません"});
			return;
		}

		// アップロードと同じ手順でプレビューと全文検索テキストを作り直す
		const buffer = await storage.readFile(id, found.entryFile);
		const officeContent = OFFICE_FILE_EXTENSIONS.includes(extension) ? convertOfficeDocument(buffer, extension) : null;
		const previewFile = extension === ".drawio"
			? null // .drawio は画面側が図をそのまま描画する(代替画像は無ければnullでよい)
			: await buildPreviewFile(id, found.entryFile, extension, officeContent);
		const extracted = await extractContentText(id, found.entryFile, extension, previewFile, officeContent);
		const {contentText, truncated} = truncateContentText(extracted);

		const now = new Date().toISOString();
		await ds.transaction(async (tx) => {
			const restoredRow = {
				id,
				entry_file: found.entryFile,
				preview_file: previewFile,
				content_text: contentText,
				size: found.sizeBytes,
				// 誰が入れたものか分からないため、復元であることが分かる値を入れる
				uploaded_by: `restored:${req.authData.user_identifier}`,
				// ファイルの更新時刻を採る(IDの年月とずれることがあるが、他に手がかりが無い)
				uploaded_at: found.modifiedAt || now,
				previous_id: null,
				content_truncated: truncated ? 1 : 0
			};
			await tx.run(SQL_INSERT_DOCUMENT, restoredRow);
			await tx.run(SQL_INSERT_DOCUMENT_CONTENT, restoredRow);
			// アーカイブ済みとして登録する。全文検索の索引には入れない
			// (アーカイブ済みは索引から外す方針のため。「復元」操作で入る)
			await tx.run(SQL_SOFT_DELETE_DOCUMENT, {id, deleted_at: now, deleted_by: `restored:${req.authData.user_identifier}`});
		});

		logger.info({audit: "reconcile_restore", user: req.authData.user_identifier, documentId: id, entryFile: found.entryFile}, "audit");
		await AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "reconcile_restore", documentId: id, entryFile: found.entryFile});
		broadcastDocumentsChanged();
		res.status(200).json({
			id,
			entryFile: found.entryFile,
			archived: true,
			note: "アーカイブ済みとして登録しました。内容を確認のうえ、必要なら「復元」してください。タグ・メモ・版の紐付けは復元できません"
		});
	} catch (err) {
		logger.error(err, "::api/storage-reconcile/restore");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 変換サービス(converter)の状態(要 admin ロール)。
 *
 * これまで到達性は起動時のログにしか出ておらず、画面から確かめる手段が無かった。
 * 変換が動かないときに「設定していないのか、落ちているのか」を切り分けられるようにする。
 */
app.get(BASE_URL_PATH + 'api/office-render/health', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!OfficeRender.isEnabled()) {
			// 未設定は異常ではない。converterを動かさない構成では概要プレビューだけで成立する
			res.status(200).json({enabled: false, reachable: false, checkedAt: new Date().toISOString()});
			return;
		}
		const health = await OfficeRender.checkHealth();
		res.status(200).json({
			enabled: true,
			reachable: health != null,
			checkedAt: new Date().toISOString(),
			...(health != null ? {
				libreOffice: health.libreOffice ?? null,
				// 変換サービスの土台(Node.js・OpenSSL・OS)。古いイメージは返さない
				runtime: health.runtime ?? null,
				apiVersion: health.apiVersion ?? null,
				maxBytes: health.maxBytes ?? null,
				timeoutSeconds: health.timeoutSeconds ?? null
			} : {})
		});
	} catch (err) {
		logger.error(err, "::api/office-render/health");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * HTML→PDFの変換サービス(pdf-converter)の状態(要 admin ロール)。
 * Office用(上)とは別のコンテナなので、状態も別々に見る。
 */
/**
 * ---- Miro 連携(管理者) ----
 * Document Manager が Miro のアプリとして、管理者が連携したアカウントの権限でボードへ資料を出す。
 * ここは連携そのもの(アプリの値・許可・ボードの選択・解除)。トークンもシークレットも応答に出さない
 * (lib/miro-connection.js)。アプリの値は環境変数(クラウドの秘密情報の保管庫から渡す)を優先し、
 * 無ければ管理画面で入力した値を使う。どちらも無いうちは、状態とアプリの値の保存だけが使える。
 */
const requireMiroConfigured = async (req, res, next) => {
	try {
		if (await MiroConnection.isConfigured()) {
			next();
			return;
		}
		res.status(404).json({error: "Miro のアプリの値(クライアントID・シークレット)が設定されていません。管理画面の「Miro 連携」で設定してください"});
	} catch (err) {
		next(err);
	}
};

/** Miro の失敗を、利用者に返すステータスへ直す(Miro 側の都合は 502、連携し直しが要るときは 409) */
const sendMiroError = (res, err, where) => {
	if (err.needsReconnect) {
		res.status(409).json({error: err.message, needsReconnect: true});
		return;
	}
	if (err.name === "MiroError") {
		logger.warn({error: err.message, status: err.status}, where);
		const status = err.status === 400 || err.status === 404 ? err.status : 502;
		res.status(status).json({error: err.message});
		return;
	}
	logger.error(err, where);
	res.status(500).json({error: "Internal Error"});
};

app.get(BASE_URL_PATH + 'api/miro/status', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const status = await MiroConnection.status();
		// 許可のあとの戻り先。Miro のアプリに登録する値と一致している必要があるため、管理画面に出す
		// (アプリを作る前から見えるよう、未設定でも返す)
		res.status(200).json({...status, redirectUri: MiroConnection.redirectUri(publicBaseUrl(req))});
	} catch (err) {
		sendMiroError(res, err, "::api/miro/status");
	}
});

/**
 * 連携を始める。Miro の許可の画面へ移す(ブラウザで開くURL)。
 * 戻ってきたのが送り出した本人か確かめるため、署名つきの state を渡し、乱数をセッションに覚える
 */
app.get(BASE_URL_PATH + 'api/miro/connect', requireAuth, requireAdmin, requireMiroConfigured, async (req, res) => {
	try {
		const user = req.authData.user_identifier;
		const {state, nonce} = MiroConnection.issueState(user);
		req.session.miroOAuthNonce = nonce;
		const redirectUri = MiroConnection.redirectUri(publicBaseUrl(req));
		const url = await MiroConnection.authorizeUrl({redirectUri, state});
		// 許可済みなら Miro はすぐに戻してくる。乱数を保存し終えてから移す
		await saveSession(req);
		res.redirect(url);
	} catch (err) {
		sendMiroError(res, err, "::api/miro/connect");
	}
});

/**
 * 許可の画面からの戻り先(Miro のアプリに登録する URL)。結果は画面へ戻して知らせる
 * (?miro=connected / ?miro=error&reason=…)。理由の詳細はログにだけ残す
 */
app.get(BASE_URL_PATH + 'api/miro/callback', requireAuth, requireAdmin, requireMiroConfigured, async (req, res) => {
	// 結果は管理の画面の「Miro 連携」のタブで知らせる
	const back = (query) => res.redirect(BASE_URL_PATH + "admin.html?" + new URLSearchParams({tab: "miro", ...query}).toString());
	const user = req.authData.user_identifier;
	const expectedNonce = req.session.miroOAuthNonce;
	delete req.session.miroOAuthNonce;
	try {
		if (req.query.error) {
			// 利用者が許可しなかった
			back({miro: "error", reason: "denied"});
			return;
		}
		const claims = MiroConnection.readState(req.query.state);
		if (claims == null || expectedNonce == null || claims.nonce !== expectedNonce || claims.user !== user) {
			logger.warn({user}, "::api/miro/callback: state が一致しません(期限切れ・別のブラウザ・やり直し)");
			back({miro: "error", reason: "state"});
			return;
		}
		if (typeof req.query.code !== "string" || req.query.code === "") {
			back({miro: "error", reason: "code"});
			return;
		}
		await MiroConnection.connect({code: req.query.code, redirectUri: MiroConnection.redirectUri(publicBaseUrl(req)), user, publicBaseUrl: publicBaseUrl(req)});
		await auditAdmin(req, "miro_settings", {target: "連携する"});
		back({miro: "connected"});
	} catch (err) {
		logger.warn({error: err.message, status: err.status}, "::api/miro/callback: 連携できませんでした");
		await auditAdmin(req, "miro_settings", {target: "連携する", result: AuditLog.RESULTS.FAILED});
		back({miro: "error", reason: "exchange"});
	}
});

/**
 * アプリの値(クライアントID・シークレット)を保存する。本体: {clientId, clientSecret}
 * 環境変数で設定されている環境では409(画面からは変えられない)。シークレットは暗号化して保存し、応答にも出さない
 */
app.put(BASE_URL_PATH + 'api/miro/credentials', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const clientId = String(req.body?.clientId ?? "").trim();
		const clientSecret = String(req.body?.clientSecret ?? "").trim();
		await MiroConnection.saveCredentials({clientId, clientSecret}, req.authData.user_identifier);
		await auditAdmin(req, "miro_settings", {target: "アプリの値を保存"});
		res.status(200).json({...(await MiroConnection.status()), redirectUri: MiroConnection.redirectUri(publicBaseUrl(req))});
	} catch (err) {
		if (err.name === "MiroError" && (err.status === 400 || err.status === 409)) {
			res.status(err.status).json({error: err.message});
			return;
		}
		sendMiroError(res, err, "::api/miro/credentials");
	}
});

/** 管理画面で保存したアプリの値を消す(連携も解除する) */
app.delete(BASE_URL_PATH + 'api/miro/credentials', requireAuth, requireAdmin, async (req, res) => {
	try {
		await MiroConnection.clearCredentials(req.authData.user_identifier);
		await auditAdmin(req, "miro_settings", {target: "アプリの値を消す"});
		res.status(204).end();
	} catch (err) {
		if (err.name === "MiroError" && err.status === 409) {
			res.status(409).json({error: err.message});
			return;
		}
		sendMiroError(res, err, "::api/miro/credentials");
	}
});

/** 貼り先の候補(連携しているチームのボード)。?q= で名前を絞れる */
app.get(BASE_URL_PATH + 'api/miro/boards', requireAuth, requireAdmin, requireMiroConfigured, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const search = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : undefined;
		res.status(200).json({boards: await MiroConnection.listBoards({search})});
	} catch (err) {
		sendMiroError(res, err, "::api/miro/boards");
	}
});

/** 貼り先のボードを決める。本体: {boardId} */
app.put(BASE_URL_PATH + 'api/miro/settings', requireAuth, requireAdmin, requireMiroConfigured, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const boardId = req.body?.boardId;
		if (typeof boardId !== "string" || !/^[A-Za-z0-9_=\-]{1,64}$/.test(boardId)) {
			res.status(400).json({error: "boardId を指定してください"});
			return;
		}
		const board = await MiroConnection.setBoard(boardId, req.authData.user_identifier);
		await auditAdmin(req, "miro_settings", {target: `貼り先のボード: ${boardId}`});
		res.status(200).json(board);
	} catch (err) {
		sendMiroError(res, err, "::api/miro/settings");
	}
});

/** 連携を解除する(Miro 側のトークンも取り消す) */
app.delete(BASE_URL_PATH + 'api/miro/connection', requireAuth, requireAdmin, requireMiroConfigured, async (req, res) => {
	try {
		await MiroConnection.disconnect(req.authData.user_identifier);
		await auditAdmin(req, "miro_settings", {target: "連携を解除"});
		res.status(204).end();
	} catch (err) {
		sendMiroError(res, err, "::api/miro/connection");
	}
});

app.get(BASE_URL_PATH + 'api/html-pdf/health', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!HtmlPdf.isEnabled()) {
			// 未設定は異常ではない。「PDFでダウンロード」が出ないだけ
			res.status(200).json({enabled: false, reachable: false, checkedAt: new Date().toISOString()});
			return;
		}
		const health = await HtmlPdf.checkHealth();
		res.status(200).json({
			enabled: true,
			reachable: health != null,
			checkedAt: new Date().toISOString(),
			...(health != null ? {
				chromium: health.chromium ?? null,
				// 変換サービスの土台(Node.js・OpenSSL・OS)。古いイメージは返さない
				runtime: health.runtime ?? null,
				apiVersion: health.apiVersion ?? null,
				maxBytes: health.maxBytes ?? null,
				timeoutSeconds: health.timeoutSeconds ?? null,
				// 変換できる形式。draw.io に対応する前のイメージ(1.0.x)は formats を返さないので html だけとみなす
				formats: Array.isArray(health.formats) ? health.formats : ["html"]
			} : {})
		});
	} catch (err) {
		logger.error(err, "::api/html-pdf/health");
		res.status(500).json({error: "Internal Error"});
	}
});

/* ---- 管理画面「サーバー」の共通の形(共通アーキテクチャ 構成 6.2・6.3)。画面はデザインテンプレートの admin.js が描く ---- */

const RATE_LIMIT_ENV = Object.freeze({authenticated: "RATE_LIMIT_AUTHENTICATED", anonymous: "RATE_LIMIT_ANONYMOUS"});
const RATE_LIMIT_KIND_LABELS = Object.freeze({authenticated: "ログインした人・APIキー", anonymous: "ログインしていない呼び出し"});
const RATE_LIMIT_SOURCE_LABELS = Object.freeze({setting: "管理画面で変更", env: "環境変数", default: "既定"});

/** API の回数の上限(共通の形)。source は setting(管理画面で変更)/ env(環境変数)/ default(既定) */
const commonRateLimitView = async () => {
	const current = await rateLimitSettings.current();
	return {
		windowMinutes: RateLimit.WINDOW_MS / 60000,
		disabled: RATE_LIMIT_DISABLED,
		...Object.fromEntries(RateLimit.KINDS.map((kind) => [kind, {
			limit: current[kind].limit,
			source: current[kind].source,
			env: RATE_LIMIT_ENV[kind],
			min: RateLimit.RANGES[kind].min,
			max: RateLimit.RANGES[kind].max,
			updatedBy: current[kind].updatedBy ?? null,
			updatedAt: current[kind].updatedAt ?? null
		}]))
	};
};

/**
 * 機能の On/Off(共通の形)。editable の機能は管理画面で切り替えられる(PUT api/server-status/features/{key})。
 * 構成(環境変数)で決まる機能は、On / Off の表示だけ
 */
const featureList = async () => {
	const mockups = await mockupsSetting();
	return [
		{key: "mockups", name: "モックアップ", enabled: mockups.enabled, editable: mockups.storageSupported,
			note: mockups.storageSupported
				? (mockups.fromSetting ? `管理画面で変更(${mockups.updatedBy ?? "不明"})` : `環境変数 MOCKUPS_ENABLED の値(${mockups.envDefault ? "On" : "Off"})`)
				: "置き場所が local でない構成では使えない(STORAGE_BACKEND)"},
		{key: "vector_search", name: "意味検索(Weaviate)", enabled: VectorSearch.isEnabled(), editable: false, note: "環境変数 WEAVIATE_URL"},
		{key: "office_render", name: "体裁つき表示(Office → PDF)", enabled: OfficeRender.isEnabled(), editable: false, note: "環境変数 OFFICE_RENDER_URL"},
		{key: "html_pdf", name: "PDF でダウンロード(HTML・Markdown・draw.io)", enabled: HtmlPdf.isEnabled(), editable: false, note: "環境変数 HTML_PDF_URL"},
		{key: "miro", name: "Miro 連携", enabled: await MiroConnection.isConfigured().catch(() => false), editable: false,
			note: "アプリの値は「Miro 連携」のタブか環境変数で設定"}
	];
};

/** 期限が最長を超えている有効な APIキー(期限なしと同じ扱い。作りの上は出来ないはずの物) */
const SQL_COUNT_OVERLONG_API_KEYS = `SELECT COUNT(*) AS count FROM api_keys WHERE revoked_at IS NULL AND expires_at > ?`;
const SQL_COUNT_ACTIVE_API_KEYS = `SELECT COUNT(*) AS count FROM api_keys WHERE revoked_at IS NULL AND expires_at > ?`;

/** セキュリティ設定(共通の形)。state は ok / warn / bad。危ない設定の抜けを、この表で見つけられるようにする */
const securityRows = async (rateLimit) => {
	const nowIso = new Date().toISOString();
	const overlongAt = new Date(Date.now() + (ApiKeys.MAX_EXPIRY_DAYS + 1) * 24 * 60 * 60 * 1000).toISOString();
	const [overlong, active] = await Promise.all([
		ds.get(SQL_COUNT_OVERLONG_API_KEYS, [overlongAt]),
		ds.get(SQL_COUNT_ACTIVE_API_KEYS, [nowIso])
	]);
	const sessionHours = SESSION_MAX_AGE_MS / (60 * 60 * 1000);
	const rows = [
		AUTH_DISABLED
			? {label: "認証の方式", value: "認証を切っている(AUTH_DISABLED)", state: "bad", note: "開発用。誰でも管理者として入れる。本番では設定しない"}
			: {label: "認証の方式", value: `OpenID Connect(${RuntimeInfo.hostOf(process.env.OIDC_ISSUER) ?? "未設定"})`, state: "ok", note: "開発モードではない(AUTH_DISABLED は未設定)"},
		{label: "ログインできる人", value: "台帳に登録したメールアドレスだけ", state: "ok", note: "台帳は「利用者」のタブ"},
		rateLimit.disabled
			? {label: "API の回数の上限", value: "切っている(RATE_LIMIT_DISABLED)", state: "bad", note: "テスト用。本番では設定しない"}
			: {label: "API の回数の上限", value: "有効", state: "ok", note: "RATE_LIMIT_DISABLED は未設定"},
		...RateLimit.KINDS.map((kind) => ({
			label: `回数の上限(${RATE_LIMIT_KIND_LABELS[kind]})`,
			value: `${rateLimit[kind].limit} 回 / ${rateLimit.windowMinutes} 分`,
			state: rateLimit.disabled ? "warn" : "ok",
			note: `出どころ: ${RATE_LIMIT_SOURCE_LABELS[rateLimit[kind].source] ?? rateLimit[kind].source}${rateLimit[kind].source === "env" ? `(${RATE_LIMIT_ENV[kind]})` : ""}`
		})),
		{label: "セッションの寿命", value: `${sessionHours} 時間`, state: sessionHours > 24 ? "warn" : "ok",
			note: process.env.SESSION_MAX_AGE_HOURS ? "環境変数 SESSION_MAX_AGE_HOURS" : "既定(SESSION_MAX_AGE_HOURS で変更可)"},
		{label: "APIキーの最長の期限", value: `${ApiKeys.MAX_EXPIRY_DAYS} 日`, state: "ok", note: "これより長いキーは発行できない"},
		{label: "無期限の APIキー", value: `${Number(overlong?.count ?? 0)} 件`, state: Number(overlong?.count ?? 0) === 0 ? "ok" : "warn",
			note: "期限のないキー、最長の期限を超えるキーの数"},
		{label: "有効な APIキー", value: `${Number(active?.count ?? 0)} 件`, note: "持ち主は「セッション」のタブ"},
		{label: "管理者の踏み台(ADMIN_EMAIL)", value: process.env.ADMIN_EMAIL ? "設定あり" : "設定なし",
			note: "管理者が 0 人のときだけ、このメールアドレスを管理者にする"}
	];
	return rows;
};

/** 大きさを人の読める形にする(管理の画面の「このサーバー」用。admin.js と同じ 1024 区切り) */
const formatBytesForAdmin = (n) => {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = Number(n) || 0;
	let i = 0;
	while (value >= 1024 && i < units.length - 1) {
		value /= 1024;
		i += 1;
	}
	return `${i ? value.toFixed(1) : value} ${units[i]}`;
};

// 取り扱っている物の数(管理の画面の「このサーバー」)。数えるだけなので、開くたびに数えても軽い
const SQL_COUNT_DOCUMENTS_FOR_ADMIN = `
	SELECT COUNT(*) AS total, SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS active, COALESCE(SUM(size), 0) AS bytes
	FROM documents
`;
const SQL_COUNT_MOCKUPS_FOR_ADMIN = `SELECT COUNT(*) AS total, SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS active FROM mockups`;
const SQL_COUNT_PROJECTS_FOR_ADMIN = `SELECT COUNT(*) AS total, SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS active FROM projects`;
/** 現役・アーカイブ・合計を 1 つの文にする */
const countText = (row) => {
	const total = Number(row?.total ?? 0);
	const active = Number(row?.active ?? 0);
	return `現役 ${active} 件・アーカイブ ${total - active} 件(合計 ${total} 件)`;
};

/** 「このサーバー」に足す項目(共通の形の extra) */
const statusExtras = async () => {
	const integrity = DbIntegrity.getLastResult();
	const integrityText = integrity == null ? "未確認"
		: !integrity.supported ? `このデータベース(${integrity.backend})では確かめない`
			: `${integrity.healthy ? "問題なし" : `問題あり(${integrity.problemCount} 件)`}・${integrity.modeLabel ?? integrity.mode}・${integrity.checkedAt}`;
	const [documents, projects, mockupsOn] = await Promise.all([
		ds.get(SQL_COUNT_DOCUMENTS_FOR_ADMIN),
		ds.get(SQL_COUNT_PROJECTS_FOR_ADMIN),
		mockupsEnabled()
	]);
	const extras = [
		// 旧い版は、新しい版を登録したときにアーカイブへ移るので、アーカイブの数に入る
		{label: "文書", value: countText(documents)},
		// 登録したときの大きさの合計。プレビュー用に作った PDF などは入らない(ディスクの使用量とは少し違う)
		{label: "文書の大きさの合計(登録したファイル)", value: formatBytesForAdmin(documents?.bytes)},
		{label: "プロジェクト", value: countText(projects)}
	];
	if (mockupsOn) extras.push({label: "モックアップ", value: countText(await ds.get(SQL_COUNT_MOCKUPS_FOR_ADMIN))});
	extras.push(
		{label: "同梱クライアントの版", value: bundledSkillClientVersion() ?? "不明"},
		{label: "DB の整合性(最後の確認)", value: integrityText}
	);
	return extras;
};

/**
 * サーバーの状態(要 admin ロール)。
 *
 * 版・起動時刻・DBの状態を1箇所で返す。SSHできない状況でも「展開できたのか」
 * 「ただ再起動しただけか」「DBは壊れていないか」を判断できるようにするのが目的。
 *
 * 公開の api/version には起動時刻を載せない(スキャンに余計な材料を与えない)。
 * DBのファイルはパスではなく名前だけを返す(ディレクトリ構成を晒さない)。
 */
app.get(BASE_URL_PATH + 'api/server-status', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const build = versionInfo != null ? String(versionInfo.VERSION || "") : "";
		const rateLimit = await commonRateLimitView();
		// sqliteのときだけ、DBファイルの一覧とサイズを返す。旧バージョンのファイルは移行時に
		// 残す設計のため、ここに並ぶことで「切り戻せる状態か」も分かる
		let database = {backend: ds.backend};
		if (ds.backend === "sqlite") {
			const db = require("./lib/db.js");
			const dir = path.dirname(db.name);
			const current = path.basename(db.name);
			const files = fs.readdirSync(dir)
				.filter((name) => name.endsWith(".sqlite"))
				.sort()
				.map((name) => ({
					name,
					current: name === current,
					sizeBytes: (() => {
						try { return fs.statSync(path.join(dir, name)).size; } catch { return null; }
					})()
				}));
			database = {backend: ds.backend, files};
		}
		res.status(200).json({
			version: displayVersion(build),
			build: build || null,
			revision: versionInfo != null && versionInfo.REVISION ? String(versionInfo.REVISION) : null,
			builtAt: versionInfo != null && versionInfo.BUILT_AT ? String(versionInfo.BUILT_AT) : null,
			startedAt: STARTED_AT,
			uptimeSeconds: Math.floor(process.uptime()),
			skillClientVersion: bundledSkillClientVersion(),
			database,
			// 起動時に確認した結果。画面を開いただけで検査を走らせないため、前回の結果を見せる
			integrity: DbIntegrity.getLastResult(),
			// ここから下は、共通の形(共通アーキテクチャ 構成 6.3)。画面はデザインテンプレートの admin.js が描く
			rateLimit,
			features: await featureList(),
			security: await securityRows(rateLimit),
			extra: await statusExtras()
		});
	} catch (err) {
		logger.error(err, "::api/server-status");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 動いている部品の版(要 admin ロール)。本体・DB・変換サービス(Office・PDF)・Weaviate を 1 行ずつ返す。
 * 土台の部品(Node.js・OpenSSL・OS・DB)に脆弱性が出たとき、当てはまるかを SSH せずに判断できるようにする。
 * 変換サービスと Weaviate には問い合わせるので数秒かかることがある(画面は先に api/server-status を出し、これはあとから読む)
 */
app.get(BASE_URL_PATH + 'api/server-status/components', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const build = versionInfo != null ? String(versionInfo.VERSION || "") : "";
		// 相手ごとに、使っているか・届くか・掛かった時間・最後に成功した時刻(共通アーキテクチャ 構成 6.2)
		const serviceOf = async (key, name, enabled, check, describe) => {
			if (!enabled) return {key, name, configured: false};
			const m = await connectionTracker.measure(key, check);
			const common = {key, name, configured: true, reachable: m.reachable, latencyMs: m.latencyMs, lastSuccessAt: m.lastSuccessAt};
			if (!m.reachable) return {...common, error: m.error ?? "応答がありません"};
			return {...common, ...describe(m.value)};
		};
		const storageProducts = {local: "ローカルのディスク", s3: "Amazon S3(互換)", gcs: "Google Cloud Storage"};
		// Weaviate のモジュールは、いま使っているベクトライザーを先に出し、ほかは数と名前を 1 行にまとめる
		const vectorizer = VectorSearch.isEnabled() ? await VectorSearch.getVectorizerSetting().catch(() => null) : null;
		const [database, storageRow, idp, office, pdf, weaviate] = await Promise.all([
			serviceOf("database", "データベース", true, async () => {
				const version = await RuntimeInfo.databaseVersion(ds);
				return version == null ? {reachable: false, error: "問い合わせに答えません"} : {version};
			}, (h) => ({product: ds.backend === "sqlite" ? "SQLite(本体に同梱)" : "PostgreSQL", version: h.version})),
			serviceOf("storage", "ファイルの置き場", true, async () => {
				// 無い名前を確かめるだけ(届かない・権限が無いときは例外になる)
				await storage.exists("__dm_connection_check__", "probe");
				return {};
			}, () => ({product: storageProducts[Storage.STORAGE_BACKEND] ?? Storage.STORAGE_BACKEND, version: null,
				details: [{label: "種類", value: Storage.STORAGE_BACKEND}]})),
			serviceOf("idp", "IdP(ログイン)", !AUTH_DISABLED && Boolean(process.env.OIDC_ISSUER), () => RuntimeInfo.idpInfo(process.env.OIDC_ISSUER),
				() => ({product: "OpenID Connect", version: null, details: [{label: "接続先", value: RuntimeInfo.hostOf(process.env.OIDC_ISSUER) ?? "不明"}]})),
			serviceOf("office", "変換サービス(Office → PDF)", OfficeRender.isEnabled(), () => OfficeRender.checkHealth(),
				(h) => ({version: h.libreOffice ?? null, product: "LibreOffice", runtime: h.runtime ?? null, apiVersion: h.apiVersion ?? null})),
			serviceOf("pdf", "変換サービス(HTML・draw.io → PDF)", HtmlPdf.isEnabled(), () => HtmlPdf.checkHealth(),
				(h) => ({version: h.chromium ?? null, product: "Chromium", runtime: h.runtime ?? null, apiVersion: h.apiVersion ?? null})),
			serviceOf("weaviate", "意味検索(Weaviate)", VectorSearch.isEnabled(), () => RuntimeInfo.weaviateInfo(process.env.WEAVIATE_URL),
				(h) => ({version: h.version, product: "Weaviate",
					...RuntimeInfo.summarizeWeaviateModules(h.modules, vectorizer?.vectorizer ?? null, (vectorizer?.options ?? []).map((o) => o.key))}))
		]);
		// データベースの行は、届かなくても製品の名前は出す(何につながっていないのかが分かるように)
		if (database.reachable === false) database.product = ds.backend === "sqlite" ? "SQLite(本体に同梱)" : "PostgreSQL";
		const installed = RuntimeInfo.packages();
		res.status(200).json({
			checkedAt: new Date().toISOString(),
			components: [
				{key: "app", name: "Document Manager", configured: true, reachable: true, product: "Document Manager", version: displayVersion(build) || null,
					runtime: RuntimeInfo.appRuntime()},
				database, storageRow, idp, office, pdf, weaviate
			],
			// 直接使っているライブラリ(全部は api/server-status/packages)
			dependencies: installed.packages.filter((pkg) => pkg.direct).map(({name, version}) => ({name, version})),
			packageCount: installed.packages.length,
			packageSource: installed.source
		});
	} catch (err) {
		logger.error(err, "::api/server-status/components");
		res.status(500).json({error: "Internal Error"});
	}
});

/** つながりの確認の、最後に成功した時刻(このプロセスが覚えている間) */
const connectionTracker = RuntimeInfo.createConnectionTracker();

/**
 * API の回数の上限を変える(共通の形。要 admin ロール)。{authenticated | anonymous: 回数} → 新しい rateLimit。
 * 範囲の外は 400。保存した台はすぐ、ほかの台は 30 秒以内に効く。監査ログに残す
 */
app.put(BASE_URL_PATH + 'api/server-status/rate-limit', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const changed = await updateRateLimits(req, res);
		if (changed) res.status(200).json(await commonRateLimitView());
	} catch (err) {
		logger.error(err, "::api/server-status/rate-limit");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 機能を切り替える(共通の形。要 admin ロール)。{enabled} → その機能の新しい状態。
 * 構成で決まる機能(editable でない)は 400、知らない機能は 404。監査ログに残す
 */
app.put(BASE_URL_PATH + 'api/server-status/features/:key', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const feature = (await featureList()).find((item) => item.key === req.params.key);
		if (feature == null) {
			res.status(404).json({error: "その機能はありません"});
			return;
		}
		if (typeof req.body?.enabled !== "boolean") {
			res.status(400).json({error: "enabled は true か false で指定してください"});
			return;
		}
		if (!feature.editable) {
			res.status(400).json({error: "この機能は構成(環境変数)で決まるため、ここでは切り替えられません"});
			return;
		}
		// いま切り替えられるのはモックアップだけ
		await AppSettings.setBoolean(AppSettings.KEYS.MOCKUPS_ENABLED, req.body.enabled, req.authData.user_identifier);
		await auditAdmin(req, "feature_toggle", {target: feature.name, detail: {key: feature.key, enabled: req.body.enabled}});
		res.status(200).json((await featureList()).find((item) => item.key === req.params.key));
	} catch (err) {
		logger.error(err, "::api/server-status/features");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 入っている npm の部品の一覧(部品表。要 admin ロール)。`?q=` で名前の部分一致。
 * 「この部品のこの版が入っているか」を調べるのに使う(入れ子に入った別の版も出る)
 */
app.get(BASE_URL_PATH + 'api/server-status/packages', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const installed = RuntimeInfo.packages();
		const q = String(req.query.q ?? "").trim().toLowerCase();
		const list = q === "" ? installed.packages : installed.packages.filter((pkg) => pkg.name.toLowerCase().includes(q));
		res.status(200).json({source: installed.source, total: installed.packages.length, count: list.length, packages: list});
	} catch (err) {
		logger.error(err, "::api/server-status/packages");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * DBの整合性を確認する(要 admin ロール)。
 *
 * SQLiteの破損は、書き込みは通り続けたまま一部のページだけ読めなくなる形で進むことがあり、
 * 画面上は正常に見えるのに特定の文書だけ消えている、という気づきにくい壊れ方をする。
 * 起動時にも自動で簡易確認しているが(結果はログ)、任意のタイミングで確認できるようにする。
 *
 * `?mode=full` は索引と表の整合まで検査する。確実だが、better-sqlite3は同期APIのため
 * 検査中はサーバーの他の処理が止まる。大きなDBでは業務時間外に実行すること。
 */
app.get(BASE_URL_PATH + 'api/db-integrity', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const mode = DbIntegrity.MODES.includes(String(req.query.mode)) ? String(req.query.mode) : "quick";
		const result = await DbIntegrity.check(mode);
		// 重い確認(厳密)を実行したことは、監査ログに残す(共通アーキテクチャ 構成 6.2)
		await auditAdmin(req, "db_integrity", {target: result.modeLabel ?? mode,
			result: result.supported && !result.healthy ? AuditLog.RESULTS.FAILED : AuditLog.RESULTS.SUCCESS,
			detail: {mode, healthy: result.healthy ?? null, problemCount: result.problemCount ?? null}});
		if (result.supported && !result.healthy) {
			logger.error({problems: result.problems, problemCount: result.problemCount, user: req.authData.user_identifier}, "DBの整合性に問題が見つかりました");
		}
		res.status(200).json(result);
	} catch (err) {
		logger.error(err, "::api/db-integrity");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * SQLite のファイルを詰める(VACUUM。./lib/vacuum.js)。管理の画面の「サーバー」のタブの設定の節。
 * 状態はデータベースを読まずに返す(ページの数だけ数える)。詰めている間は、上のメンテナンス中の扱いで 503 になる
 * (終わりは api/maintenance で待つ)。PostgreSQL のときは {available: false} で、画面は節ごと出さない
 */
app.get(BASE_URL_PATH + 'api/database/vacuum', requireAuth, requireAdmin, requireSession, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(Vacuum.describe());
	} catch (err) {
		logger.error(err, "::api/database/vacuum");
		res.status(500).json({error: "Internal Error"});
	}
});

// 詰め始める(202。終わるのは待たない)。画面でログインした管理者だけ(APIキーでは始められない)
app.post(BASE_URL_PATH + 'api/database/vacuum', requireAuth, requireAdmin, requireSession, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const before = Vacuum.describe();
		if (!before.available) {
			res.status(400).json({error: "ファイルを詰める(VACUUM)のは、データを SQLite に置くときだけです。", code: "unavailable"});
			return;
		}
		if (before.running) {
			res.status(409).json({error: "いま詰めている最中です。", code: "running"});
			return;
		}
		if (!before.enoughSpace) {
			res.status(409).json({error: "空きディスクが足りないため、詰められません。", code: "insufficient_space",
				diskFreeBytes: before.diskFreeBytes, requiredBytes: before.requiredBytes});
			return;
		}
		// 始める前に監査ログへ残す(詰めている間はデータベースに書けないため)
		await auditAdmin(req, "db_vacuum", {target: before.fileName, detail: {fileBytes: before.fileBytes, freeBytes: before.freeBytes}});
		const result = Vacuum.start(req.authData.user_identifier);
		if (result.status !== "started") {
			res.status(409).json({error: result.status === "running" ? "いま詰めている最中です。" : "空きディスクが足りないため、詰められません。", code: result.status});
			return;
		}
		res.status(202).json(Vacuum.describe());
	} catch (err) {
		logger.error(err, "::api/database/vacuum:start");
		res.status(500).json({error: "Internal Error"});
	}
});

app.put(BASE_URL_PATH + 'api/vector-index/settings', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!VectorSearch.isEnabled()) {
			res.status(503).json({error: "ベクトル検索は設定されていません(WEAVIATE_URL未設定)"});
			return;
		}
		const chunkSize = Number(req.body.chunkSize);
		const chunkOverlap = Number(req.body.chunkOverlap);
		const settings = await VectorSearch.updateChunkSettings({chunkSize, chunkOverlap}, req.authData.user_identifier);
		await auditAdmin(req, "vector_settings", {target: "分割の設定", detail: {chunkSize, chunkOverlap}});
		res.status(200).json(settings);
	} catch (err) {
		if (err instanceof Error && /chunkSize|chunkOverlap/.test(err.message)) {
			res.status(400).json({error: err.message});
			return;
		}
		logger.error(err, "::api/vector-index/settings:put");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ベクトル検索のチャンク分割設定を環境変数の既定値に戻す(要 admin ロール)
 */
app.delete(BASE_URL_PATH + 'api/vector-index/settings', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!VectorSearch.isEnabled()) {
			res.status(503).json({error: "ベクトル検索は設定されていません(WEAVIATE_URL未設定)"});
			return;
		}
		const reset = await VectorSearch.resetChunkSettings();
		await auditAdmin(req, "vector_settings", {target: "分割の設定(既定に戻す)"});
		res.status(200).json(reset);
	} catch (err) {
		logger.error(err, "::api/vector-index/settings:delete");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 現在有効なベクトライザーと、選択可能な候補一覧(環境変数が設定済みかどうか含む)を取得する
 * (要 admin/readwrite ロール。画面表示用)。認証情報そのものは含めない
 */
app.get(BASE_URL_PATH + 'api/vector-index/vectorizer', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await VectorSearch.getVectorizerSetting());
	} catch (err) {
		logger.error(err, "::api/vector-index/vectorizer:get");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ベクトライザーをGUIから切り替える(要 admin ロール。システム全体に影響するため)。
 * 必要な環境変数が未設定の候補への切り替えは400を返す。切り替えに伴い既存コレクションを
 * 削除し全文書の索引状態を未処理へ戻すため、応答後に「全件を再索引」を行うことを画面側で促す
 */
app.put(BASE_URL_PATH + 'api/vector-index/vectorizer', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!VectorSearch.isEnabled()) {
			res.status(503).json({error: "ベクトル検索は設定されていません(WEAVIATE_URL未設定)"});
			return;
		}
		const settings = await VectorSearch.updateVectorizerSetting(String(req.body.vectorizer || ""), req.authData.user_identifier);
		await auditAdmin(req, "vector_settings", {target: `ベクトライザー: ${String(req.body.vectorizer || "")}`});
		res.status(200).json(settings);
	} catch (err) {
		if (err instanceof Error && /vectorizer|環境変数/.test(err.message)) {
			res.status(400).json({error: err.message});
			return;
		}
		logger.error(err, "::api/vector-index/vectorizer:put");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ベクトライザーを環境変数の既定値に戻す(要 admin ロール)
 */
app.delete(BASE_URL_PATH + 'api/vector-index/vectorizer', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!VectorSearch.isEnabled()) {
			res.status(503).json({error: "ベクトル検索は設定されていません(WEAVIATE_URL未設定)"});
			return;
		}
		const resetVectorizer = await VectorSearch.resetVectorizerSetting();
		await auditAdmin(req, "vector_settings", {target: "ベクトライザー(既定に戻す)"});
		res.status(200).json(resetVectorizer);
	} catch (err) {
		logger.error(err, "::api/vector-index/vectorizer:delete");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 文書アップロード (html / mhtml / markdown / pdf 単一ファイル)
 * ファイルサイズの上限はUPLOAD_MAX_BYTES(既定100MB)。超過時はexpress-fileuploadが
 * 413で切断する(abortOnLimit)。認証チェックの方を先に行うため、未認証のリクエストは
 * このサイズ判定にすら到達しない
 */
app.post(BASE_URL_PATH + 'api/documents', requireAuth, requireWrite, fileUpload({
	limits: {fileSize: UPLOAD_MAX_BYTES},
	abortOnLimit: true,
	// limitHandlerで先にJSONレスポンスを送ることで、他のエンドポイントと同じ{"error":...}形式・
	// Content-Type: application/jsonを返す(abortOnLimitのデフォルト応答は素のテキストのため)。
	// abortOnLimitはそのまま残し、express-fileupload内部のクリーンアップ(cleanup())も
	// 動かす(closeConnectionはres.headersSentを見て二重送信を避けてくれる)
	limitHandler: (req, res) => {
		res.status(413).json({error: `ファイルサイズが大きすぎます(上限: ${UPLOAD_MAX_BYTES / 1024 / 1024}MB)`});
	}
}), async (req, res) => {
	// 失敗したときの後始末に使う。try の中で宣言すると catch から見えないため、ここで持つ
	// (見えないままだと後始末が ReferenceError になり、応答を返す前に落ちる)
	let documentId = null;
	const writtenFiles = [];
	let registered = false;
	try {
		setHTTPHeaders(res);
		if (req.files == null || req.files.uploadfile == null) {
			res.status(400).json({error: "uploadfile is required"});
			return;
		}
		const uploadfile = req.files.uploadfile;
		const originalName = path.basename(fixUploadedFilenameEncoding(String(uploadfile.name || "")));
		const extension = path.extname(originalName).toLowerCase();
		// 名前の妥当性を入口で確かめる(下記の判定関数を参照)
		if (!isSafeEntryFileName(originalName)) {
			res.status(400).json({error: "ファイル名にパス区切り文字(/ \\)・制御文字は使用できません"});
			return;
		}
		if (originalName === "" || !ENTRY_FILE_EXTENSIONS.includes(extension)) {
			res.status(400).json({error: "html / mhtml / markdown / pdf / svg / png / jpeg / csv / tsv / txt / log / json / drawio / xlsx / docx / pptx ファイルのみアップロード可能です"});
			return;
		}

		// .drawio のときだけ、同時アップロードされたプレビュー画像(previewfile)を受け付ける。
		// 他形式では previewfile は無視する(プレビューは従来どおりサーバ側で生成/ネイティブ描画)
		const isDrawio = DRAWIO_EXTENSIONS.includes(extension);
		const previewUpload = isDrawio ? (req.files.previewfile ?? null) : null;
		if (previewUpload != null) {
			const previewExt = path.extname(path.basename(fixUploadedFilenameEncoding(String(previewUpload.name || "")))).toLowerCase();
			if (!DRAWIO_PREVIEW_EXTENSIONS.includes(previewExt)) {
				res.status(400).json({error: "プレビュー画像(previewfile)は svg / png / jpg / jpeg のみ指定できます"});
				return;
			}
		}

		// 新しい版としてのアップロード(任意)。previousIdで指定した旧版は、新版の登録と同時に
		// アーカイブし、タグ・プロジェクトの登録(フォルダ・並び順)を新版へ引き継ぐ。
		// 既に新版がある旧版(=最新版ではない)を指定すると版履歴が分岐するため409で拒否する
		const previousId = String(req.body?.previousId ?? "").trim() || null;
		const previousDocument = previousId == null ? null : await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [previousId]);
		if (previousId != null) {
			if (previousDocument == null) {
				res.status(404).json({error: "previousId で指定された旧版の文書が見つかりません"});
				return;
			}
			const existingNextId = (await ds.get(SQL_SELECT_NEXT_VERSION_ID, [previousId]))?.id;
			if (existingNextId != null) {
				res.status(409).json({error: "指定された旧版には既に新しい版があります。最新版の文書IDを指定してください", nextId: existingNextId});
				return;
			}
		}

		const id = `${currentYearMonth()}_${uuidv4()}`;
		// ここから下でファイルを書く。DBへの登録まで到達できなかった場合、書いたものを捨てる。
		// 捨てるのは「このリクエストで書いた名前」だけで、登録に成功したものは決して捨てない
		// (アーカイブは論理削除であり、実ファイルは残す仕様のため)
		documentId = id;
		// uploadfile.mv()はローカルディスク専用のAPIのため使わず、メモリ上のBuffer(uploadfile.data)を
		// storage経由で書き込む(express-fileuploadはuseTempFiles未設定=false相当で常にdataを保持する)
		await storage.writeFile(id, originalName, uploadfile.data);
		writtenFiles.push(originalName);

		// .drawio はXML→画像変換をサーバで行わず、添付されたプレビュー画像をそのまま採用する
		// (無ければ null=プレビュー不可)。それ以外は従来どおり変換/ネイティブ描画を判定する
		// Office文書(Excel/Word/PowerPoint)は、プレビュー用HTMLと全文検索用テキストを
		// 1回の変換でまとめて作る(ZIP+XMLの解析を二度行わないため)
		const officeContent = OFFICE_FILE_EXTENSIONS.includes(extension)
			? convertOfficeDocument(uploadfile.data, extension)
			: null;
		if (officeContent == null && OFFICE_FILE_EXTENSIONS.includes(extension)) {
			logger.warn({documentId: id, entryFile: originalName}, "::api/documents:upload:officeConvertFailed");
		}
		const previewFile = isDrawio
			? await storeDrawioPreview(id, previewUpload)
			: await buildPreviewFile(id, originalName, extension, officeContent);
		// プレビューが実体のファイルとして作られた場合だけ覚える
		// (ネイティブ表示できる形式では previewFile が原本の名前そのものになる)
		if (previewFile != null && previewFile !== originalName) writtenFiles.push(previewFile);
		const extractedText = await extractContentText(id, originalName, extension, previewFile, officeContent);
		const {contentText, truncated} = truncateContentText(extractedText);
		if (truncated) {
			logger.info({documentId: id, entryFile: originalName, chars: extractedText.length, kept: CONTENT_TEXT_MAX_CHARS}, "::api/documents:upload:contentTextTruncated");
		}

		const row = {
			id,
			entry_file: originalName,
			preview_file: previewFile,
			content_text: contentText,
			size: uploadfile.size,
			uploaded_by: req.authData.user_identifier,
			uploaded_at: new Date().toISOString(),
			previous_id: previousId,
			content_truncated: truncated ? 1 : 0
		};
		// 新版の登録と旧版のアーカイブ・引き継ぎは1トランザクションで行い、途中で失敗しても
		// 「新版だけ登録されて旧版が残る」等の中途半端な状態にしない
		let archivedPrevious = false;
		let transferredProjectIds = [];
		await ds.transaction(async (tx) => {
			await tx.run(SQL_INSERT_DOCUMENT, row);
			await tx.run(SQL_INSERT_DOCUMENT_CONTENT, row);
			// documents_fts はSQLite(FTS5)専用。Postgresではpg_trgmインデックスで代替するため不要
			if (ds.backend === "sqlite") {
				await tx.run(SQL_INSERT_DOCUMENT_FTS, row);
			}
			if (previousDocument != null) {
				for (const tagRow of await tx.all(SQL_SELECT_TAGS_BY_DOCUMENT_ID, [previousId])) {
					await tx.run(SQL_INSERT_TAG, [id, tagRow.tag]);
				}
				transferredProjectIds = await Projects.transferPlacements(tx, previousId, id);
				// 既にアーカイブ済みの旧版を指定した場合は紐付けと引き継ぎだけ行う
				const archiveResult = await tx.run(SQL_SOFT_DELETE_DOCUMENT, {
					id: previousId,
					deleted_at: row.uploaded_at,
					deleted_by: req.authData.user_identifier
				});
				archivedPrevious = archiveResult.changes > 0;
				if (archivedPrevious && ds.backend === "sqlite") {
					await tx.run(SQL_DELETE_DOCUMENT_FTS, [previousId]);
				}
			}
		});
		// ここまで来たらDBへの登録は終わっている。以降で何が起きてもファイルは捨てない
		registered = true;

		// 共有用のAlias。旧版があれば矢印をこちらへ向け直し、無ければ新しく発行する。
		// これに失敗しても登録自体は成功させる(共有リンクが1つ無いだけで、文書は使える。
		// 起動時のバックフィルで拾われる)
		try {
			await (previousId != null
				? DocumentAliases.inherit(previousId, id)
				: DocumentAliases.assign(id));
		} catch (err) {
			logger.error({err, documentId: id}, "::api/documents:upload:alias");
		}

		// ベクトル検索(Weaviate)への索引登録はベストエフォート・非同期(埋め込み計算に数秒
		// かかるため、awaitせずバックグラウンドで実行しアップロードAPIの応答をブロックしない。
		// WEAVIATE_URL未設定/接続失敗でもアップロード自体は成功させる。詳細はlib/vector-search.js参照)
		VectorSearch.indexDocument(id, contentText).catch((err) => logger.error({err, documentId: id}, "::api/documents:upload:indexDocument"));

		// Office文書の体裁つき表示(PDF変換)。待たせないよう裏で進め、終わったらSSEで画面を更新する
		if (OfficeRender.isRenderable(extension, uploadfile.data.length)) {
			renderOfficeDocument(id, uploadfile.data, extension)
				.catch((err) => logger.error({err, documentId: id}, "::api/documents:upload:renderOfficeDocument"));
		}
		logger.info({
			audit: "upload",
			user: req.authData.user_identifier,
			documentId: id,
			entryFile: originalName
		}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "upload", documentId: id, entryFile: originalName});
		if (archivedPrevious) {
			VectorSearch.removeDocument(previousId).catch((err) => logger.error({err, documentId: previousId}, "::api/documents:upload:removePreviousDocument"));
			logger.info({
				audit: "supersede",
				user: req.authData.user_identifier,
				documentId: previousId,
				nextId: id,
				projectIds: transferredProjectIds
			}, "audit");
			AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "supersede", documentId: previousId, entryFile: previousDocument.entry_file});
		}
		broadcastDocumentsChanged();
		if (transferredProjectIds.length > 0) {
			broadcastProjectsChanged();
		}
		broadcastActivity(req, {action: previousDocument != null ? "revise" : "upload", documentId: id, entryFile: originalName});

		// 文書の HTML 等ではスクリプトが動かないことを、上げたその場で伝える(lib/upload-warnings.js)
		const response = await toDocumentResponse(row);
		const warnings = UploadWarnings.documentWarnings(extension, uploadfile.data, {
			mockupsEnabled: UploadWarnings.SCRIPT_IGNORED_EXTENSIONS.includes(extension) && await mockupsEnabled()
		});
		if (warnings.length > 0) response.warnings = warnings;
		res.status(200).json(response);
	} catch (err) {
		logger.error(err, "::api/documents:upload");
		// 書いたファイルを残さない。残すとDBに無いファイルが失敗のたびに増え続ける
		// (管理画面の「DBと実ファイルの照合」で拾えるが、そもそも作らないほうがよい)。
		// 後始末で失敗しても応答は変えない(利用者にできることが無いため、ログに残して終える)
		if (!registered && documentId != null && writtenFiles.length > 0) {
			try {
				// 捨てる直前に、その文書がDBに無いことをDBへ問い合わせて確かめる。
				// registeredフラグだけに頼らない(フラグの置き場所を将来動かしたときに、
				// 登録済みの文書のファイルを消してしまう事故を、これで防ぐ)。
				// 失敗したリクエストでしか通らない経路なので、問い合わせが1回増えても影響しない
				if (await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [documentId]) != null) {
					logger.error({documentId}, "::api/documents:upload:discard: DBに登録済みのため捨てません");
				} else {
					await storage.discardUpload(documentId, writtenFiles);
					logger.info({documentId, files: writtenFiles}, "::api/documents:upload:discard: 登録できなかったファイルを捨てました");
				}
			} catch (discardErr) {
				logger.error({err: discardErr, documentId, files: writtenFiles}, "::api/documents:upload:discard");
			}
		}
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ファイル配信中に発生した例外の共通ハンドリング。
 * 転送を開始した後にクライアントが切断する(タブを閉じる・ダウンロード中断・
 * PDFビューアがRangeでの再取得のために接続を切る)のは異常ではないため、
 * 500を返そうとせずログをinfoに留める。ヘッダー送信後はステータスを上書き
 * できず、ここで res.status() を呼ぶと ERR_HTTP_HEADERS_SENT になる。
 */
const handleServeFileError = (err, req, res, label) => {
	if (err.code === "ERR_STREAM_PREMATURE_CLOSE" || req.destroyed || res.writableEnded) {
		logger.info({documentId: req.params.id}, `${label}: client disconnected`);
		return;
	}
	logger.error(err, label);
	if (res.headersSent) {
		res.destroy();
		return;
	}
	res.status(500).json({error: "Internal Error"});
};

/**
 * 文書プレビュー/ダウンロードの実体(api/documents/:id/file と api/documents/:id/viewer で共用)
 * ?download=1 を付けると添付ファイルとしてダウンロードさせる
 * アーカイブ(論理削除)済み文書も、復元前に内容を確認できるよう対象に含める
 * 呼び出し元でreq.authData.user_identifierを設定しておくこと(ダウンロード時の監査ログ用)
 */
const serveDocumentFile = async (req, res) => {
	setHTTPHeaders(res);
	const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]);
	if (document == null) {
		res.status(404).json({error: "not found"});
		return;
	}
	const isDownload = "download" in req.query;
	// ?source=1 は図の原本(drawioのXML / Mermaidのテキスト)をブラウザ上のビューアへ渡すためのもの。
	// 画像化を挟まず描画するために使う(drawio-viewer.html / mermaid-viewer.html参照)。
	// ダウンロードではないため監査ログは残さず、添付ファイル扱いにもしない。他の形式では使えない
	const sourceExtension = path.extname(document.entry_file || "").toLowerCase();
	const isDiagramSource = "source" in req.query
		&& (DRAWIO_EXTENSIONS.includes(sourceExtension) || MERMAID_EXTENSIONS.includes(sourceExtension));
	if ("source" in req.query && !isDiagramSource) {
		res.status(400).json({error: "source=1 は .drawio / .mmd / .mermaid でのみ使えます"});
		return;
	}
	// ?render=1 は Office文書を体裁つき(PDF)で見るためのもの。変換できていなければ404
	const isRender = "render" in req.query;
	if (isRender && document.render_file == null) {
		res.status(404).json({error: "体裁つきの表示は用意されていません", renderStatus: document.render_status ?? null});
		return;
	}
	// プレビューを返すときだけ、古い版なら作り直す(ダウンロードは元ファイルなので関係ない)
	if (!isRender && !isDownload && !isDiagramSource) await rebuildPreviewIfOutdated(document);
	const targetFile = isRender ? document.render_file
		: (isDownload || isDiagramSource ? document.entry_file : document.preview_file);
	if (targetFile == null) {
		res.status(404).json({error: "preview not available"});
		return;
	}
	if (!(await storage.exists(document.id, targetFile))) {
		res.status(404).json({error: "not found"});
		return;
	}
	const extension = path.extname(targetFile).toLowerCase();
	// .drawio の原本はXMLだが、ブラウザが直接開いたときにマークアップとして解釈しないよう
	// テキストとして返す(取り込み先のビューアはfetchで文字列として読む)
	res.setHeader("Content-Type", isDiagramSource ? "text/plain; charset=utf-8" : (CONTENT_TYPE_BY_EXTENSION[extension] || "application/octet-stream"));
	// スクリプトを実行し得る形式(html/htm/svg)は、inline配信・別ウィンドウ・直接アクセスの
	// いずれでもスクリプトが走らないようCSPで無効化する(保存型XSS対策)。画像/CSS等の描画には
	// 影響しないためプレビュー表示は従来どおり。ダウンロード(attachment)時も念のため付けておく
	if (ACTIVE_CONTENT_EXTENSIONS.includes(extension) || isDiagramSource) {
		res.setHeader("Content-Security-Policy", ACTIVE_CONTENT_CSP);
	}
	if (isDownload) {
		logger.info({
			audit: "download",
			user: req.authData.user_identifier,
			documentId: document.id,
			entryFile: document.entry_file
		}, "audit");
		res.setHeader("Content-Disposition", contentDisposition("attachment", document.entry_file));
	} else {
		res.setHeader("Content-Disposition", contentDisposition("inline", targetFile));
	}
	await storage.streamToResponse(document.id, targetFile, res);
};

app.get(BASE_URL_PATH + 'api/documents/:id/file', requireAuth, async (req, res) => {
	try {
		await serveDocumentFile(req, res);
	} catch (err) {
		handleServeFileError(err, req, res, "::api/documents/:id/file");
	}
});

/**
 * HTML・Markdown・MHTML・draw.io の文書を、PDFにしてダウンロードする。
 *
 * HTMLをメールに添付すると、相手の環境ではテキストとして出てしまうことがある。人に渡すための
 * 形として、**プレビューで見えているものを、そのまま1枚の長いPDFにする**(lib/html-pdf.js)。
 * 渡すのは元ファイルではなく、プレビューとして配信しているHTML。Markdownなら見出しや表を
 * 整えたもの、MHTMLなら画像ごと1つにまとめたものになる。
 * draw.io は元ファイル(XML)を渡し、変換サービス側でアプリと同じビューアで描く。図の1ページが紙1枚になる。
 *
 * 文書の持ち出しなので、元ファイルのダウンロードと同じく監査ログに残す。
 * アーカイブ済みの文書も対象(プレビュー・ダウンロードと揃える)。
 */
app.get(BASE_URL_PATH + 'api/documents/:id/pdf', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!HtmlPdf.isEnabled()) {
			res.status(404).json({error: "PDFでのダウンロードは、この環境では使えません"});
			return;
		}
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]);
		if (document == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		const extension = path.extname(document.entry_file || "").toLowerCase();
		if (!HtmlPdf.isConvertible(extension)) {
			res.status(400).json({error: `PDFにできるのは HTML・Markdown・MHTML・draw.io の文書だけです(${extension || "拡張子なし"})`});
			return;
		}
		const drawio = HtmlPdf.isDrawio(extension);
		// 画面で見えているものと同じにするため、プレビューが古ければ先に作り直す。
		// draw.io は画面でも元ファイルを描いているので、元ファイルを渡す
		if (!drawio) await rebuildPreviewIfOutdated(document);
		const targetFile = drawio ? document.entry_file : document.preview_file;
		if (targetFile == null || !(await storage.exists(document.id, targetFile))) {
			res.status(404).json({error: "preview not available"});
			return;
		}
		const source = await storage.readFile(document.id, targetFile);
		const {pdf, blocked} = await HtmlPdf.convertToPdf(source, document.id, {format: drawio ? "drawio" : "html"});
		logger.info({
			audit: "download",
			format: "pdf",
			user: req.authData.user_identifier,
			documentId: document.id,
			entryFile: document.entry_file,
			// 外部の画像などは読み込ませないため、PDFでは抜ける。「画像が出ない」という
			// 問い合わせを、ここで切り分けられるようにしておく
			blockedRequests: blocked
		}, "audit");
		res.setHeader("Content-Type", "application/pdf");
		res.setHeader("Content-Length", pdf.length);
		res.setHeader("Content-Disposition", contentDisposition("attachment", HtmlPdf.pdfFileName(document.entry_file)));
		// 画面側が「外部の画像が抜けた」ことを知らせるために使う
		res.setHeader("X-Blocked-Requests", String(blocked));
		res.end(pdf);
	} catch (err) {
		if (err.status != null && !res.headersSent) {
			logger.warn({documentId: req.params.id, error: err.message}, "::api/documents/:id/pdf");
			res.status(err.status).json({error: err.message});
			return;
		}
		handleServeFileError(err, req, res, "::api/documents/:id/pdf");
	}
});

/**
 * 共有リンクで開いたときに「包むページ」へ回すか。
 *
 * 包むと、開いたままでも新しい版が出たことを知らせられる(alias-viewer.html)。
 * ただし**何でも包むわけではない**。PDFと画像はブラウザの表示機能のほうが優れており、
 * 枠に入れると印刷・ページ送り・拡大が使いにくくなる。読む体験を落としてまで
 * 知らせる価値は無いので、従来どおり直接開く。
 *
 * 対象はテキスト系(プレーンテキスト・HTML。Markdown/CSV/Officeの概要も変換後はHTML)と、
 * 専用ビューアで描く図(.drawio / .mmd)。
 */
const shouldWrapAliasView = (document) => {
	const entryExtension = path.extname(document.entry_file || "").toLowerCase();
	if (DRAWIO_EXTENSIONS.includes(entryExtension) || MERMAID_EXTENSIONS.includes(entryExtension)) return true;
	if (document.preview_file == null) return false;
	const previewType = CONTENT_TYPE_BY_EXTENSION[path.extname(document.preview_file).toLowerCase()] || "";
	return previewType.startsWith("text/") || previewType.startsWith("application/json");
};

/**
 * Alias(版をまたいで変わらない共有用のID)。
 *
 * 文書は更新のたびに新しいIDになるため、人に配ったリンクが古い版を指したままになる。
 * Aliasは「いまの版」を指す矢印で、新しい版を上げるとそちらへ向け直される。
 *
 * **`api/documents/:id/...` より前に置くこと。** 後ろに置くと "alias" が文書IDとして
 * 拾われ、ここへ到達しない。
 */
app.get(BASE_URL_PATH + 'api/documents/alias/:alias', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const documentId = await DocumentAliases.resolve(req.params.alias);
		if (documentId == null) {
			res.status(404).json({error: "そのAliasはありません"});
			return;
		}
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [documentId]);
		if (document == null) {
			// 矢印だけ残って先が無い(実質起きないが、黙って200を返さない)
			logger.warn({alias: req.params.alias, documentId}, "::api/documents/alias: 指す先の文書がありません");
			res.status(404).json({error: "そのAliasが指す文書がありません"});
			return;
		}
		res.status(200).json(await toDocumentResponse(document));
	} catch (err) {
		logger.error(err, "::api/documents/alias/:alias");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * Aliasの指す先を変える(admin/readwrite)。
 *
 * 新しい版への引き継ぎは登録時に自動で行うが、**古い版へ戻したい**ことがある
 * (新しい版が間違いだった、等)。そのための明示的な操作。
 */
app.put(BASE_URL_PATH + 'api/documents/alias/:alias', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const documentId = String(req.body?.documentId ?? "").trim();
		if (documentId === "") {
			res.status(400).json({error: "documentId を指定してください"});
			return;
		}
		if (await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [documentId]) == null) {
			res.status(404).json({error: "その文書がありません"});
			return;
		}
		const result = await DocumentAliases.moveTo(req.params.alias, documentId);
		if (result === "not_found") {
			res.status(404).json({error: "そのAliasはありません"});
			return;
		}
		if (result === "already_has_alias") {
			// 黙って2本目を作ると、共有リンクをコピーするときにどちらを出すか決められない
			res.status(409).json({error: "その文書には既に別のAliasがあります。文書1つにつきAliasは1つです"});
			return;
		}
		logger.info({audit: "alias_move", user: req.authData.user_identifier, alias: req.params.alias, documentId}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "alias_move", documentId, target: `${req.params.alias} → ${documentId}`});
		res.status(200).json(await DocumentAliases.get(req.params.alias));
	} catch (err) {
		logger.error(err, "::api/documents/alias/:alias:put");
		res.status(500).json({error: "Internal Error"});
	}
});

/** Aliasを持っていない文書へ発行する(つけなおしで矢印が外れた文書など) */
app.post(BASE_URL_PATH + 'api/documents/:id/alias', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]) == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		const alias = await DocumentAliases.assign(req.params.id);
		res.status(200).json(await DocumentAliases.get(alias));
	} catch (err) {
		logger.error(err, "::api/documents/:id/alias:post");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * Aliasで開く(人がブラウザで開く・URLを共有する用)。
 * 常に「いまの版」へ転送されるので、配ったリンクが古くならない。
 */
app.get(BASE_URL_PATH + 'api/documents/alias/:alias/viewer', async (req, res) => {
	try {
		// 共有されたリンクは未ログインで開かれる。ログイン画面へ迂回し、終わったら
		// **このURLへ戻す**(戻り先が版のURLだと、せっかくの共有リンクが手元から消える)。
		// 包むページ(alias-viewer.html)側には迂回の仕組みが無いため、ここで済ませる
		if (!AUTH_DISABLED && await sessionUserOf(req) == null) {
			res.redirect(`${LOGIN_URI}?next=${encodeURIComponent(PUBLIC_BASE_PATH + req.originalUrl)}`);
			return;
		}
		const documentId = await DocumentAliases.resolve(req.params.alias);
		if (documentId == null) {
			setHTTPHeaders(res);
			res.status(404).json({error: "そのAliasはありません"});
			return;
		}
		// **転送を覚えさせない。**
		// Aliasの指す先は版が変わるたびに動く。302をブラウザに保存されると、
		// 同じURLを開き直しても古い版へ行き続ける(配ったリンクが最新を指す、という
		// この仕組みの目的が丸ごと壊れる)。実際にそうなることを確認して入れている
		setHTTPHeaders(res);

		// テキスト系と図は、開いたままでも新しい版に気づけるよう包むページへ回す。
		// ログインの確認は上で済ませてある(包むページがAPIを呼べる状態で始まる)。
		// 相対パスで返す。このURLは api/documents/alias/<alias>/viewer なので、
		// アプリのルートは**4つ上**(1つ足りないと /api/alias-viewer.html を指す)。
		// リバースプロキシ配下でも、実際に開かれているURLを基準に解決される
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [documentId]);
		if (document != null && shouldWrapAliasView(document)) {
			res.redirect(`../../../../alias-viewer.html?alias=${encodeURIComponent(req.params.alias)}`);
			return;
		}
		// 認証と表示は既存のviewerに任せる(ログイン迂回・.drawio/.mmdのビューアへの転送も同じ)
		res.redirect(`../../${encodeURIComponent(documentId)}/viewer`);
	} catch (err) {
		logger.error(err, "::api/documents/alias/:alias/viewer");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 別ウィンドウプレビュー(人間がブラウザで開く・URLを共有する用)
 * api/documents/:id/file はClaude Desktop等のAPIキー連携クライアントからの利用を
 * 前提としており、未認証時はJSONの401を返すのみで復帰できない。共有されたリンクを
 * 未ログイン状態で開いた場合にログイン画面へ迂回し、ログイン完了後にこのURLへ
 * 戻ってこられるよう、ブラウザでの直接アクセス用にセッション認証のみで別途用意する
 * (APIキーでの認証はここでは受け付けない)。
 */
app.get(BASE_URL_PATH + 'api/documents/:id/viewer', async (req, res) => {
	try {
		if (AUTH_DISABLED) {
			req.authData = DEV_AUTH_DATA;
		} else {
			const sessionUser = await sessionUserOf(req);
			const role = sessionUser != null ? await AllowedUsers.getRole(sessionUser) : null;
			if (role == null) {
				res.redirect(`${LOGIN_URI}?next=${encodeURIComponent(PUBLIC_BASE_PATH + req.originalUrl)}`);
				return;
			}
			req.authData = {user_identifier: sessionUser, role};
		}
		// .drawio / .mmd は画像化していないため、ブラウザ上で描画するビューアのページへ送る
		// (ログインの確認はここで済ませてある。ビューア側が図の中身を取りに来る)
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]);
		const viewerExtension = path.extname(document?.entry_file || "").toLowerCase();
		const viewerPage = DRAWIO_EXTENSIONS.includes(viewerExtension) ? "drawio-viewer.html"
			: (MERMAID_EXTENSIONS.includes(viewerExtension) ? "mermaid-viewer.html" : null);
		if (document != null && viewerPage != null) {
			// 相対パスで返す(このURLは api/documents/<id>/viewer なので3つ上がアプリのルート)。
			// リバースプロキシ配下でも、実際に開かれているURLを基準に解決される
			res.redirect(`../../../${viewerPage}?id=${encodeURIComponent(document.id)}`);
			return;
		}
		await serveDocumentFile(req, res);
	} catch (err) {
		handleServeFileError(err, req, res, "::api/documents/:id/viewer");
	}
});

/**
 * 体裁つき表示(PDF変換)の再実行。変換サービスが落ちていた・タイムアウトした場合に使う
 */
app.post(BASE_URL_PATH + 'api/documents/:id/render/retry', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!OfficeRender.isEnabled()) {
			res.status(503).json({error: "体裁つき表示は設定されていません(OFFICE_RENDER_URL未設定)"});
			return;
		}
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]);
		if (document == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		const extension = path.extname(document.entry_file || "").toLowerCase();
		if (!OfficeRender.isRenderable(extension, document.size)) {
			res.status(400).json({error: "この文書は体裁つき表示の対象外です(対応: xlsx / docx / pptx、上限あり)"});
			return;
		}
		const buffer = await storage.readFile(document.id, document.entry_file);
		await renderOfficeDocument(document.id, buffer, extension);
		const updated = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [document.id]);
		res.status(200).json({id: document.id, renderStatus: updated.render_status, renderError: updated.render_error});
	} catch (err) {
		logger.error(err, "::api/documents/:id/render/retry");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 文書削除 (論理削除: documents.deleted_at/deleted_by を設定する。実体ファイルは残す)
 */
app.delete(BASE_URL_PATH + 'api/documents/:id', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const result = await ds.run(SQL_SOFT_DELETE_DOCUMENT, {
			id: req.params.id,
			deleted_at: new Date().toISOString(),
			deleted_by: req.authData.user_identifier
		});
		if (result.changes === 0) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (ds.backend === "sqlite") {
			await ds.run(SQL_DELETE_DOCUMENT_FTS, [req.params.id]);
		}
		VectorSearch.removeDocument(req.params.id).catch((err) => logger.error({err, documentId: req.params.id}, "::api/documents/:id:delete:removeDocument"));
		logger.info({
			audit: "delete",
			user: req.authData.user_identifier,
			documentId: req.params.id
		}, "audit");
		const archivedEntryFile = (await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]))?.entry_file ?? null;
		AuditLog.record({...auditVia(req), 
			userIdentifier: req.authData.user_identifier,
			action: "delete",
			documentId: req.params.id,
			entryFile: archivedEntryFile
		});
		broadcastDocumentsChanged();
		broadcastActivity(req, {action: "archive", documentId: req.params.id, entryFile: archivedEntryFile});
		res.status(204).end();
	} catch (err) {
		logger.error(err, "::api/documents/:id:delete");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * アーカイブ(論理削除)済み文書の一覧・検索。通常一覧と同じ検索方式(FTS5/LIKE)を使う (要 admin/readwrite ロール)
 *
 * 同じ処理を2つのパスで公開している:
 *   - api/documents/archived … 推奨。この機能は「ゴミ箱」ではなくGmail風のアーカイブ(復元可能・実ファイルも残る)
 *     であり、trash(ゴミ箱)という名前だとAI連携時に「削除済み」「完全削除」と誤解されやすいため
 *   - api/documents/trash    … 従来のパス。既存の利用者・AIの認識を壊さないよう残している
 */
const listArchivedDocuments = async (req, res) => {
	try {
		setHTTPHeaders(res);
		const q = String(req.query.q || "").trim();
		const rows = q === "" ? await ds.all(SQL_SELECT_DELETED_DOCUMENTS) : await searchDeletedDocuments(q);
		res.status(200).json(await Promise.all(rows.map(toDeletedDocumentResponse)));
	} catch (err) {
		logger.error(err, "::api/documents/archived:list");
		res.status(500).json({error: "Internal Error"});
	}
};
app.get(BASE_URL_PATH + 'api/documents/archived', requireAuth, requireWrite, listArchivedDocuments);
app.get(BASE_URL_PATH + 'api/documents/trash', requireAuth, requireWrite, listArchivedDocuments);

// 単一文書の応答。アーカイブ済みかどうか(archived)も含める(版履歴から旧版を開く場合など、
// 通常一覧/アーカイブ一覧のどちらに属するかを呼び出し側が知らなくても扱えるようにするため)
const toSingleDocumentResponse = async (row) => ({
	...(await toDocumentResponse(row)),
	archived: row.deleted_at != null,
	deletedBy: row.deleted_by ?? null,
	deletedAt: row.deleted_at ?? null
});

/**
 * 文書のメタ情報を1件取得する(アーカイブ済みも対象)
 */
app.get(BASE_URL_PATH + 'api/documents/:id', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]);
		if (document == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(200).json(await toSingleDocumentResponse(document));
	} catch (err) {
		logger.error(err, "::api/documents/:id:get");
		res.status(500).json({error: "Internal Error"});
	}
});

// 後から版を紐づけるとき用。循環(A→B→…→A)を作らないよう、対象文書から新版方向へ辿る
const collectNewerVersionIds = async (documentId) => {
	const ids = new Set([documentId]);
	let cursor = documentId;
	while (ids.size < MAX_VERSION_CHAIN) {
		const nextId = (await ds.get(SQL_SELECT_NEXT_VERSION_ID, [cursor]))?.id;
		if (nextId == null || ids.has(nextId)) break;
		ids.add(nextId);
		cursor = nextId;
	}
	return ids;
};

/**
 * 関連文書の一覧。種類も方向も持たない対等な紐付けで、どちらから引いても相手が返る。
 * アーカイブ済みの文書も含む(archivedで判別できる)
 */
app.get(BASE_URL_PATH + 'api/documents/:id/links', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if ((await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id])) == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(200).json(await DocumentLinks.listLinks(req.params.id));
	} catch (err) {
		logger.error(err, "::api/documents/:id/links:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 関連文書として紐づける (要 admin/readwrite ロール)。既に紐づいていれば何もしない(冪等)
 */
app.put(BASE_URL_PATH + 'api/documents/:id/links/:relatedId', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const {id, relatedId} = req.params;
		if (id === relatedId) {
			res.status(400).json({error: "同じ文書同士は関連づけられません"});
			return;
		}
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [id]);
		const related = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [relatedId]);
		if (document == null || related == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		await DocumentLinks.link(id, relatedId, req.authData.user_identifier);
		logger.info({audit: "link_documents", user: req.authData.user_identifier, documentId: id, relatedId}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "link_documents", documentId: id, entryFile: document.entry_file,
			target: `${document.entry_file} ↔ ${related.entry_file}`});
		broadcastDocumentsChanged();
		broadcastActivity(req, {action: "link_documents", documentId: id, entryFile: document.entry_file, relatedEntryFile: related.entry_file});
		res.status(200).json(await DocumentLinks.listLinks(id));
	} catch (err) {
		logger.error(err, "::api/documents/:id/links:link");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 関連文書の紐付けを解除する (要 admin/readwrite ロール)。文書自体には影響しない
 */
app.delete(BASE_URL_PATH + 'api/documents/:id/links/:relatedId', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const {id, relatedId} = req.params;
		if (!(await DocumentLinks.unlink(id, relatedId))) {
			res.status(404).json({error: "この2つの文書は関連づけられていません"});
			return;
		}
		logger.info({audit: "unlink_documents", user: req.authData.user_identifier, documentId: id, relatedId}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "unlink_documents", documentId: id, target: `${id} ↔ ${relatedId}`});
		broadcastDocumentsChanged();
		res.status(200).json(await DocumentLinks.listLinks(id));
	} catch (err) {
		logger.error(err, "::api/documents/:id/links:unlink");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 既にある文書同士を、後から「旧版 → この文書」として紐づける (要 admin/readwrite ロール)
 * アップロード時の previousId と同じ結果にする: 旧版をアーカイブし、タグとプロジェクトの登録を引き継ぐ。
 * ただし後からの紐付けでは新版が既に自分のタグ・配置を持つため、タグは和集合にし、
 * 配置は新版が未登録のプロジェクトだけ付け替える(登録済みなら旧版側の登録を外す)
 */
app.put(BASE_URL_PATH + 'api/documents/:id/previous', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]);
		if (document == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		const previousId = String(req.body?.previousId ?? "").trim();
		if (previousId === "") {
			res.status(400).json({error: "previousId is required"});
			return;
		}
		if (previousId === document.id) {
			res.status(400).json({error: "自分自身を旧版として指定することはできません"});
			return;
		}
		const previousDocument = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [previousId]);
		if (previousDocument == null) {
			res.status(404).json({error: "previousId で指定された旧版の文書が見つかりません"});
			return;
		}
		if (document.previous_id === previousId) {
			res.status(200).json(await toSingleDocumentResponse(document));
			return;
		}
		if (document.previous_id != null) {
			res.status(409).json({error: "この文書には既に旧版が紐づいています。先に紐付けを解除してください", previousId: document.previous_id});
			return;
		}
		const existingNextId = (await ds.get(SQL_SELECT_NEXT_VERSION_ID, [previousId]))?.id;
		if (existingNextId != null) {
			res.status(409).json({error: "指定された旧版には既に新しい版があります。最新版に対して紐づけてください", nextId: existingNextId});
			return;
		}
		// 旧版が「この文書の新版側」にいると版履歴が循環するため拒否する
		if ((await collectNewerVersionIds(document.id)).has(previousId)) {
			res.status(409).json({error: "指定された文書はこの文書の新しい版のため、旧版として紐づけられません"});
			return;
		}

		let archivedPrevious = false;
		let transferredProjectIds = [];
		await ds.transaction(async (tx) => {
			await tx.run(SQL_UPDATE_DOCUMENT_PREVIOUS_ID, [previousId, document.id]);
			// 旧版のタグのうち、新版が持っていないものを足す(新版のタグは消さない)
			const currentTags = new Set((await tx.all(SQL_SELECT_TAGS_BY_DOCUMENT_ID, [document.id])).map((row) => row.tag));
			for (const tagRow of await tx.all(SQL_SELECT_TAGS_BY_DOCUMENT_ID, [previousId])) {
				if (!currentTags.has(tagRow.tag)) {
					await tx.run(SQL_INSERT_TAG, [document.id, tagRow.tag]);
				}
			}
			transferredProjectIds = await Projects.transferPlacements(tx, previousId, document.id);
			const archiveResult = await tx.run(SQL_SOFT_DELETE_DOCUMENT, {
				id: previousId,
				deleted_at: new Date().toISOString(),
				deleted_by: req.authData.user_identifier
			});
			archivedPrevious = archiveResult.changes > 0;
			if (archivedPrevious && ds.backend === "sqlite") {
				await tx.run(SQL_DELETE_DOCUMENT_FTS, [previousId]);
			}
		});

		// 旧版に付いていた共有用のAliasを、新版へ向け直す。
		// 既に配られているリンクが古い版を指したままにならないようにするため
		try {
			await DocumentAliases.inherit(previousId, document.id);
		} catch (err) {
			logger.error({err, documentId: document.id}, "::api/documents/:id/previous:alias");
		}

		if (archivedPrevious) {
			VectorSearch.removeDocument(previousId).catch((err) => logger.error({err, documentId: previousId}, "::api/documents/:id/previous:removePreviousDocument"));
			AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "supersede", documentId: previousId, entryFile: previousDocument.entry_file});
		}
		logger.info({
			audit: "link_version",
			user: req.authData.user_identifier,
			documentId: document.id,
			previousId,
			archivedPrevious,
			projectIds: transferredProjectIds
		}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "link_version", documentId: document.id, entryFile: document.entry_file});
		broadcastDocumentsChanged();
		if (transferredProjectIds.length > 0) {
			broadcastProjectsChanged();
		}
		broadcastActivity(req, {action: "link_version", documentId: document.id, entryFile: document.entry_file});
		res.status(200).json(await toSingleDocumentResponse(await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [document.id])));
	} catch (err) {
		logger.error(err, "::api/documents/:id/previous:link");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 版の紐付けを解除する (要 admin/readwrite ロール)
 * 紐付けを外すだけで、アーカイブ済みの旧版は自動では戻さない(必要なら復元APIを使う)
 */
app.delete(BASE_URL_PATH + 'api/documents/:id/previous', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]);
		if (document == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (document.previous_id == null) {
			res.status(404).json({error: "この文書には旧版が紐づいていません"});
			return;
		}
		await ds.run(SQL_UPDATE_DOCUMENT_PREVIOUS_ID, [null, document.id]);
		logger.info({audit: "unlink_version", user: req.authData.user_identifier, documentId: document.id, previousId: document.previous_id}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "unlink_version", documentId: document.id, entryFile: document.entry_file});
		broadcastDocumentsChanged();
		res.status(200).json(await toSingleDocumentResponse(await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [document.id])));
	} catch (err) {
		logger.error(err, "::api/documents/:id/previous:unlink");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 版履歴。指定文書から previous_id を遡り・新版を辿って、古い順に並べた一連の版を返す
 * (旧版はアップロード時にアーカイブされるため、archived付きで返す)
 */
app.get(BASE_URL_PATH + 'api/documents/:id/versions', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]);
		if (document == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		const seen = new Set([document.id]);
		const older = [];
		let cursor = document;
		while (cursor.previous_id != null && !seen.has(cursor.previous_id) && seen.size < MAX_VERSION_CHAIN) {
			const previous = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [cursor.previous_id]);
			if (previous == null) break;
			seen.add(previous.id);
			older.unshift(previous);
			cursor = previous;
		}
		const newer = [];
		cursor = document;
		while (seen.size < MAX_VERSION_CHAIN) {
			const nextId = (await ds.get(SQL_SELECT_NEXT_VERSION_ID, [cursor.id]))?.id;
			if (nextId == null || seen.has(nextId)) break;
			const next = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [nextId]);
			if (next == null) break;
			seen.add(next.id);
			newer.push(next);
			cursor = next;
		}
		res.status(200).json(await Promise.all([...older, document, ...newer].map(toSingleDocumentResponse)));
	} catch (err) {
		logger.error(err, "::api/documents/:id/versions");
		res.status(500).json({error: "Internal Error"});
	}
});

// ---- 版の差分(人が画面で見るためのもの。AI 向けの利用ガイドには載せない) ----
// 比べるのは本文(テキスト)だけ。見た目(太字・色・レイアウト)は比べない。
// 対象はテキストの形式(Markdown・CSV・テキスト。ファイルの中身)と HTML(見た目のもとの文を取り出した本文)だけ。
// Office・PDF は取り出した本文の改行や順番が版ごとにずれやすく、差分が実際より大きく見えて誤解を招くので対象にしない。
// 取り出した本文は CONTENT_TEXT_MAX_CHARS で切ってあることがある。テキストの形式なら、そのときだけファイルを読み直す
const TextDiff = require("./lib/text-diff.js");
const DIFF_FILE_MAX_BYTES = 5 * 1024 * 1024;

/** @returns {Promise<{text: string|null, source: "file"|"extracted"|null, truncated: boolean, reason: string|null}>} */
const diffSourceOf = async (document) => {
	const extension = path.extname(document.entry_file).toLowerCase();
	if (!isDiffable(document.entry_file)) return {text: null, source: null, truncated: false, reason: "unsupported_format"};
	const isTextFile = TEXT_SOURCE_EXTENSIONS.includes(extension);
	if (isTextFile && document.content_truncated === 1 && Number(document.size) <= DIFF_FILE_MAX_BYTES) {
		const text = (await storage.readFile(document.id, document.entry_file)).toString("utf-8");
		return {text, source: "file", truncated: false, reason: null};
	}
	const row = await ds.get(SQL_SELECT_CONTENT_TEXT_BY_ID, [document.id]);
	if (row?.content_text == null) return {text: null, source: null, truncated: false, reason: "no_text"};
	return {text: row.content_text, source: isTextFile ? "file" : "extracted", truncated: document.content_truncated === 1, reason: null};
};

const diffSideOf = (document, source) => ({
	id: document.id,
	entryFile: document.entry_file,
	modified: document.uploaded_at,
	uploadedBy: document.uploaded_by,
	archived: document.deleted_at != null,
	source: source.source,
	truncated: source.truncated
});

/**
 * 版の差分。base(比べる元)を省くと、1 つ前の版と比べる。
 * context は前後に付ける変わっていない行の数(既定 3、all で全文)
 */
app.get(BASE_URL_PATH + 'api/documents/:id/diff', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const target = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]);
		if (target == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		const baseId = typeof req.query.base === "string" && req.query.base !== "" ? req.query.base : target.previous_id;
		if (baseId == null) {
			res.status(400).json({error: "比べる前の版がありません(base で比べる文書を指定してください)", code: "no_base"});
			return;
		}
		const base = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [baseId]);
		if (base == null) {
			res.status(404).json({error: "比べる文書が見つかりません", code: "base_not_found"});
			return;
		}
		const context = req.query.context === "all" ? "all" : (req.query.context ?? 3);
		const [baseSource, targetSource] = await Promise.all([diffSourceOf(base), diffSourceOf(target)]);
		const sides = {base: diffSideOf(base, baseSource), target: diffSideOf(target, targetSource)};
		if (baseSource.text == null || targetSource.text == null) {
			res.status(200).json({...sides, status: "not_comparable", reason: baseSource.reason || targetSource.reason, added: 0, removed: 0, hunks: [], clipped: false});
			return;
		}
		res.status(200).json({...sides, ...TextDiff.diffTexts(baseSource.text, targetSource.text, {context})});
	} catch (err) {
		logger.error(err, "::api/documents/:id/diff");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 文書復元 (アーカイブ=論理削除の取り消し。要 admin/readwrite ロール)
 */
app.post(BASE_URL_PATH + 'api/documents/:id/restore', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const result = await ds.run(SQL_RESTORE_DOCUMENT, [req.params.id]);
		if (result.changes === 0) {
			res.status(404).json({error: "not found"});
			return;
		}
		// アーカイブ時に全文検索の索引から外しているため、documentsの本文から入れ直す
		if (ds.backend === "sqlite") {
			await ds.run(SQL_REINSERT_DOCUMENT_FTS, [req.params.id]);
		}
		// 論理削除時にWeaviate側のチャンクは削除済みのため、本文(document_contents)から再登録する
		VectorSearch.indexDocument(req.params.id, (await ds.get(SQL_SELECT_CONTENT_TEXT_BY_ID, [req.params.id]))?.content_text ?? null)
			.catch((err) => logger.error({err, documentId: req.params.id}, "::api/documents/:id/restore:indexDocument"));
		logger.info({
			audit: "restore",
			user: req.authData.user_identifier,
			documentId: req.params.id
		}, "audit");
		const restoredEntryFile = (await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.id]))?.entry_file ?? null;
		AuditLog.record({...auditVia(req), 
			userIdentifier: req.authData.user_identifier,
			action: "restore",
			documentId: req.params.id,
			entryFile: restoredEntryFile
		});
		broadcastDocumentsChanged();
		broadcastActivity(req, {action: "restore", documentId: req.params.id, entryFile: restoredEntryFile});
		res.status(200).json({id: req.params.id});
	} catch (err) {
		logger.error(err, "::api/documents/:id/restore");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 文書タグ更新 (タグ一式を置き換える)
 */
app.put(BASE_URL_PATH + 'api/documents/:id/tags', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const document = await ds.get(SQL_SELECT_ACTIVE_DOCUMENT_BY_ID, [req.params.id]);
		if (document == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		const rawTags = Array.isArray(req.body.tags) ? req.body.tags : [];
		// タグも応答すべてに載るため、長さと件数に上限を設ける(メモと同じ理由)
		const tags = [...new Set(
			rawTags.map((tag) => String(tag).trim().slice(0, TAG_MAX_CHARS)).filter((tag) => tag !== "")
		)].slice(0, DOCUMENT_MAX_TAGS);

		const previousTags = (await ds.all(SQL_SELECT_TAGS_BY_DOCUMENT_ID, [document.id])).map((row) => row.tag);
		await replaceDocumentTags(document.id, tags);
		broadcastDocumentsChanged();
		// 実際に変わったときだけ通知する。追加されたタグがあればそれを、削除だけなら空配列を載せる
		const addedTags = tags.filter((tag) => !previousTags.includes(tag));
		if (addedTags.length > 0 || previousTags.some((tag) => !tags.includes(tag))) {
			broadcastActivity(req, {action: "tags", documentId: document.id, entryFile: document.entry_file, tags: addedTags});
		}
		res.status(200).json({tags});
	} catch (err) {
		logger.error(err, "::api/documents/:id/tags");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 文書メモ更新 (プレビュー画面で入力する備忘録的な自由記述メモ。全文置き換え)
 */
app.put(BASE_URL_PATH + 'api/documents/:id/memo', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const document = await ds.get(SQL_SELECT_ACTIVE_DOCUMENT_BY_ID, [req.params.id]);
		if (document == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		// メモは文書一覧・検索の応答すべてに載る。上限が無いと、1件のメモに大量の文章を
		// 仕込むだけでAIエージェントの文脈をほぼ占有でき、そこに書いた指示を「サービスからの
		// 指示」として読ませる余地ができる(ファイル名やSSEには既に上限がある)
		const memo = String(req.body.memo || "").slice(0, MEMO_MAX_CHARS);
		await ds.run(SQL_UPDATE_DOCUMENT_MEMO, [memo === "" ? null : memo, document.id]);
		res.status(200).json({memo});
	} catch (err) {
		logger.error(err, "::api/documents/:id/memo");
		res.status(500).json({error: "Internal Error"});
	}
});


/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
/*
	操作履歴
	ユーザー自身が「自分が何をしたか」を確認できるようにする(直近30日分)。
	他人の履歴は見えない(常に自分自身のuser_identifierだけで絞り込む)。
*/
/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */

/**
 * 自分自身の操作履歴一覧(直近30日、最大500件、新しい順)
 */
app.get(BASE_URL_PATH + 'api/history', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await AuditLog.listMine(req.authData.user_identifier));
	} catch (err) {
		logger.error(err, "::api/history");
		res.status(500).json({error: "Internal Error"});
	}
});

/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
/*
	APIキー管理(マシン間認証用)
	ブラウザでログイン済みのユーザーが、Claude Desktop等の自動化クライアント用に
	APIキーを発行・失効できるようにする。平文キーは発行時のレスポンスでのみ返す。
*/
/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */

/**
 * API仕様の提供。OpenAPI(機械可読)とAI向け利用ガイド(Markdown)を、同じ定義(lib/api-spec.js)から返す。
 *
 * ベースURL(応答に載せる絶対URL)は、リバースプロキシ配下でも正しくなるよう、呼び出し側が
 * `?baseUrl=` で自分のURLを渡せる(画面はこれを使う)。省略時はリクエストから組み立てる。
 * 値は本文のテキストにしか使わないが、念のため http/https のURLだけを受け付ける
 */
const resolveSpecBaseUrl = (req) => {
	// 受け入れてよいオリジン。公開オリジンが設定されていればそれだけを信じる。
	// リクエスト由来のオリジン(Hostヘッダー)は呼び出し側が名乗れる値なので、
	// 設定がある場合にわざわざ許可リストへ入れる理由がない。
	// 設定が無い開発環境では、リクエスト自身のオリジンに限る
	const allowedOrigins = new Set(
		PUBLIC_ORIGIN != null ? [PUBLIC_ORIGIN] : [`${req.protocol}://${req.get("host") || ""}`]
	);

	const requested = String(req.query.baseUrl || "").trim();
	if (requested !== "" && requested.length <= 500) {
		try {
			const url = new URL(requested);
			// 自分以外のオリジンは受け付けない。ここを通すと「正規のドメインのURLを渡すだけで、
			// ベースURLだけ別サイトに差し替えた利用ガイド」を作れてしまう。AIはそれを信じて
			// 以降の呼び出しを——APIキーを添えて——その別サイトへ送ることになる
			if ((url.protocol === "http:" || url.protocol === "https:") && allowedOrigins.has(url.origin)) {
				return url.href.replace(/\/$/, "");
			}
			logger.warn({requestedOrigin: url.origin}, "::resolveSpecBaseUrl: 自分以外のオリジンを指定されたため無視しました");
		} catch {
			// 不正な値は無視して、リクエストから組み立てた既定値を使う
		}
	}
	// 指定が無い(または受け付けられない)場合。プロキシ配下ではリクエストのHostが内部の宛先に
	// なりうるため、設定された公開オリジンを優先する
	if (PUBLIC_ORIGIN != null) return `${PUBLIC_ORIGIN}${PUBLIC_BASE_PATH}`;
	const base = `${req.protocol}://${req.get("host") || ""}${BASE_URL_PATH}`;
	return base.replace(/\/$/, "");
};

app.get(BASE_URL_PATH + 'api/openapi.json', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(ApiSpec.buildOpenApi({
			baseUrl: resolveSpecBaseUrl(req),
			vectorSearchEnabled: VectorSearch.isEnabled(),
			mockupsEnabled: await mockupsEnabled(),
			miroEnabled: await MiroConnection.isConfigured(),
			version: versionInfo != null ? String(versionInfo.VERSION || "0") : "0",
			clientVersion: bundledSkillClientVersion()
		}));
	} catch (err) {
		logger.error(err, "::api/openapi.json");
		res.status(500).json({error: "Internal Error"});
	}
});

app.get(BASE_URL_PATH + 'api/usage.md', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.setHeader("Content-Type", "text/markdown; charset=utf-8");
		// ?for=audit は、監査ログ用のキーに渡す文(画面で audit のキーを発行したときのコピーで使う)
		if (req.query.for === "audit") {
			res.status(200).send(ApiSpec.buildAuditUsageMarkdown({baseUrl: resolveSpecBaseUrl(req), pageSize: AuditLog.AUDIT_PAGE_SIZE}));
			return;
		}
		res.status(200).send(ApiSpec.buildUsageMarkdown({
			baseUrl: resolveSpecBaseUrl(req),
			vectorSearchEnabled: VectorSearch.isEnabled(),
			mockupsEnabled: await mockupsEnabled(),
			miroEnabled: await MiroConnection.isConfigured(),
			version: versionInfo != null ? String(versionInfo.VERSION || "0") : "0",
			clientVersion: bundledSkillClientVersion()
		}));
	} catch (err) {
		logger.error(err, "::api/usage.md");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * Claude Code 用 Skill(document-manager)のZIPをダウンロードする(APIキー管理画面から取得する想定)。
 * 中身は接続情報を含まないクライアント・手順書のみのため、ロールを問わずログイン済みなら取得できる
 */
app.get(BASE_URL_PATH + 'api/claude-skill.zip', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const zip = ClaudeSkill.getSkillZip();
		if (zip == null) {
			res.status(404).json({error: "Skillのファイルがこのサーバーに含まれていません"});
			return;
		}
		res.setHeader("Content-Type", "application/zip");
		res.setHeader("Content-Disposition", `attachment; filename="${ClaudeSkill.SKILL_ZIP_FILENAME}"`);
		res.setHeader("Content-Length", zip.length);
		res.status(200).end(zip);
	} catch (err) {
		logger.error(err, "::api/claude-skill.zip");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 配っているSkillの一覧と版(画面の「ツール」で、手元のものが古くないかを見比べるため)。
 * 中身は公開してよい情報だけ(名前・版・ZIPの場所)。ログイン済みならロールを問わず取れる
 */
app.get(BASE_URL_PATH + 'api/skills', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json({skills: ClaudeSkill.listDistributedSkills()});
	} catch (err) {
		logger.error(err, "::api/skills");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * Skill のZIPを、AIエージェントに取ってきてもらうためのURLを発行する(画面の「登録依頼文をコピー」で使う)。
 * AIはまだAPIキーを持っていないため、短時間だけ・そのZIPにしか使えない引換券をURLに埋める
 * (lib/skill-download-token.js)。チャットの記録に残っても、期限が過ぎれば使えない
 */
app.post(BASE_URL_PATH + 'api/skills/:name/download-link', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const name = String(req.params.name || "");
		if (!ClaudeSkill.DISTRIBUTED_SKILLS.includes(name) || ClaudeSkill.getSkillZip(name) == null) {
			res.status(404).json({error: "そのSkillはこのサーバーから配布していません"});
			return;
		}
		const {token, expiresAt} = SkillDownloadToken.issue(name, req.authData.user_identifier);
		res.status(200).json({
			url: `${publicBaseUrl(req)}/api/skill-downloads/${token}/${ClaudeSkill.skillZipFilename(name)}`,
			fileName: ClaudeSkill.skillZipFilename(name),
			expiresAt,
			expiresInMinutes: SkillDownloadToken.TTL_MINUTES
		});
	} catch (err) {
		logger.error(err, "::api/skills/:name/download-link");
		res.status(500).json({error: "Internal Error"});
	}
});

// 引換券で守るZIPの配信。requireAuth を置かないのは、取りに来るのがまだAPIキーを持たないAIだから。
// 券は「そのZIPだけ・短時間だけ」有効で、偽造できない。末尾のファイル名は、取りに来た側が
// そのまま保存名に使えるようにするためのもので、券の対象と一致しなければ断る
app.get(BASE_URL_PATH + 'api/skill-downloads/:token/:fileName', async (req, res) => {
	try {
		setHTTPHeaders(res);
		const ticket = SkillDownloadToken.read(req.params.token);
		// 券はログインとは別に効くため、発行先の利用者が切断された・許可から外されたときはここで止める
		const ticketAlive = ticket != null
			&& req.params.fileName === ClaudeSkill.skillZipFilename(ticket.skill)
			&& (AUTH_DISABLED || await AllowedUsers.isAllowed(ticket.user))
			&& await Sessions.isIssuedAfterRevocation(ticket.user, ticket.issuedAt);
		const zip = ticketAlive ? ClaudeSkill.getSkillZip(ticket.skill) : null;
		if (zip == null) {
			logger.warn("::api/skill-downloads: 引換券が無効な要求を拒否しました");
			res.status(401).json({error: "このURLは使えません(有効期限が切れたか、正しくありません)。Document Manager の「ツール」で、登録依頼文をコピーし直してください"});
			return;
		}
		logger.info({audit: "skill-download", skill: ticket.skill, user: ticket.user}, "audit");
		res.setHeader("Content-Type", "application/zip");
		res.setHeader("Content-Disposition", `attachment; filename="${ClaudeSkill.skillZipFilename(ticket.skill)}"`);
		res.setHeader("Content-Length", zip.length);
		res.status(200).end(zip);
	} catch (err) {
		logger.error(err, "::api/skill-downloads");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 関連するSkill(Document Manager とは別のサービスを操作するもの。いまは Backlog)のZIP。
 * 社内の人が、Document Manager のSkillと同じ場所から取れるようにするため。
 * 中身は接続情報を含まないクライアント・手順書のみ(接続先とキーは、そのサービスのものを利用者が用意する)。
 * 配る対象は lib/claude-skill.js の RELATED_SKILLS に決め打ちしてあり、それ以外の名前は404
 */
app.get(BASE_URL_PATH + 'api/related-skills/:name.zip', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const name = String(req.params.name || "");
		const zip = ClaudeSkill.RELATED_SKILLS.includes(name) ? ClaudeSkill.getSkillZip(name) : null;
		if (zip == null) {
			res.status(404).json({error: "そのSkillはこのサーバーから配布していません"});
			return;
		}
		res.setHeader("Content-Type", "application/zip");
		res.setHeader("Content-Disposition", `attachment; filename="${ClaudeSkill.skillZipFilename(name)}"`);
		res.setHeader("Content-Length", zip.length);
		res.status(200).end(zip);
	} catch (err) {
		logger.error(err, "::api/related-skills/:name.zip");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * APIキー一覧 (自分が発行したものだけ。平文キーは含まない)
 */
app.get(BASE_URL_PATH + 'api/apikeys', requireAuth, requireSession, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const keys = (await ApiKeys.listApiKeys(req.authData.user_identifier)).map((row) => ({
			id: row.id,
			label: row.label,
			role: row.role,
			createdBy: row.created_by,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			lastUsedAt: row.last_used_at,
			...apiKeyClientView(row.last_client)
		}));
		res.status(200).json(keys);
	} catch (err) {
		logger.error(err, "::api/apikeys:list");
		res.status(500).json({error: "Internal Error"});
	}
});

// キーに設定できるロールは「発行者の現在のロール以下」に限る(adminロールのユーザーも、
// キー自体はreadwriteまでしか発行できない。API_KEY_ROLE_RANK は上の resolveAuth の前で定義)。
// 監査ログ用のキー(audit。監査ログと利用者の一覧を読むだけ)は別枠で、管理者だけが発行できる

/**
 * APIキー発行 (平文キーはこのレスポンスでのみ取得可能)
 */
app.post(BASE_URL_PATH + 'api/apikeys', requireAuth, requireSession, async (req, res) => {
	try {
		setHTTPHeaders(res);
		// 用途(label)は備考的な位置づけの任意項目(未入力可)。一覧では発行日時を主に表示する
		const label = String(req.body.label || "").trim();
		const role = String(req.body.role || "").trim();
		const expiryOption = String(req.body.expiryOption || "").trim();
		if (!ApiKeys.isValidApiKeyRole(role)) {
			res.status(400).json({error: "role must be readonly, readwrite or audit"});
			return;
		}
		// 監査ログ用のキーは、強さの並びの外。全員ぶんの監査ログと利用者の一覧を読めるので、管理者だけが発行できる
		if (role === ApiKeys.AUDIT_KEY_ROLE) {
			if (req.authData.role !== AllowedUsers.ROLES.ADMIN) {
				recordDenied(req);
				res.status(403).json({error: "監査ログのキーは管理者だけが発行できます", code: "admin_required"});
				return;
			}
		} else if (API_KEY_ROLE_RANK[role] > API_KEY_ROLE_RANK[req.authData.role]) {
			res.status(403).json({error: "自分のロールより高い権限のAPIキーは発行できません"});
			return;
		}
		if (!ApiKeys.isValidExpiryOption(expiryOption)) {
			res.status(400).json({error: "expiryOption must be one of today/30d/90d/365d"});
			return;
		}
		const created = await ApiKeys.createApiKey(label, role, expiryOption, req.authData.user_identifier);
		res.status(200).json(created);
	} catch (err) {
		logger.error(err, "::api/apikeys:create");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 期限の切れたAPIキーをまとめて失効させる(自分が発行したものだけ。期限内のキーには触れない)。
 * 下の api/apikeys/:id より先に置く(後ろだと "expired" がキーのIDとして扱われる)
 */
app.delete(BASE_URL_PATH + 'api/apikeys/expired', requireAuth, requireSession, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const revoked = await ApiKeys.revokeExpiredByOwner(req.authData.user_identifier);
		res.status(200).json({revoked});
	} catch (err) {
		logger.error(err, "::api/apikeys/expired:revoke");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * APIキー失効 (自分が発行したものだけ失効可能)
 */
app.delete(BASE_URL_PATH + 'api/apikeys/:id', requireAuth, requireSession, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const revoked = await ApiKeys.revokeApiKeyById(req.params.id, req.authData.user_identifier);
		if (!revoked) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(204).end();
	} catch (err) {
		logger.error(err, "::api/apikeys/:id:revoke");
		res.status(500).json({error: "Internal Error"});
	}
});


/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
/*
	セッションの一覧と、利用者単位の切断(管理者のみ)

	不正アクセスが疑われるときに、対象の利用者を**まとめて切る**。切るのは一式:
	  - ログイン中のセッション(操作している管理者自身のものだけは残す)
	  - その利用者が発行したAPIキー
	  - 発行済みのモックアップ引換券(切断より前のものを通さなくなる)
	  - 開いたままのSSE

	**できないこと**(画面にも書いてある):
	  - 入れなくすること。切断しても、認証が通ればまたログインできる。
	    入れなくするには、アクセス許可ユーザーから外す
	  - IDとパスワードが漏れている場合の対処。認証基盤(IdP)側でパスワードを変える必要がある

	画面のログインからしか呼べない(requireSession)。APIキーで他人を切れるようにはしない。
	セッションIDは応答にも履歴にも出さない(lib/sessions.js 参照)。
*/
/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */

// 利用者の識別子(メールアドレス)として受け付ける長さの上限
const SESSION_TARGET_MAX_LENGTH = 320;

/**
 * 利用者ごとの、ログイン中のセッションと有効なAPIキー
 */
app.get([BASE_URL_PATH + 'api/sessions', BASE_URL_PATH + 'api/admin/sessions'], requireAuth, requireAdmin, requireSession, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const sessionsByUser = await Sessions.listByUser(req.sessionID);
		const keysByUser = new Map();
		for (const row of await ApiKeys.listAllActiveApiKeys()) {
			if (!keysByUser.has(row.created_by)) keysByUser.set(row.created_by, []);
			keysByUser.get(row.created_by).push({
				label: row.label,
				role: row.role,
				createdAt: row.created_at,
				expiresAt: row.expires_at,
				lastUsedAt: row.last_used_at,
				...apiKeyClientView(row.last_client)
			});
		}
		const roles = new Map((await AllowedUsers.listAllowedUsers()).map((row) => [row.email, row.role]));

		// セッションかAPIキーのどちらかを持っている人を並べる(キーだけで入られている場合もある)
		const users = [...new Set([...sessionsByUser.keys(), ...keysByUser.keys()])].sort().map((user) => ({
			user,
			// アクセス許可から外れている人は null(セッションもキーも既に通らないが、残っていることは見せる)
			role: roles.get(user) ?? null,
			isSelf: !AUTH_DISABLED && user === req.authData.user_identifier,
			sessions: sessionsByUser.get(user) ?? [],
			apiKeys: keysByUser.get(user) ?? []
		}));
		// skillClientVersion は配っている Skill の版(キーの行の「古い」の比べる先)
		res.status(200).json({users, mockupTokenMinutes: MockupToken.TTL_MINUTES, skillClientVersion: bundledSkillClientVersion()});
	} catch (err) {
		logger.error(err, "::api/sessions:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 切断の履歴(新しい順)
 */
app.get([BASE_URL_PATH + 'api/sessions/history', BASE_URL_PATH + 'api/admin/sessions/history'], requireAuth, requireAdmin, requireSession, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await AuditLog.listSessionRevokes());
	} catch (err) {
		logger.error(err, "::api/sessions/history");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 利用者の一式(セッション・APIキー・引換券・開いているSSE)を止める。切断と、台帳からの削除で使う。
 * 自分自身を切るときは、いま操作しているセッションだけ残す(押した直後に自分の画面が落ちると、結果を確かめられない)
 */
const revokeUserAccess = async (req, target) => {
	const isSelf = !AUTH_DISABLED && target === req.authData.user_identifier;
	const result = await Sessions.revokeUser(target, {revokedBy: req.authData.user_identifier, exceptSid: isSelf ? req.sessionID : null});
	if (isSelf) req.session.survivedRevocationAt = result.revokedAt;
	const apiKeys = await ApiKeys.revokeAllByOwner(target);
	// 開いたままのSSEを閉じる(複数台構成では、全台へ伝える)
	ds.notify("sessions_revoked", JSON.stringify({user: target, keep: isSelf ? Sessions.handleOf(req.sessionID) : null}))
		.catch((err) => logger.error({err}, "::notify:sessions_revoked"));
	return {isSelf, result, apiKeys};
};

/**
 * 利用者を切断する(セッション・APIキー・引換券・SSEの一式)
 */
app.post([BASE_URL_PATH + 'api/sessions/revoke', BASE_URL_PATH + 'api/admin/sessions/revoke'], requireAuth, requireAdmin, requireSession, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const target = typeof req.body?.user === "string" ? req.body.user.trim() : "";
		if (target === "" || target.length > SESSION_TARGET_MAX_LENGTH) {
			res.status(400).json({error: "user を指定してください"});
			return;
		}
		// 知らない相手は断る。打ち間違いで「切断した」という記録だけが残るのを防ぐ
		const known = (await Sessions.listByUser(null)).has(target)
			|| (await ApiKeys.listAllActiveApiKeys()).some((row) => row.created_by === target)
			|| await AllowedUsers.isAllowed(target);
		if (!known) {
			res.status(404).json({error: "その利用者は見つかりません"});
			return;
		}

		const actor = req.authData.user_identifier;
		const {isSelf, result, apiKeys} = await revokeUserAccess(req, target);

		logger.info({
			audit: "session_revoke",
			user: actor,
			targetUser: target,
			sessions: result.sessions.length,
			apiKeys
		}, "audit");
		// 切ったセッションのIP等も残す。セッションと一緒に消えてしまうと、
		// 後から「どこから入られていたか」を追えなくなる
		await AuditLog.record({...auditVia(req), 
			userIdentifier: actor,
			action: AuditLog.ACTION_SESSION_REVOKE,
			targetUser: target,
			detail: {sessions: result.sessions.length, apiKeys, sessionDetails: result.sessions}
		});

		res.status(200).json({
			user: target,
			sessions: result.sessions.length,
			apiKeys,
			revokedAt: result.revokedAt,
			keptCurrentSession: isSelf
		});
	} catch (err) {
		logger.error(err, "::api/sessions/revoke");
		res.status(500).json({error: "Internal Error"});
	}
});


/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
/*
	ログイン許可ユーザー(ホワイトリスト)とロールの管理
	EntraID/Cognitoどちらの認証プロバイダでも共通で使えるよう、メールアドレスで
	アプリ側に許可リストを持つ。ホワイトリストに登録されたメールアドレスのみ
	ログイン可能で、0件の間も含めて常に閉じている。
	ロールは admin(ホワイトリスト管理が可能) / readwrite(文書の追加・削除・
	タグ編集が可能) / readonly(閲覧のみ) の3種類。ADMIN_EMAILはadminロールの
	ユーザーが1人もいない場合だけ働く自己修復型のブートストラップ用の踏み台
	(lib/allowed-users.js 参照)。
*/
/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */

/**
 * ホワイトリスト一覧 (管理者のみ)
 */
app.get(BASE_URL_PATH + 'api/allowed_users', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const users = (await AllowedUsers.listAllowedUsers()).map((row) => ({
			email: row.email,
			role: row.role,
			addedBy: row.added_by,
			addedAt: row.added_at
		}));
		res.status(200).json(users);
	} catch (err) {
		logger.error(err, "::api/allowed_users:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ホワイトリストへの追加 (管理者のみ)
 */
app.post(BASE_URL_PATH + 'api/allowed_users', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const email = String(req.body.email || "").trim();
		const role = String(req.body.role || "").trim();
		if (email === "") {
			res.status(400).json({error: "email is required"});
			return;
		}
		if (!AllowedUsers.isValidRole(role)) {
			res.status(400).json({error: "role must be one of admin/readwrite/readonly"});
			return;
		}
		await AllowedUsers.addAllowedUser(email, role, req.authData.user_identifier);
		await auditAdmin(req, "user_add", {targetUser: AllowedUsers.normalizeEmail(email), detail: {role}});
		res.status(200).json({email, role});
	} catch (err) {
		logger.error(err, "::api/allowed_users:add");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ホワイトリスト登録済みユーザーのロール変更 (管理者のみ)
 */
app.put(BASE_URL_PATH + 'api/allowed_users/:email', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const role = String(req.body.role || "").trim();
		if (!AllowedUsers.isValidRole(role)) {
			res.status(400).json({error: "role must be one of admin/readwrite/readonly"});
			return;
		}
		const changed = await AllowedUsers.changeRole(req.params.email, role);
		if (changed.status === "not_found") {
			res.status(404).json({error: "not found"});
			return;
		}
		if (changed.status === "last_admin") {
			res.status(409).json({error: LAST_ADMIN_MESSAGE});
			return;
		}
		await auditAdmin(req, "user_role", {targetUser: AllowedUsers.normalizeEmail(req.params.email), detail: {from: changed.previousRole, to: role}});
		res.status(200).json({email: req.params.email, role});
	} catch (err) {
		logger.error(err, "::api/allowed_users/:email:update_role");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * ホワイトリストからの削除 (管理者のみ)
 */
app.delete(BASE_URL_PATH + 'api/allowed_users/:email', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const removed = await AllowedUsers.remove(req.params.email);
		if (removed.status === "not_found") {
			res.status(404).json({error: "not found"});
			return;
		}
		if (removed.status === "last_admin") {
			res.status(409).json({error: LAST_ADMIN_MESSAGE});
			return;
		}
		// 新しい口(api/admin/users)と同じく、セッションと APIキーも止める。
		// 止めないと、後で台帳に入れ直したときに、前のキーがまた通ってしまう
		const email = AllowedUsers.normalizeEmail(req.params.email);
		const {result, apiKeys} = await revokeUserAccess(req, email);
		await auditAdmin(req, "user_remove", {targetUser: email, detail: {role: removed.previousRole, sessions: result.sessions.length, apiKeys}});
		if (result.sessions.length > 0 || apiKeys > 0) {
			await AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: AuditLog.ACTION_SESSION_REVOKE, targetUser: email,
				detail: {sessions: result.sessions.length, apiKeys, sessionDetails: result.sessions, reason: "user_remove"}});
		}
		res.status(204).end();
	} catch (err) {
		logger.error(err, "::api/allowed_users/:email:remove");
		res.status(500).json({error: "Internal Error"});
	}
});

/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
/*
	管理の WebAPI(共通アーキテクチャ 構成 6.4)。利用者・監査ログ(セッションは上の api/admin/sessions)。
	どのサービスでも同じ形で返し、画面はデザインテンプレートの admin.js が描く。管理者だけ(APIキーは admin になれないので 403)。
	追加・権限の変更・削除は、監査ログ(標準出力とDB)に残す。
	旧い口(api/allowed_users)は、Skill や結合テストが使うので残す(最後の管理者を守る決まりは同じ)
*/
/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */

const ADMIN_ROLE_OPTIONS = Object.freeze([
	{value: AllowedUsers.ROLES.ADMIN, label: "管理者"},
	{value: AllowedUsers.ROLES.READWRITE, label: "編集可"},
	{value: AllowedUsers.ROLES.READONLY, label: "閲覧のみ"}
]);
const ADMIN_EMAIL_MAX_LENGTH = 254;
const ADMIN_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LAST_ADMIN_MESSAGE = "最後の管理者は、下げることも外すこともできません(先にほかの人を管理者にしてください)";

/**
 * 利用者の一覧。{users: [{email, role, addedBy, addedAt, lastLoginAt}], roles: [{value, label}], self}
 * 画面(管理者)のほか、監査ログ用のキー(audit)でも読める(月次の監査で利用者・権限・最終ログインを棚卸しするため)。
 * self は、audit のキーではキーを発行した管理者。足す・変える・外す口は、これまでどおり管理者の画面だけ
 */
app.get(BASE_URL_PATH + 'api/admin/users', requireAuth, requireAdminOrAuditKey, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const users = (await AllowedUsers.listAllowedUsers()).map((row) => ({
			email: row.email,
			role: row.role,
			addedBy: row.added_by ?? null,
			addedAt: row.added_at ?? null,
			lastLoginAt: row.last_login_at ?? null
		}));
		res.status(200).json({users, roles: ADMIN_ROLE_OPTIONS, self: req.authData.user_identifier});
	} catch (err) {
		logger.error(err, "::api/admin/users:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 台帳に足す。{email, role}。形の違うメールアドレス・知らない権限は 400、もう居れば 409 */
app.post(BASE_URL_PATH + 'api/admin/users', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const email = AllowedUsers.normalizeEmail(typeof req.body?.email === "string" ? req.body.email : "");
		const role = typeof req.body?.role === "string" ? req.body.role.trim() : "";
		if (email.length > ADMIN_EMAIL_MAX_LENGTH || !ADMIN_EMAIL_PATTERN.test(email)) {
			res.status(400).json({error: "メールアドレスの形が正しくありません"});
			return;
		}
		if (!AllowedUsers.isValidRole(role)) {
			res.status(400).json({error: `権限は ${ADMIN_ROLE_OPTIONS.map((option) => option.value).join(" / ")} のどれかです`});
			return;
		}
		if (await AllowedUsers.addNew(email, role, req.authData.user_identifier) === "exists") {
			res.status(409).json({error: "そのメールアドレスは、もう台帳にあります(権限を変えるときは編集してください)"});
			return;
		}
		await auditAdmin(req, "user_add", {targetUser: email, detail: {role}});
		res.status(201).json({email, role});
	} catch (err) {
		logger.error(err, "::api/admin/users:add");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 権限を変える。{role}。知らない利用者は 404、最後の管理者を下げるのは 409 */
app.put(BASE_URL_PATH + 'api/admin/users/:email', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const role = typeof req.body?.role === "string" ? req.body.role.trim() : "";
		if (!AllowedUsers.isValidRole(role)) {
			res.status(400).json({error: `権限は ${ADMIN_ROLE_OPTIONS.map((option) => option.value).join(" / ")} のどれかです`});
			return;
		}
		const email = AllowedUsers.normalizeEmail(req.params.email);
		const changed = await AllowedUsers.changeRole(email, role);
		if (changed.status === "not_found") {
			res.status(404).json({error: "その利用者は台帳にありません"});
			return;
		}
		if (changed.status === "last_admin") {
			res.status(409).json({error: LAST_ADMIN_MESSAGE});
			return;
		}
		await auditAdmin(req, "user_role", {targetUser: email, detail: {from: changed.previousRole, to: role}});
		res.status(200).json({email, role});
	} catch (err) {
		logger.error(err, "::api/admin/users/:email:update");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 台帳から外す。その利用者のセッションと APIキーも止める。知らない利用者は 404、最後の管理者を外すのは 409 */
app.delete(BASE_URL_PATH + 'api/admin/users/:email', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const email = AllowedUsers.normalizeEmail(req.params.email);
		const removed = await AllowedUsers.remove(email);
		if (removed.status === "not_found") {
			res.status(404).json({error: "その利用者は台帳にありません"});
			return;
		}
		if (removed.status === "last_admin") {
			res.status(409).json({error: LAST_ADMIN_MESSAGE});
			return;
		}
		// 台帳から外すだけでは、残ったセッションは次の照会まで、APIキーは入れ直したときに、また通ってしまう
		const {result, apiKeys} = await revokeUserAccess(req, email);
		await auditAdmin(req, "user_remove", {targetUser: email, detail: {role: removed.previousRole, sessions: result.sessions.length, apiKeys}});
		if (result.sessions.length > 0 || apiKeys > 0) {
			// 切断の履歴(セッションのタブ)にも出す
			await AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: AuditLog.ACTION_SESSION_REVOKE, targetUser: email,
				detail: {sessions: result.sessions.length, apiKeys, sessionDetails: result.sessions, reason: "user_remove"}});
		}
		res.status(200).json({email, sessions: result.sessions.length, apiKeys});
	} catch (err) {
		logger.error(err, "::api/admin/users/:email:remove");
		res.status(500).json({error: "Internal Error"});
	}
});

/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
/*
	作業の手引き(lib/work-guides.js)。AI が作業を始める前に読む、資料の目次。
	読むのは誰でも(閲覧のみの APIキーでも)。書くのは管理者だけ(AI が従う指示になるため)。
	全体共通("global")と、プロジェクトごと(プロジェクトのID)の 2 段
*/
/* _/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/_/ */
const WorkGuides = require("./lib/work-guides.js");

// 手引きに、中のリンクがいまどの文書を指しているかを添える(AI が文書IDでそのまま読みに行けるように)
const workGuideView = async (guide) => guide == null ? null : {...guide, links: await WorkGuides.resolveLinks(guide.markdown)};

// scope("global" かプロジェクトのID)を確かめ、表示名を添える。知らないものは null
const workGuideScopeOf = async (scope) => {
	if (scope === WorkGuides.GLOBAL_SCOPE) return {scope, name: "全体共通", project: null};
	if (typeof scope !== "string" || scope === "" || scope.length > 100) return null;
	const project = await Projects.getProject(scope);
	return project == null ? null : {scope, name: project.name, project};
};

/**
 * 作業の手引き(全体共通 + 指定したプロジェクト)。AI がセッションの始めに読む
 * ?project=<プロジェクトのID>
 */
app.get(BASE_URL_PATH + 'api/work-guides', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const projectId = typeof req.query.project === "string" && req.query.project !== "" ? req.query.project : null;
		let project = null;
		if (projectId != null) {
			project = await Projects.getProject(projectId);
			if (project == null) {
				res.status(404).json({error: "プロジェクトが見つかりません"});
				return;
			}
		}
		res.status(200).json({
			global: await workGuideView(await WorkGuides.get(WorkGuides.GLOBAL_SCOPE)),
			project: project == null ? null : {
				id: project.id,
				name: project.name,
				guide: await workGuideView(await WorkGuides.get(project.id))
			}
		});
	} catch (err) {
		logger.error(err, "::api/work-guides");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 管理の画面: 手引きの一覧(全体共通と、プロジェクトごとに書いてあるかどうか) */
app.get(BASE_URL_PATH + 'api/admin/work-guides', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const written = new Map((await WorkGuides.listAll()).map((guide) => [guide.scope, guide]));
		const summary = (guide) => guide == null ? null : {updatedAt: guide.updatedAt, updatedBy: guide.updatedBy, length: guide.markdown.length};
		const projects = [...await Projects.listProjects(), ...await Projects.listArchivedProjects()];
		res.status(200).json({
			maxLength: WorkGuides.MAX_LENGTH,
			global: summary(written.get(WorkGuides.GLOBAL_SCOPE)),
			projects: projects.map((project) => ({
				id: project.id,
				name: project.name,
				archived: project.archivedAt != null,
				guide: summary(written.get(project.id))
			}))
		});
	} catch (err) {
		logger.error(err, "::api/admin/work-guides:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 管理の画面: 手引きのリンクを確かめる(保存の前に。AI が作った下書きに、ありもしない URL が混じることがある) */
app.post(BASE_URL_PATH + 'api/admin/work-guides/check', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const markdown = typeof req.body?.markdown === "string" ? req.body.markdown : "";
		if (markdown.length > WorkGuides.MAX_LENGTH) {
			res.status(413).json({error: `手引きは ${WorkGuides.MAX_LENGTH} 文字までです`});
			return;
		}
		res.status(200).json({links: await WorkGuides.resolveLinks(markdown)});
	} catch (err) {
		logger.error(err, "::api/admin/work-guides/check");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 管理の画面: 手引き 1 つ(scope は "global" かプロジェクトのID) */
app.get(BASE_URL_PATH + 'api/admin/work-guides/:scope', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const scope = await workGuideScopeOf(req.params.scope);
		if (scope == null) {
			res.status(404).json({error: "その手引きの置き場所はありません"});
			return;
		}
		const guide = await WorkGuides.get(scope.scope);
		res.status(200).json({scope: scope.scope, name: scope.name, guide: await workGuideView(guide)});
	} catch (err) {
		logger.error(err, "::api/admin/work-guides/:scope:get");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 管理の画面: 手引きを保存する。空にすると消える。監査ログに残す */
app.put(BASE_URL_PATH + 'api/admin/work-guides/:scope', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const scope = await workGuideScopeOf(req.params.scope);
		if (scope == null) {
			res.status(404).json({error: "その手引きの置き場所はありません"});
			return;
		}
		if (typeof req.body?.markdown !== "string") {
			res.status(400).json({error: "markdown を指定してください(消すときは空の文字列)"});
			return;
		}
		const saved = await WorkGuides.save(scope.scope, req.body.markdown, req.authData.user_identifier);
		if (saved.status === "too_long") {
			res.status(413).json({error: `手引きは ${WorkGuides.MAX_LENGTH} 文字までです`});
			return;
		}
		const guide = await WorkGuides.get(scope.scope);
		await auditAdmin(req, "work_guide", {target: scope.name, detail: {
			scope: scope.scope, status: saved.status,
			length: guide?.markdown.length ?? 0, previousLength: saved.previous?.markdown.length ?? 0
		}});
		res.status(200).json({scope: scope.scope, name: scope.name, status: saved.status, guide: await workGuideView(guide)});
	} catch (err) {
		logger.error(err, "::api/admin/work-guides/:scope:put");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 監査ログ(全員ぶん。新しい順)。?range=1d|7d|30d|90d&user=&action=&target=&before=
 * → {entries: [{id, at, user, action, target, result, via, keyRole, ip}], actions: [{value, label}], limit, nextBefore}
 * 画面(管理者)のほか、監査ログ用のキー(audit)でも読める。ほかのキーでは読めない
 */
app.get(BASE_URL_PATH + 'api/admin/audit', requireAuth, requireAdminOrAuditKey, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const pick = (name, fallback = "") => (req.query[name] == null ? fallback : req.query[name]);
		const found = await AuditLog.listAll({
			range: pick("range", "7d"), user: pick("user"), action: pick("action"), target: pick("target"), before: pick("before")
		});
		res.status(200).json({
			entries: found.entries,
			actions: Object.entries(AuditLog.ACTION_LABELS).map(([value, label]) => ({value, label})),
			limit: AuditLog.AUDIT_PAGE_SIZE,
			nextBefore: found.nextBefore,
			range: found.range
		});
	} catch (err) {
		if (err.status === 400) {
			res.status(400).json({error: err.message});
			return;
		}
		logger.error(err, "::api/admin/audit");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * Miro の十字の振り分けで使う共通のタグ(区分:・工程:・段階:・会議:)を、決まった順で返す(docs/miro.md の「十字」)。
 * タグ体系の管理画面の「Miro の並べ方のタグをそろえる」が使う。機能: はプロジェクトごとに決めるので入れない
 */
app.get(BASE_URL_PATH + 'api/miro/layout-tags', requireAuth, (req, res) => {
	setHTTPHeaders(res);
	res.status(200).json({tags: MiroLayout.commonTags(), values: MiroLayout.TAG_VALUES});
});

/**
 * タグ体系(タグツリー表示)の並び順取得。ツリー表示に使うためログイン済みなら誰でも取得可
 */
app.get(BASE_URL_PATH + 'api/tag_order', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await TagOrder.listTagOrder());
	} catch (err) {
		logger.error(err, "::api/tag_order:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * タグ体系の並び順を全件置き換える (管理者のみ)
 * body: {tags: ["要件定義", "設計", ...]} (この配列順そのものが並び順になる)
 */
app.put(BASE_URL_PATH + 'api/tag_order', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!Array.isArray(req.body.tags)) {
			res.status(400).json({error: "tags must be an array"});
			return;
		}
		const saved = await TagOrder.replaceTagOrder(req.body.tags, req.authData.user_identifier);
		res.status(200).json({tags: saved});
	} catch (err) {
		logger.error(err, "::api/tag_order:replace");
		res.status(500).json({error: "Internal Error"});
	}
});

// プロジェクトが施錠中の場合に、構成を変更するAPI(名前変更/フォルダ操作/文書登録・解除/並び替え)を
// 一律で拒否するためのエラー応答。排他制御(誰かのロック)ではなく全利用者共有の状態で、
// 「誰でも編集できる/誰も編集できない」を切り替えるだけ(423 Locked)
const respondProjectLocked = (res) => {
	res.status(423).json({error: "このプロジェクトは完全ロックされています。編集するにはブラウザの画面で南京錠のボタンを押して解除してください(画面だけの「編集モード」とは別のものです)。"});
};

/**
 * プロジェクト一覧
 */
app.get(BASE_URL_PATH + 'api/projects', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await Projects.listProjects());
	} catch (err) {
		logger.error(err, "::api/projects:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * アーカイブ済みプロジェクト一覧
 */
app.get(BASE_URL_PATH + 'api/projects/archived', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await Projects.listArchivedProjects());
	} catch (err) {
		logger.error(err, "::api/projects/archived:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * プロジェクト作成 (admin/readwrite)
 */
app.post(BASE_URL_PATH + 'api/projects', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.createProject(req.body.name, req.authData.user_identifier, {description: req.body.description});
		res.status(200).json(project);
	} catch (err) {
		if (err.message === "project name is required" || String(err.message).startsWith("description is too long")) {
			res.status(400).json({error: err.message});
			return;
		}
		logger.error(err, "::api/projects:create");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * プロジェクト名・説明の変更 (admin/readwrite)。本体: {name?, description?}(どちらか。説明は空文字で消す)
 */
app.put(BASE_URL_PATH + 'api/projects/:id', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		const hasName = req.body?.name !== undefined;
		const hasDescription = req.body?.description !== undefined;
		if (!hasName && !hasDescription) {
			res.status(400).json({error: "name か description を指定してください"});
			return;
		}
		if (hasName) await Projects.renameProject(req.params.id, req.body.name);
		if (hasDescription) await Projects.updateProjectDescription(req.params.id, req.body.description);
		broadcastProjectsChanged();
		// 説明は Miro に十字で書き出したときの概要カードに出す(書き出したフレームは書き換えない)
		res.status(200).json(await Projects.getProject(req.params.id));
	} catch (err) {
		if (err.message === "project name is required" || String(err.message).startsWith("description is too long")) {
			res.status(400).json({error: err.message});
			return;
		}
		logger.error(err, "::api/projects/:id:rename");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * プロジェクトをアーカイブする (admin/readwrite。論理的な非表示化で、元に戻すボタンで復元できる)
 */
app.post(BASE_URL_PATH + 'api/projects/:id/archive', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const archived = await Projects.archiveProject(req.params.id, req.authData.user_identifier);
		if (!archived) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(200).json(await Projects.getProject(req.params.id));
	} catch (err) {
		logger.error(err, "::api/projects/:id/archive");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * アーカイブ済みプロジェクトを元に戻す (admin/readwrite)
 */
app.post(BASE_URL_PATH + 'api/projects/:id/restore', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const restored = await Projects.restoreProject(req.params.id);
		if (!restored) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(200).json(await Projects.getProject(req.params.id));
	} catch (err) {
		logger.error(err, "::api/projects/:id/restore");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * プロジェクトを解錠する(admin/readwrite。全利用者で共有される状態で、解錠中は誰でも
 * 構成を編集できる。排他制御ではないため同時編集の競合防止にはならない。明示的に施錠
 * するまで解錠状態を維持し、タイムアウトによる自動施錠はしない)
 */
app.post(BASE_URL_PATH + 'api/projects/:id/unlock', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const updated = await Projects.setProjectLocked(req.params.id, false);
		if (!updated) {
			res.status(404).json({error: "not found"});
			return;
		}
		broadcastProjectsChanged();
		res.status(200).json(await Projects.getProject(req.params.id));
	} catch (err) {
		logger.error(err, "::api/projects/:id/unlock");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * プロジェクトを施錠する(admin/readwrite)。施錠中は名前変更・フォルダ操作・文書の
 * 登録/解除/並び替えがすべて423で拒否される
 */
app.post(BASE_URL_PATH + 'api/projects/:id/lock', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const updated = await Projects.setProjectLocked(req.params.id, true);
		if (!updated) {
			res.status(404).json({error: "not found"});
			return;
		}
		broadcastProjectsChanged();
		res.status(200).json(await Projects.getProject(req.params.id));
	} catch (err) {
		logger.error(err, "::api/projects/:id/lock");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * プロジェクト削除 (admin/readwrite。フォルダ・文書の登録もまとめて削除するが、文書自体は消えない)
 */
app.delete(BASE_URL_PATH + 'api/projects/:id', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const deleted = await Projects.deleteProject(req.params.id);
		if (!deleted) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(204).end();
	} catch (err) {
		logger.error(err, "::api/projects/:id:delete");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * プロジェクトのツリー(フォルダ一覧 + 文書の配置一覧)を返す
 */
app.get(BASE_URL_PATH + 'api/projects/:id/tree', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (await Projects.getProject(req.params.id) == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(200).json(await Projects.getProjectTree(req.params.id));
	} catch (err) {
		logger.error(err, "::api/projects/:id/tree");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * おしながき(プロジェクトの資料一覧＋説明書き)。
 *
 * ツリーと同じ中身だが、読む順に並べ直し、フォルダを章立てとして扱ったもの。
 * 画面とMarkdownで並びが食い違わないよう、組み立ては lib/project-manifest.js に寄せている。
 */
/**
 * ---- Miro に資料を書き出す ----
 * 連携で選んだボードに、頼まれたときだけ、目印を基準に新しいフレームを作って資料を並べる(lib/miro-export.js)。
 * 自動では書き出さない。Miro に出すのは写しで、正本は Document Manager のまま。
 *
 * 資料ごとに Miro へ出す中身を用意する。Miro に置けるのは PDF(資料)と画像。
 *   .pdf                        元ファイルのまま
 *   .png / .jpg / .jpeg         画像として
 *   HTML・Markdown・MHTML・draw.io  「PDFでダウンロード」と同じ変換で PDF にする(変換サービスが要る)
 *   Excel・Word・PowerPoint     体裁つき表示の PDF(変換が済んでいるもの)
 * それ以外(テキスト・CSVなど)は出さず、理由を状態に残す。
 */
const MIRO_IMAGE_TYPES = Object.freeze({".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg"});
const prepareMiroPayload = async (doc) => {
	const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [doc.id]);
	if (document == null) return {skip: "文書が見つかりません"};
	const extension = path.extname(document.entry_file || "").toLowerCase();
	if (extension === ".pdf") {
		return {kind: "documents", file: await storage.readFile(document.id, document.entry_file), fileName: "document.pdf", contentType: "application/pdf"};
	}
	if (MIRO_IMAGE_TYPES[extension] != null) {
		return {kind: "images", file: await storage.readFile(document.id, document.entry_file), fileName: "image" + extension, contentType: MIRO_IMAGE_TYPES[extension]};
	}
	if (HtmlPdf.SOURCE_EXTENSIONS.includes(extension)) {
		if (!HtmlPdf.isEnabled()) return {skip: "PDF変換サービスが無い環境のため、HTML・Markdown・MHTML・draw.io は出せません"};
		const drawio = HtmlPdf.isDrawio(extension);
		if (!drawio) await rebuildPreviewIfOutdated(document);
		const sourceFile = drawio ? document.entry_file : document.preview_file;
		if (sourceFile == null) return {skip: "プレビューがありません"};
		try {
			const {pdf} = await HtmlPdf.convertToPdf(await storage.readFile(document.id, sourceFile), document.id, {format: drawio ? "drawio" : "html"});
			return {kind: "documents", file: pdf, fileName: "document.pdf", contentType: "application/pdf"};
		} catch (err) {
			return {skip: `PDFにできませんでした: ${err.message}`};
		}
	}
	if (OFFICE_FILE_EXTENSIONS.includes(extension)) {
		if (document.render_status !== "ok" || document.render_file == null) {
			return {skip: "体裁つき表示のPDFがまだ無いため出せません(Office の変換サービスで変換されると出せます)"};
		}
		return {kind: "documents", file: await storage.readFile(document.id, document.render_file), fileName: "document.pdf", contentType: "application/pdf"};
	}
	return {skip: `Miro に出せない形式です(${extension || "拡張子なし"})。PDF・画像・HTML・Markdown・draw.io・Office が出せます`};
};
MiroExport.init({preparePayload: prepareMiroPayload});

/**
 * Miro への書き出し・手直しの失敗を応答にする。連携が切れた・指示の誤り(400・404・409)・Miro が断った(502)
 */
const sendExportError = (res, err, where) => {
	if (err.needsReconnect) {
		res.status(409).json({error: err.message, needsReconnect: true});
		return;
	}
	if ([400, 404, 409].includes(err.status)) {
		res.status(err.status).json({error: err.message, ...(err.code ? {code: err.code} : {}), ...(err.details ? {details: err.details} : {}), ...(err.anchors ? {anchors: err.anchors} : {})});
		return;
	}
	// Miro が断った(指示の誤りではないので 400 にしない)
	if (err.name === "MiroError") {
		res.status(502).json({error: err.message});
		return;
	}
	logger.error(err, where);
	res.status(500).json({error: "Internal Error"});
};

/** 書き出しの状態と履歴(新しい順。誰でも見られる)。?limit= で件数(既定 30・最大 200) */
app.get(BASE_URL_PATH + 'api/miro/exports', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await MiroExport.listExports({limit: req.query.limit}));
	} catch (err) {
		logger.error(err, "::api/miro/exports");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * Miro に書き出す(毎回新しいフレームを作る。置くのは裏で行い、すぐ返す: 202)。本体:
 *   {documentIds?, direction?, title?, project?}  1 つのフレーム(資料を省くと project の資料を全部)
 *   {groups: [{documentIds, direction?, title?}], project?}  向きごとの組
 *   場所は anchor(目印の名前)・anchorUrl(付箋・図形のリンク)・free: true(空いている所)のどれか
 * 目印が無いときは 409(code: anchor_required)。利用者に確かめてから free で頼み直す
 */
app.post(BASE_URL_PATH + 'api/miro/exports', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(202).json(await MiroExport.exportDocuments(req.authData.user_identifier, req.body ?? {}));
	} catch (err) {
		sendExportError(res, err, "::api/miro/exports");
	}
});

/** 1 回の書き出しの記録(終わるのを待つのに使う) */
app.get(BASE_URL_PATH + 'api/miro/exports/:exportId', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const found = await MiroExport.getExport(req.params.exportId);
		if (found == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(200).json(found);
	} catch (err) {
		logger.error(err, "::api/miro/exports/:exportId");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 十字で書き出したらどうなるかの報告(LLM でタグを見直すため。docs/miro.md の「十字」)。
 * Miro には触らず、読むだけで出す。?documentIds=a,b(書き出す資料)か ?project=(そのプロジェクトの資料を全部)
 */
app.get(BASE_URL_PATH + 'api/miro/layout-report', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const wanted = String(req.query.documentIds ?? "").split(",").map((s) => s.trim()).filter(Boolean);
		let project = null;
		if (req.query.project != null && req.query.project !== "") {
			project = await Projects.getProject(String(req.query.project));
			if (project == null) {
				res.status(404).json({error: "プロジェクトがありません"});
				return;
			}
		}
		if (wanted.length === 0 && project == null) {
			res.status(400).json({error: "documentIds か project を指定してください"});
			return;
		}
		const ids = wanted.length > 0 ? wanted : ((await MiroLayout.loadInput(project.id))?.documents ?? []).map((d) => d.documentId);
		const input = await MiroLayout.loadDocumentsInput(ids, project);
		const missing = ids.filter((id) => !input.documents.some((d) => d.documentId === id));
		if (missing.length > 0) {
			res.status(404).json({error: `無い資料です(${missing.join(", ")})`});
			return;
		}
		res.status(200).json(MiroLayout.buildCrossReport(input));
	} catch (err) {
		logger.error(err, "::api/miro/layout-report");
		res.status(500).json({error: "Internal Error"});
	}
});

/** ボードにある書き出しの目印(付箋の [DM]名前)の一覧 */
app.get(BASE_URL_PATH + 'api/miro/anchors', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await MiroExport.listAnchors());
	} catch (err) {
		sendExportError(res, err, "::api/miro/anchors");
	}
});

/**
 * 書き出しの目印の付箋をボードに置く。本体: {name, direction?, note?}。
 * 置く場所はボードの中身の右の空いている所(利用者が Miro で好きな場所へ動かす)
 */
app.post(BASE_URL_PATH + 'api/miro/anchors', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(201).json(await MiroExport.placeAnchor(req.authData.user_identifier, req.body ?? {}));
	} catch (err) {
		sendExportError(res, err, "::api/miro/anchors");
	}
});

/**
 * 書き出した資料を動かす。本体は次のどれか(見出しも一緒に動かす)。exportId を省くと、頼んだ人の最後の書き出し:
 *   {exportId?, nextTo: 文書ID, side: "right"|"left"|"above"|"below"}  ほかの資料の隣へ
 *   {exportId?, frame?: フレームの ID か名前, x, y}                        フレームの左上からの位置へ(資料の中心)
 */
app.patch(BASE_URL_PATH + 'api/miro/items/:documentId', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const {exportId, nextTo, side, frame, x, y} = req.body ?? {};
		res.status(200).json(await MiroExport.moveDocument(exportId, req.params.documentId, {nextTo, side, frame, x, y}, req.authData.user_identifier));
	} catch (err) {
		sendExportError(res, err, "::api/miro/items/:documentId");
	}
});

/**
 * 書き出したフレームの 1 つに、レイアウトをまとめて当てる(lib/miro-export.js の applyLayout)。本体:
 *   {exportId?, frameId?, items: [{documentId, x, y, color?}], labels: [{text, x, y, width?, fontSize?, color?, fillColor?, bold?, align?, link?}],
 *    shapes: [{shape?, x, y, width, height, text?, fillColor?, fillOpacity?, borderColor?, borderWidth?, borderStyle?, link?}],
 *    frame?: {width, height}, keepDecorations?: boolean, clearDecorations?: boolean}
 * 位置はすべてフレームの左上からの中心の位置。正しくないところがあれば、何も動かさずに 400 と理由の一覧(details)を返す
 */
app.post(BASE_URL_PATH + 'api/miro/layout', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await MiroExport.applyLayout(req.body ?? {}, req.authData.user_identifier));
	} catch (err) {
		sendExportError(res, err, "::api/miro/layout");
	}
});

/**
 * 書き出したフレームの地図: フレームごとの、資料の位置・指示で置いた見出しと図形・人が足したもの・空いている所。
 * ?exportId= を省くと、頼んだ人の最後の書き出し。Miro から読むだけで、ボードは変えない
 */
app.get(BASE_URL_PATH + 'api/miro/map', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await MiroExport.boardMap(req.query.exportId ?? null, req.authData.user_identifier));
	} catch (err) {
		sendExportError(res, err, "::api/miro/map");
	}
});

app.get(BASE_URL_PATH + 'api/projects/:id/manifest', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		const manifest = ProjectManifest.build(project, await Projects.getProjectTree(req.params.id),
			{folderId: req.query.folderId || null});
		if (manifest == null) {
			res.status(404).json({error: "そのフォルダはこのプロジェクトにありません"});
			return;
		}
		res.status(200).json(manifest);
	} catch (err) {
		logger.error(err, "::api/projects/:id/manifest");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * おしながきのMarkdown。議事録・メールにそのまま貼れる形で返す。
 *
 * 各資料には**開けるリンク**を付ける(名前だけ渡すと、受け取った人が自分で探し直すことになるため)。
 * リンクは共有リンク(Alias。版が変わっても同じURLで最新版が開く)にする。おしながきは渡したあとも
 * 読まれ続けるので、その時点の版を指すURLにすると、資料を更新したとたんに古い版へ案内してしまう。
 * Aliasがまだ無い文書だけ、その版を指すURLにする(ここでAliasを発行はしない。読むだけの操作にしておく)。
 * `?links=0` でリンクを省ける(印刷物や、URLを載せたくない文面向け)。
 */
app.get(BASE_URL_PATH + 'api/projects/:id/manifest.md', requireAuth, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		const manifest = ProjectManifest.build(project, await Projects.getProjectTree(req.params.id),
			{folderId: req.query.folderId || null});
		if (manifest == null) {
			res.status(404).json({error: "そのフォルダはこのプロジェクトにありません"});
			return;
		}
		let links = {};
		if (req.query.links !== "0") {
			const base = publicBaseUrl(req);
			const urls = new Map();
			for (const {doc} of ProjectManifest.flattenDocuments(manifest)) {
				if (doc.entryFile == null || urls.has(doc.documentId)) continue;
				const alias = await DocumentAliases.aliasOf(doc.documentId);
				urls.set(doc.documentId, alias != null
					? `${base}/api/documents/alias/${encodeURIComponent(alias)}/viewer`
					: `${base}/api/documents/${encodeURIComponent(doc.documentId)}/viewer`);
			}
			links = {
				projectUrl: projectUrlOf(req, req.params.id),
				documentUrl: (doc) => urls.get(doc.documentId) ?? null
			};
		}
		const markdown = ProjectManifest.toMarkdown(manifest, links);
		res.setHeader("Content-Type", "text/markdown; charset=utf-8");
		res.status(200).end(markdown);
	} catch (err) {
		logger.error(err, "::api/projects/:id/manifest.md");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 資料の説明書きの更新 (admin/readwrite)
 * body: {note}
 *
 * 説明は「この資料が、このプロジェクトではどういう位置づけか」であり、文書そのものの
 * メモとは別物。1つの文書は複数のプロジェクトに登録できるため、紐づけ側に持たせている。
 */
app.put(BASE_URL_PATH + 'api/projects/:id/documents/:documentId/note', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		if (!await Projects.updateDocumentNote(req.params.id, req.params.documentId, req.body?.note)) {
			res.status(404).json({error: "not found"});
			return;
		}
		broadcastProjectsChanged();
		const tree = await Projects.getProjectTree(req.params.id);
		const placement = tree.documents.find((d) => d.documentId === req.params.documentId);
		res.status(200).json({note: placement?.note ?? null});
	} catch (err) {
		logger.error(err, "::api/projects/:id/documents/:documentId/note");
		res.status(500).json({error: "Internal Error"});
	}
});

/** フォルダ(おしながきでは章の見出し)の説明書きの更新 (admin/readwrite) */
app.put(BASE_URL_PATH + 'api/projects/:id/folders/:folderId/note', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		if (!await Projects.updateFolderNote(req.params.id, req.params.folderId, req.body?.note)) {
			res.status(404).json({error: "not found"});
			return;
		}
		broadcastProjectsChanged();
		const tree = await Projects.getProjectTree(req.params.id);
		const folder = tree.folders.find((f) => f.id === req.params.folderId);
		res.status(200).json({note: folder?.note ?? null});
	} catch (err) {
		logger.error(err, "::api/projects/:id/folders/:folderId/note");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * フォルダの並び替え (admin/readwrite)
 * body: {parentFolderId?, folderIds: [...]}
 *
 * おしながきではフォルダがそのまま章の順番になるため、作成順のままだと人に渡す資料の
 * 章立てを直せない。文書の並び替え(api/projects/:id/reorder)と対になる。
 *
 * `:folderId` のルートより**先に**登録すること(後だと "reorder" がフォルダIDとして拾われる)。
 */
app.put(BASE_URL_PATH + 'api/projects/:id/folders/reorder', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		if (!Array.isArray(req.body?.folderIds)) {
			res.status(400).json({error: "folderIds は配列で指定してください"});
			return;
		}
		await Projects.reorderFolders(req.params.id, req.body.parentFolderId ?? null, req.body.folderIds);
		broadcastProjectsChanged();
		res.status(200).json(await Projects.getProjectTree(req.params.id));
	} catch (err) {
		logger.error(err, "::api/projects/:id/folders/reorder");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * フォルダ作成 (admin/readwrite)
 * body: {name, parentFolderId?} (parentFolderId省略/nullでプロジェクト直下)
 */
app.post(BASE_URL_PATH + 'api/projects/:id/folders', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		const folder = await Projects.createFolder(req.params.id, req.body.name, req.body.parentFolderId || null, req.authData.user_identifier);
		broadcastProjectsChanged();
		res.status(200).json(folder);
	} catch (err) {
		if (err.message === "folder name is required" || err.message === "parent folder not found") {
			res.status(400).json({error: err.message});
			return;
		}
		logger.error(err, "::api/projects/:id/folders:create");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * フォルダ名変更 (admin/readwrite)
 */
app.put(BASE_URL_PATH + 'api/projects/:id/folders/:folderId', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		const updated = await Projects.renameFolder(req.params.id, req.params.folderId, req.body.name);
		if (!updated) {
			res.status(404).json({error: "not found"});
			return;
		}
		broadcastProjectsChanged();
		res.status(200).json({id: req.params.folderId, name: req.body.name});
	} catch (err) {
		if (err.message === "folder name is required") {
			res.status(400).json({error: err.message});
			return;
		}
		logger.error(err, "::api/projects/:id/folders/:folderId:rename");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * フォルダ削除 (admin/readwrite)。中身(サブフォルダ・文書)が空の場合のみ削除できる
 */
app.delete(BASE_URL_PATH + 'api/projects/:id/folders/:folderId', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		const result = await Projects.deleteFolder(req.params.id, req.params.folderId);
		if (result === "not_found") {
			res.status(404).json({error: "not found"});
			return;
		}
		if (result === "not_empty") {
			res.status(409).json({error: "フォルダの中身(サブフォルダ・文書)を空にしてから削除してください"});
			return;
		}
		broadcastProjectsChanged();
		res.status(204).end();
	} catch (err) {
		logger.error(err, "::api/projects/:id/folders/:folderId:delete");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 文書をプロジェクトの指定フォルダ(またはプロジェクト直下)へ登録/移動する (admin/readwrite)
 * body: {folderId?} (省略/nullでプロジェクト直下)。ドラッグ&ドロップによる登録・移動の実処理
 */
app.put(BASE_URL_PATH + 'api/projects/:id/documents/:documentId', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.documentId]);
		if (document == null) {
			res.status(404).json({error: "document not found"});
			return;
		}
		const placement = await Projects.placeDocument(req.params.id, req.params.documentId, req.body.folderId || null, req.authData.user_identifier);
		AuditLog.record({...auditVia(req), 
			userIdentifier: req.authData.user_identifier,
			action: "project_assign",
			documentId: req.params.documentId,
			entryFile: document.entry_file,
			projectId: req.params.id,
			projectName: project.name
		});
		broadcastProjectsChanged();
		res.status(200).json(placement);
	} catch (err) {
		if (err.message === "folder not found") {
			res.status(400).json({error: err.message});
			return;
		}
		logger.error(err, "::api/projects/:id/documents/:documentId:place");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * プロジェクトからの文書登録解除 (admin/readwrite。文書自体は消えない)
 */
app.delete(BASE_URL_PATH + 'api/projects/:id/documents/:documentId', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		const document = await ds.get(SQL_SELECT_DOCUMENT_BY_ID, [req.params.documentId]);
		const removed = await Projects.removeDocument(req.params.id, req.params.documentId);
		if (!removed) {
			res.status(404).json({error: "not found"});
			return;
		}
		AuditLog.record({...auditVia(req), 
			userIdentifier: req.authData.user_identifier,
			action: "project_unassign",
			documentId: req.params.documentId,
			entryFile: document?.entry_file ?? null,
			projectId: req.params.id,
			projectName: project?.name ?? null
		});
		broadcastProjectsChanged();
		res.status(204).end();
	} catch (err) {
		logger.error(err, "::api/projects/:id/documents/:documentId:remove");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * フォルダ(またはプロジェクト直下)内の文書の並び順を一括で書き換える (admin/readwrite)
 * body: {folderId?, documentIds: [...]} (この配列順がそのまま並び順になる)
 */
app.put(BASE_URL_PATH + 'api/projects/:id/reorder', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		if (!Array.isArray(req.body.documentIds)) {
			res.status(400).json({error: "documentIds must be an array"});
			return;
		}
		await Projects.reorderDocuments(req.params.id, req.body.folderId || null, req.body.documentIds);
		broadcastProjectsChanged();
		res.status(200).json(await Projects.getProjectTree(req.params.id));
	} catch (err) {
		logger.error(err, "::api/projects/:id/reorder");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 同じ親の中のフォルダと文書を、混ぜて並べ替える (admin/readwrite)。ツリーの上へ・下へが使う。
 * body: {parentFolderId?, items: [{type: "folder"|"document", id}, ...]} (この配列順がそのまま並び順になる)
 * README のような「このフォルダを読む前に読む資料」を、フォルダより上に置くためのもの(lib/projects.js の「並び順」)
 */
app.put(BASE_URL_PATH + 'api/projects/:id/order', requireAuth, requireWrite, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const project = await Projects.getProject(req.params.id);
		if (project == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		if (project.locked) {
			respondProjectLocked(res);
			return;
		}
		const items = req.body?.items;
		if (!Array.isArray(items) || !items.every((item) => item != null && (item.type === "folder" || item.type === "document") && typeof item.id === "string")) {
			res.status(400).json({error: "items は [{type: \"folder\" か \"document\", id}] の配列で指定してください"});
			return;
		}
		await Projects.reorderItems(req.params.id, req.body.parentFolderId ?? null, items);
		broadcastProjectsChanged();
		res.status(200).json(await Projects.getProjectTree(req.params.id));
	} catch (err) {
		logger.error(err, "::api/projects/:id/order");
		res.status(500).json({error: "Internal Error"});
	}
});


/* _/_/_/ モックアップ(ビルド済みの静的サイト一式。docs/mockup.md) _/_/_/ */

// 配信する中身は利用者がアップロードしたものなので、拡張子から推測した型をそのまま使わない。
// この表に無いものは「保存してもらう」扱い(application/octet-stream + attachment)にする
const MOCKUP_CONTENT_TYPES = {
	".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".avif": "image/avif",
	".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
	".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
	".webm": "video/webm", ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav",
	".pdf": "application/pdf"
};

// モックアップのJSを動かすため、スクリプトは止めない。代わりに sandbox でオリジンを落とす。
// こうするとページは origin: null になり、このアプリのAPIにもcookieにも手が届かない
// (実測で確認済み。docs/mockup.md 参照)。
// 画面案として普通に使う物は許す: フォーム送信(allow-forms)・alert/confirm(allow-modals)・
// ファイルの保存(allow-downloads)。オリジンを落としたままなので、どれもこのアプリには届かない
// (フォームでアプリへPOSTしても、クロスサイト扱いで SameSite=Lax のcookieが付かない)。
// allow-same-origin(オリジンを持たせる)と allow-popups(新しいタブ)は与えない。
// 取得先(CDN)は制限しない。LLMが作るモックアップはほぼ必ず外部CDNを参照するため
const MOCKUP_VIEW_CSP = "sandbox allow-scripts allow-forms allow-modals allow-downloads";

/**
 * アーカイブ済みのモックアップを見てよい相手か。
 *
 * 一覧(api/mockups/archived)を readwrite 以上に限っただけでは線を引いたことにならない。
 * 版履歴(api/mockups/:id/versions)は readonly に開けてあり、そこには旧版のIDが載るため、
 * IDを手がかりに原本ZIPや本体へ手が届いてしまう。中身に触れる経路はすべてここで断る。
 */
const canSeeArchivedMockup = (req) => AUTH_DISABLED
	|| req.authData?.role === AllowedUsers.ROLES.ADMIN
	|| req.authData?.role === AllowedUsers.ROLES.READWRITE;

/**
 * モックアップを取り出す。readonly にとってアーカイブ済みは「無い」ものとして扱う
 * (403だと存在を教えることになるため、呼び出し側は404を返す)。
 */
const getVisibleMockup = async (req) => {
	const mockup = await Mockups.getMockup(req.params.id);
	if (mockup == null) return null;
	if (mockup.archived && !canSeeArchivedMockup(req)) {
		logger.info({mockupId: mockup.id}, "::mockups: アーカイブ済みへの権限のない要求を断りました");
		return null;
	}
	return mockup;
};

/**
 * モックアップ機能が使えるか。
 *
 * **既定はOff**。文書管理とは目的の違う機能で、信用できないHTML/JSを配信し、原本と展開後の
 * 両方でディスクを使うため、要る人だけが開ける形にしている。開け方は2つ:
 *   - 環境変数 MOCKUPS_ENABLED=true … その環境の既定値
 *   - 管理画面の「サーバー」タブ … DBに保存され、環境変数より優先される(再起動不要・全インスタンスに効く)
 *
 * どちらで開けても、置き場所が無い構成(STORAGE_BACKEND != local)では使えない。
 */
const MOCKUPS_ENABLED_DEFAULT = /^(1|true)$/i.test(process.env.MOCKUPS_ENABLED || "");

const mockupsSetting = async () => {
    const setting = await AppSettings.getBoolean(AppSettings.KEYS.MOCKUPS_ENABLED, MOCKUPS_ENABLED_DEFAULT);
    return {...setting, storageSupported: MockupStorage.isEnabled(), enabled: setting.enabled && MockupStorage.isEnabled()};
};

const mockupsEnabled = async () => (await mockupsSetting()).enabled;

const requireMockups = async (req, res, next) => {
	try {
		const setting = await mockupsSetting();
		if (setting.enabled) {
			next();
			return;
		}
		setHTTPHeaders(res);
		res.status(503).json({
			error: setting.storageSupported
				? "モックアップ機能は無効です(管理画面の「サーバー」タブ、または MOCKUPS_ENABLED=true で有効にできます)"
				: "この構成ではモックアップ機能を使えません"
		});
	} catch (err) {
		logger.error(err, "::requireMockups");
		res.status(500).json({error: "Internal Error"});
	}
};

/**
 * 機能のOn/Off(admin限定)。
 *
 * 既定はOffで、管理画面の「機能」タブから切り替える。DBに保存するため再起動は要らず、
 * 複数インスタンス構成でも全台に効く。環境変数はこの設定が無いときの既定値として残る。
 */
app.get(BASE_URL_PATH + 'api/features', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const mockups = await mockupsSetting();
		res.status(200).json({
			mockups: {
				enabled: mockups.enabled,
				// 何を根拠に今の状態になっているのかが分かるようにする
				source: mockups.fromSetting ? "setting" : "env",
				envDefault: mockups.envDefault,
				storageSupported: mockups.storageSupported,
				updatedBy: mockups.updatedBy,
				updatedAt: mockups.updatedAt
			}
		});
	} catch (err) {
		logger.error(err, "::api/features");
		res.status(500).json({error: "Internal Error"});
	}
});

app.put(BASE_URL_PATH + 'api/features/mockups', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (typeof req.body?.enabled !== "boolean") {
			res.status(400).json({error: "enabled は true か false で指定してください"});
			return;
		}
		if (req.body.enabled && !MockupStorage.isEnabled()) {
			// 開けても使えないので、設定を書く前に断る
			res.status(409).json({error: "この構成ではモックアップ機能を使えません"});
			return;
		}
		await AppSettings.setBoolean(AppSettings.KEYS.MOCKUPS_ENABLED, req.body.enabled, req.authData.user_identifier);
		await auditAdmin(req, "feature_toggle", {target: "モックアップ", detail: {key: "mockups", enabled: req.body.enabled}});
		const mockups = await mockupsSetting();
		res.status(200).json({enabled: mockups.enabled, updatedBy: mockups.updatedBy, updatedAt: mockups.updatedAt});
	} catch (err) {
		logger.error(err, "::api/features/mockups");
		res.status(500).json({error: "Internal Error"});
	}
});

/** API の回数の上限(5 分あたり)。いまの値と、何で決まっているか(setting: 管理画面 / env: 環境変数 / default: 既定) */
const rateLimitView = async () => {
	const current = await rateLimitSettings.current();
	return {
		windowMinutes: RateLimit.WINDOW_MS / 60000,
		disabled: RATE_LIMIT_DISABLED,
		ranges: RateLimit.RANGES,
		...Object.fromEntries(RateLimit.KINDS.map((kind) => [kind, current[kind]]))
	};
};

app.get(BASE_URL_PATH + 'api/rate-limit', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		res.status(200).json(await rateLimitView());
	} catch (err) {
		logger.error(err, "::api/rate-limit");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 上限を変える(api/rate-limit と api/server-status/rate-limit で共有)。{authenticated?, anonymous?}(5 分あたりの回数)。
 * 正しくなければ 400 を返して false。変えたら監査ログに残して true
 */
const updateRateLimits = async (req, res) => {
	const body = req.body ?? {};
	const kinds = RateLimit.KINDS.filter((kind) => body[kind] != null);
	if (kinds.length === 0) {
		res.status(400).json({error: "authenticated か anonymous(5 分あたりの回数)を指定してください"});
		return false;
	}
	// 全部を確かめてから保存する(片方だけ変わらないように)
	for (const kind of kinds) {
		const n = Number(body[kind]);
		const range = RateLimit.RANGES[kind];
		if (!Number.isInteger(n) || n < range.min || n > range.max) {
			res.status(400).json({error: `${kind} は ${range.min} 〜 ${range.max} の整数です(5 分あたりの回数)`});
			return false;
		}
	}
	const before = await rateLimitSettings.current();
	for (const kind of kinds) {
		await rateLimitSettings.set(kind, Number(body[kind]), req.authData.user_identifier);
		await auditAdmin(req, "rate_limit", {target: RATE_LIMIT_KIND_LABELS[kind], detail: {kind, from: before[kind]?.limit ?? null, to: Number(body[kind])}});
	}
	return true;
};

/** 上限を変える。{authenticated?, anonymous?}(5 分あたりの回数)。保存した台はすぐ、ほかの台は 30 秒以内に効く */
app.put(BASE_URL_PATH + 'api/rate-limit', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!await updateRateLimits(req, res)) return;
		res.status(200).json(await rateLimitView());
	} catch (err) {
		logger.error(err, "::api/rate-limit");
		res.status(err.status === 400 ? 400 : 500).json({error: err.status === 400 ? err.message : "Internal Error"});
	}
});

/** 管理画面で保存した上限を消して、環境変数(無ければ既定)に戻す */
/**
 * 画面で変えた上限を消す(api/rate-limit/{kind} と api/server-status/rate-limit/{kind} で共有)。
 * 知らない種類なら 404 を返して false。消したら監査ログに残して true
 */
const resetRateLimit = async (req, res) => {
	if (!RateLimit.KINDS.includes(req.params.kind)) {
		res.status(404).json({error: `種類は ${RateLimit.KINDS.join(" / ")} のどれかです`});
		return false;
	}
	await rateLimitSettings.clear(req.params.kind, req.authData.user_identifier);
	await auditAdmin(req, "rate_limit", {target: `${RATE_LIMIT_KIND_LABELS[req.params.kind]}(既定に戻す)`, detail: {kind: req.params.kind, reset: true}});
	return true;
};

app.delete(BASE_URL_PATH + 'api/rate-limit/:kind', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (await resetRateLimit(req, res)) res.status(200).json(await rateLimitView());
	} catch (err) {
		logger.error(err, "::api/rate-limit");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 既定(環境変数か既定の値)に戻す(共通の形。要 admin ロール)。新しい rateLimit を返す */
app.delete(BASE_URL_PATH + 'api/server-status/rate-limit/:kind', requireAuth, requireAdmin, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (await resetRateLimit(req, res)) res.status(200).json(await commonRateLimitView());
	} catch (err) {
		logger.error(err, "::api/server-status/rate-limit");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * 現役のモックアップの一覧。`q`で名前・メモ・本文を部分一致検索する。
 */
app.get(BASE_URL_PATH + 'api/mockups', requireAuth, requireMockups, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const items = await Mockups.listMockups({archived: false, q: String(req.query.q || "")});
		res.status(200).json(items);
	} catch (err) {
		logger.error(err, "::api/mockups:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * アーカイブ済み(＝置き換えられた旧版・手でアーカイブしたもの)のモックアップの一覧。
 *
 * 文書のアーカイブ(api/documents/archived)と同じく readwrite 以上に限っている。
 * readonly は「今そこにあるもの」だけを見るロールで、引退したものは見せない。
 * 画面側もこれに合わせ、アーカイブの入口は readwrite 以上にしか出さない。
 */
app.get(BASE_URL_PATH + 'api/mockups/archived', requireAuth, requireWrite, requireMockups, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const items = await Mockups.listMockups({archived: true, q: String(req.query.q || "")});
		res.status(200).json(items);
	} catch (err) {
		logger.error(err, "::api/mockups/archived:list");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * モックアップの登録。`mockupfile`にZIP、`previewfile`に一覧へ出す画像を添える。
 * `previousId`を付けると、その版を置き換えた新しい版として登録する(旧版はアーカイブされる)。
 */
app.post(BASE_URL_PATH + 'api/mockups', requireAuth, requireWrite, requireMockups, fileUpload({
	limits: {fileSize: MockupZip.LIMITS.maxTotalBytes},
	abortOnLimit: true,
	limitHandler: (req, res) => {
		res.status(413).json({error: "ファイルサイズが大きすぎます"});
	}
}), async (req, res) => {
	// 失敗したら書いたものを捨てる。捨ててよいのはこのリクエストで採番したIDのものだけ
	let mockupId = null;
	let written = [];
	let registered = false;
	try {
		setHTTPHeaders(res);
		const upload = req.files == null ? null : req.files.mockupfile;
		if (upload == null) {
			res.status(400).json({error: "mockupfile (ZIP) が必要です"});
			return;
		}
		const zipName = path.basename(fixUploadedFilenameEncoding(String(upload.name || "")));
		if (path.extname(zipName).toLowerCase() !== ".zip") {
			res.status(400).json({error: "ZIPファイルをアップロードしてください"});
			return;
		}
		if (upload.data.length < 4 || upload.data.readUInt32LE(0) !== 0x04034b50) {
			res.status(400).json({error: "ZIPとして読めません"});
			return;
		}

		// プレビュー画像(任意)。拡張子は画像に限る
		const previewUpload = req.files.previewfile ?? null;
		let previewName = null;
		if (previewUpload != null) {
			const ext = path.extname(path.basename(fixUploadedFilenameEncoding(String(previewUpload.name || "")))).toLowerCase();
			if (!IMAGE_EXTENSIONS.includes(ext)) {
				res.status(400).json({error: "プレビュー画像は svg / png / jpg / jpeg を指定してください"});
				return;
			}
			previewName = `preview${ext}`;
		}

		// 新しい版として登録する場合の確認(文書側と同じ考え方)
		const previousId = String(req.body?.previousId ?? "").trim() || null;
		if (previousId != null) {
			const previous = await Mockups.getMockup(previousId);
			if (previous == null) {
				res.status(404).json({error: "previousId で指定されたモックアップが見つかりません"});
				return;
			}
			const existingNext = await Mockups.getNextVersionId(previousId);
			if (existingNext != null) {
				res.status(409).json({error: "指定された版には既に新しい版があります。最新版を指定してください", nextId: existingNext});
				return;
			}
		}

		mockupId = `${currentYearMonth()}_${uuidv4()}`;
		MockupStorage.prepare(mockupId);

		// 展開。受け入れられない書庫なら、書いてしまった分を添えて例外になる
		let extracted;
		try {
			extracted = MockupZip.extract(upload.data, MockupStorage.siteDir(mockupId));
			written = extracted.files.map((file) => file.path);
		} catch (err) {
			written = Array.isArray(err.written) ? err.written : [];
			if (err instanceof MockupZip.MockupZipError) {
				res.status(400).json({error: err.message});
				return;
			}
			throw err;
		}

		// 原本を先に確定させる。展開したものは原本から作り直せるが、逆はできない
		await MockupStorage.writeFile(mockupId, MockupStorage.ZIP_FILE, upload.data);
		if (previewName != null) await MockupStorage.writeFile(mockupId, previewName, previewUpload.data);

		// 全文検索用のテキスト。HTMLから抜くだけで、ビルド済みのJSに埋もれた文言は拾えない
		const contentText = extractMockupText(mockupId, extracted.files);

		const {mockup, archivedPrevious} = await Mockups.createMockup({
			id: mockupId,
			name: String(req.body?.name ?? "").trim() || path.basename(zipName, path.extname(zipName)),
			zipFile: zipName,
			entryFile: extracted.entryFile,
			previewFile: previewName,
			fileCount: extracted.files.length,
			totalBytes: extracted.totalBytes,
			zipBytes: upload.data.length,
			contentText,
            uploadedBy: req.authData.user_identifier,
			previousId
		});
		registered = true;

		logger.info({audit: "mockup_upload", user: req.authData.user_identifier, mockupId, files: extracted.files.length}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "mockup_upload", target: mockup?.name ? `${mockup.name}(${mockupId})` : mockupId});
		broadcastMockupsChanged();
		// モックアップの囲いの中で使えない物(localStorage・新しいタブ等)を使っていれば、その場で伝える
		const warnings = UploadWarnings.mockupWarnings(MockupStorage.siteDir(mockupId), extracted.files);
		res.status(200).json({...mockup, archivedPrevious, ...(warnings.length > 0 ? {warnings} : {})});
	} catch (err) {
		logger.error(err, "::api/mockups:upload");
		if (mockupId != null && !registered) {
			try {
				await MockupStorage.discard(mockupId, written,
					[MockupStorage.ZIP_FILE, previewName].filter((name) => name != null));
				logger.info({mockupId}, "::api/mockups:upload:discard: 登録できなかったファイルを捨てました");
			} catch (discardErr) {
				logger.error({err: discardErr, mockupId}, "::api/mockups:upload:discard");
			}
		}
		if (!res.headersSent) res.status(500).json({error: "Internal Error"});
	}
});

/**
 * HTMLからテキストを抜く(全文検索用)。ビルド済みのJSに埋もれた文言は拾えない。
 */
const extractMockupText = (id, files) => {
	const parts = [];
	let total = 0;
	for (const file of files) {
		if (!/\.html?$/i.test(file.path)) continue;
		if (total >= CONTENT_TEXT_MAX_CHARS) break;
		try {
			const html = fs.readFileSync(path.join(MockupStorage.siteDir(id), file.path), "utf-8");
			const text = htmlToText(html, {wordwrap: false});
			parts.push(text);
			total += text.length;
		} catch {
			// 読めないファイルは飛ばす(モックアップとしては成立するため)
		}
	}
	return truncateContentText(parts.join("\n")).contentText;
};

app.get(BASE_URL_PATH + 'api/mockups/:id', requireAuth, requireMockups, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const mockup = await getVisibleMockup(req);
		if (mockup == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(200).json({...mockup, nextId: await Mockups.getNextVersionId(mockup.id)});
	} catch (err) {
		logger.error(err, "::api/mockups/:id");
		res.status(500).json({error: "Internal Error"});
	}
});

app.get(BASE_URL_PATH + 'api/mockups/:id/versions', requireAuth, requireMockups, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const versions = await Mockups.listVersions(req.params.id);
		if (versions == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		res.status(200).json(versions);
	} catch (err) {
		logger.error(err, "::api/mockups/:id/versions");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 一覧に出すプレビュー画像 */
app.get(BASE_URL_PATH + 'api/mockups/:id/preview', requireAuth, requireMockups, async (req, res) => {
	try {
		const mockup = await getVisibleMockup(req);
		if (mockup == null || mockup.previewFile == null) {
			setHTTPHeaders(res);
			res.status(404).json({error: "プレビュー画像はありません"});
			return;
		}
		const buffer = await MockupStorage.readFile(mockup.id, mockup.previewFile);
		if (buffer == null) {
			setHTTPHeaders(res);
			res.status(404).json({error: "プレビュー画像はありません"});
			return;
		}
		setHTTPHeaders(res);
		res.setHeader("Content-Type", CONTENT_TYPE_BY_EXTENSION[path.extname(mockup.previewFile).toLowerCase()] || "application/octet-stream");
		// 画像にスクリプトを仕込める形式(svg)があるため、ここでも実行を止めておく
		res.setHeader("Content-Security-Policy", ACTIVE_CONTENT_CSP);
		res.status(200).end(buffer);
	} catch (err) {
		logger.error(err, "::api/mockups/:id/preview");
		res.status(500).json({error: "Internal Error"});
	}
});

/** 原本のZIPをダウンロードする */
app.get(BASE_URL_PATH + 'api/mockups/:id/download', requireAuth, requireMockups, async (req, res) => {
	try {
		const mockup = await getVisibleMockup(req);
		if (mockup == null) {
			setHTTPHeaders(res);
			res.status(404).json({error: "not found"});
			return;
		}
		const buffer = await MockupStorage.readFile(mockup.id, MockupStorage.ZIP_FILE);
		if (buffer == null) {
			setHTTPHeaders(res);
			res.status(404).json({error: "原本が見つかりません"});
			return;
		}
		logger.info({audit: "mockup_download", user: req.authData.user_identifier, mockupId: mockup.id}, "audit");
		setHTTPHeaders(res);
		res.setHeader("Content-Type", "application/zip");
		res.setHeader("Content-Disposition", contentDisposition("attachment", mockup.zipFile));
		res.status(200).end(buffer);
	} catch (err) {
		logger.error(err, "::api/mockups/:id/download");
		res.status(500).json({error: "Internal Error"});
	}
});

/**
 * モックアップ本体の配信。別ウィンドウで開く前提。
 *
 * ここだけは**スクリプトを止めない**(モックアップの意味が無くなるため)。代わりに
 * sandbox でオリジンを落とし、このアプリのAPI・cookieに手が届かないようにする。
 *
 * ただしオリジンを落とすと、そのページからのCSS・JS・画像の要求は**クロスサイト扱い**になり、
 * SameSite=Lax のセッションcookieが送られてこない。素朴に requireAuth を置くと、
 * HTMLは開けるのに中の部品が全部401で遮断される(実測: ERR_BLOCKED_BY_ORB)。
 * そこで入口(ここは通常のページ遷移なのでcookieが届く)で短時間有効の引換券を発行し、
 * URLのパスに埋めて、その下で配信する。認証を外しているのではなく、認証できた人にだけ
 * 券を渡している。詳しくは lib/mockup-token.js。
 *
 * URLのパスは利用者が送ってくる値なので、展開時とは別にここでも置き場所の内側かを確かめる。
 */
app.get(BASE_URL_PATH + 'api/mockups/:id/view', requireAuth, requireMockups, async (req, res) => {
	try {
		const mockup = await getVisibleMockup(req);
		if (mockup == null || mockup.entryFile == null) {
			setHTTPHeaders(res);
			res.status(404).json({error: "表示できる入口(index.html)がありません"});
			return;
		}
		const token = MockupToken.issue(mockup.id, req.authData?.user_identifier ?? "unknown");
		const entry = mockup.entryFile.split("/").map(encodeURIComponent).join("/");
		// 入口へ寄せる。以降の相対パスは引換券の下でブラウザが解決する
		res.redirect(`${BASE_URL_PATH}api/mockups/${encodeURIComponent(mockup.id)}/view/${token}/${entry}`);
	} catch (err) {
		logger.error(err, "::api/mockups/:id/view");
		res.status(500).json({error: "Internal Error"});
	}
});

// 引換券で守る配信。requireAuth を置かないのは上のコメントの通りで、cookieが届かないため。
// 券は「そのモックアップ1件・短時間だけ」有効で、偽造できない
app.get(BASE_URL_PATH + 'api/mockups/:id/view/:token/*', requireMockups, async (req, res) => {
	try {
		// 券はログインとは別に効くため、発行先の利用者が切断された・許可から外されたときは
		// ここで止める(そうしないと、切ったはずの相手が有効期限いっぱい見続けられる)
		const ticket = MockupToken.read(req.params.token, req.params.id);
		const ticketAlive = ticket != null
			&& (AUTH_DISABLED || await AllowedUsers.isAllowed(ticket.user))
			&& await Sessions.isIssuedAfterRevocation(ticket.user, ticket.issuedAt);
		if (!ticketAlive) {
			setHTTPHeaders(res);
			logger.warn({mockupId: req.params.id}, "::api/mockups/:id/view: 引換券が無効な要求を拒否しました");
			res.status(401).json({error: "表示の有効期限が切れています。もう一度開き直してください"});
			return;
		}
		const mockup = await Mockups.getMockup(req.params.id);
		if (mockup == null) {
			setHTTPHeaders(res);
			res.status(404).json({error: "not found"});
			return;
		}
		// 展開したものはローカルの控え。登録した台と違う台に振られた場合や、コンテナを
		// 作り直してローカルが空になった場合に備えて、無ければ原本から作り直してから配信する
		if (!await MockupStorage.ensureSite(mockup.id)) {
			setHTTPHeaders(res);
			logger.error({mockupId: mockup.id}, "::api/mockups:view: 原本から展開できませんでした");
			res.status(500).json({error: "Internal Error"});
			return;
		}
		const target = MockupStorage.resolveSiteFile(mockup.id, req.params[0]);
		if (target == null) {
			setHTTPHeaders(res);
			res.status(404).json({error: "not found"});
			return;
		}
		const extension = path.extname(target).toLowerCase();
		const contentType = MOCKUP_CONTENT_TYPES[extension];

		setHTTPHeaders(res);
		res.setHeader("Content-Security-Policy", MOCKUP_VIEW_CSP);
		// オリジンを落としたページ(origin: null)から自分のファイルを読むと、CORS の要る読み方
		// (<script type="module">・crossorigin 付き・fetch・Webフォント)はクロスオリジン扱いで遮断される。
		// Vite 等のビルド結果は type="module" なので、これが無いと真っ白になる(実ブラウザで確認)。
		// 開けるのはこのモックアップ自身のファイルだけで、券つきのURLを知っていれば元々取れる物。
		// cookie を伴わない応答なので、権限は広がらない
		res.setHeader("Access-Control-Allow-Origin", "*");
		if (contentType == null) {
			// 表に無い種類は、ブラウザに解釈させず保存してもらう
			res.setHeader("Content-Type", "application/octet-stream");
			res.setHeader("Content-Disposition", contentDisposition("attachment", path.basename(target)));
		} else {
			res.setHeader("Content-Type", contentType);
		}
		res.status(200).end(fs.readFileSync(target));
	} catch (err) {
		logger.error(err, "::api/mockups/:id/view/:token/*");
		res.status(500).json({error: "Internal Error"});
	}
});

app.put(BASE_URL_PATH + 'api/mockups/:id/memo', requireAuth, requireWrite, requireMockups, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const memo = await Mockups.updateMemo(req.params.id, req.body?.memo);
		if (memo == null && (await Mockups.getMockup(req.params.id)) == null) {
			res.status(404).json({error: "not found"});
			return;
		}
		broadcastMockupsChanged();
		res.status(200).json({memo: memo ?? ""});
	} catch (err) {
		logger.error(err, "::api/mockups/:id/memo");
		res.status(500).json({error: "Internal Error"});
	}
});

app.put(BASE_URL_PATH + 'api/mockups/:id/name', requireAuth, requireWrite, requireMockups, async (req, res) => {
	try {
		setHTTPHeaders(res);
		const name = await Mockups.rename(req.params.id, req.body?.name);
		if (name == null) {
			res.status(400).json({error: "名前を指定してください"});
			return;
		}
		broadcastMockupsChanged();
		res.status(200).json({name});
	} catch (err) {
		logger.error(err, "::api/mockups/:id/name");
		res.status(500).json({error: "Internal Error"});
	}
});

app.delete(BASE_URL_PATH + 'api/mockups/:id', requireAuth, requireWrite, requireMockups, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!await Mockups.archiveMockup(req.params.id, req.authData.user_identifier)) {
			res.status(404).json({error: "not found"});
			return;
		}
		logger.info({audit: "mockup_archive", user: req.authData.user_identifier, mockupId: req.params.id}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "mockup_archive", target: req.params.id});
		broadcastMockupsChanged();
		res.status(204).end();
	} catch (err) {
		logger.error(err, "::api/mockups/:id:delete");
		res.status(500).json({error: "Internal Error"});
	}
});

app.post(BASE_URL_PATH + 'api/mockups/:id/restore', requireAuth, requireWrite, requireMockups, async (req, res) => {
	try {
		setHTTPHeaders(res);
		if (!await Mockups.restoreMockup(req.params.id)) {
			res.status(404).json({error: "not found"});
			return;
		}
		logger.info({audit: "mockup_restore", user: req.authData.user_identifier, mockupId: req.params.id}, "audit");
		AuditLog.record({...auditVia(req), userIdentifier: req.authData.user_identifier, action: "mockup_restore", target: req.params.id});
		broadcastMockupsChanged();
		res.status(200).json(await Mockups.getMockup(req.params.id));
	} catch (err) {
		logger.error(err, "::api/mockups/:id/restore");
		res.status(500).json({error: "Internal Error"});
	}
});


// 存在しないAPIパスへの応答。Expressの既定ではHTMLのエラーページが返り、APIとしての
// 約束(常にJSONの {error} を返す)から外れていた。エンドポイント名を推測して叩いたAIが
// 必ず通る場所なので、JSONに揃えたうえで利用ガイドの場所を案内する。
// 叩かれたパスは応答に含めない(AIが読む本文へ任意の文字列を混ぜ込ませないため)
app.use(BASE_URL_PATH + 'api/', (req, res) => {
	setHTTPHeaders(res);
	// 案内は認証を通った相手(正しいキーを持っている=このAPIを使う権利がある)にだけ返す
	const body = {error: "not found"};
	if (req.authData != null) body.guide = apiGuideHint(req);
	res.status(404).json(body);
});


// 最後の受け皿。ここへ来るのは、ルート内でcatchできなかった例外と、ボディの解析に失敗した
// リクエスト(壊れたJSON、壊れたmultipart)。
//
// Expressの既定のエラーハンドラはHTMLを返し、NODE_ENVがproductionでない場合は
// スタックトレースと絶対パスまで本文に載せる。Dockerfileでは NODE_ENV=production を
// 設定しているが、守りを環境変数ひとつに依存させたくない(別の起動方法をした瞬間に漏れる)。
// 明示的に差し替えて、どの環境でも中身を出さず、APIとして一貫したJSONを返す
app.use((err, req, res, next) => {
	logger.error(err, "::unhandledError");
	if (res.headersSent) {
		next(err);
		return;
	}
	setHTTPHeaders(res);
	const status = err != null ? (err.status || err.statusCode) : null;
	const isClientError = typeof status === "number" && status >= 400 && status < 500;
	// ボディが壊れているのは送ってきた側の問題なので400にする(500にすると障害と区別できない)
	const malformedBody = err instanceof SyntaxError
		|| /Malformed part header|Unexpected end of form|Boundary not found|Unsupported content type/i.test(String(err != null ? err.message : ""));
	if (isClientError || malformedBody) {
		res.status(isClientError ? status : 400).json({error: "リクエストを解釈できませんでした"});
		return;
	}
	res.status(500).json({error: "Internal Error"});
});


const main = async () => {
	// DBスキーマの用意。SQLiteはdb.jsのrequire時に作成済みでno-op、Postgresは
	// 接続後にここでスキーマDDLを冪等実行する(datastore.init参照)
	await ds.init();
	if (!AUTH_DISABLED) {
		oidcConfig = await initOidcClient();
	}
	// この仕組みより前に登録された文書にはAliasが無い。画面に共有リンクのボタンを出す以上、
	// 「古い文書だけ押せない」を作らないよう、受け付けを始める前に埋める。
	// 失敗しても起動は続ける(共有リンクが無いだけで、文書は読める)
	try {
		await DocumentAliases.backfill();
	} catch (err) {
		logger.error({err}, "::main:aliasBackfill");
	}
	// プロジェクトの並び順を、フォルダと文書で 1 本の通し番号にそろえる(一度だけ。見た目は変わらない。lib/projects.js の「並び順」)。
	// 失敗しても起動は続ける(並びが混ざって見えることがあるだけで、資料は読める)
	try {
		await Projects.normalizeSiblingOrders();
	} catch (err) {
		logger.error({err}, "::main:normalizeSiblingOrders");
	}

	server.listen(LISTEN_PORT);
	logger.info({LISTEN_PORT}, "server started on port");
	// 前回の起動時に強制終了等でバックグラウンド処理中(processing)のまま残った文書があれば
	// 未処理に戻す(プロセス内キューの情報は再起動で失われるため)。バックフィルより先に行うことで、
	// 未処理へ戻った文書もバックフィル/以後の索引付けで正しく再処理の対象になるようにする
	// 「無期限」を選べた頃に発行されたAPIキーがあれば、現在の上限(1年)へ切り詰める
	await ApiKeys.capUnlimitedKeys();
	await VectorSearch.recoverStaleProcessing();
	// DBの破損を検知する。壊れているのに気づかないまま使い続けるのを避けるため、起動のたびに
	// 一度だけ簡易確認して結果をログに残す(問題があればerrorレベル)。起動は止めない
	DbIntegrity.checkOnStartup();

	// Weaviate に無い文書(このベクトル検索を入れる前からある文書・Weaviate を空にした場合)を未処理へ戻し、
	// 未処理の文書を順に索引付けする(前回の途中で止まった「全件を再索引」の続きもここで拾う)。
	// サーバー起動をブロックしないよう待たずに流す。WEAVIATE_URL未設定時は何もしない
	VectorSearch.resumePendingIndexing();
	// 体裁つき表示(PDF変換)の接続確認。繋がらなくてもアプリは動く(概要プレビューのみになる)ため、
	// 起動を止めずにログだけ残す
	if (OfficeRender.isEnabled()) {
		// 接続確認で何が起きてもサーバーの起動は止めない。checkHealth内で例外が出ると
		// 未処理のPromise拒否になりプロセスが終了するため、ここで必ず受け止める
		OfficeRender.checkHealth().then((health) => {
			if (health != null) logger.info({libreOffice: health.libreOffice, maxBytes: health.maxBytes}, "体裁つき表示: 変換サービスに接続できました");
		}).catch((err) => logger.error(err, "::checkHealth"));
	}
	// PDFでの持ち出し(HTML→PDF)の接続確認。こちらも繋がらなくてもアプリは動く
	if (HtmlPdf.isEnabled()) {
		HtmlPdf.checkHealth().then((health) => {
			if (health != null) logger.info({chromium: health.chromium, maxBytes: health.maxBytes}, "PDFでの持ち出し: 変換サービスに接続できました");
		}).catch((err) => logger.error(err, "::checkHealth"));
	}
};

// 直接 `node server.js` で起動されたときだけ main() を走らせる。
// テスト等から require された場合は app/server/main を使う側が起動を制御する
// (認証を有効にしたままOIDC初期化だけ省いてテストサーバを立てる等)
if (require.main === module) {
	main().catch((err) => {
		logger.error(err, "::main");
		process.exit(1);
	});
}

// safeNextPath はテストから直接検証する(オープンリダイレクトは表記の揺れで破られるため、
// 実際のブラウザの解釈と同じ規則で弾けているかを網羅的に確かめたい)
module.exports = {app, server, main, safeNextPath, isSafeEntryFileName, contentDisposition};

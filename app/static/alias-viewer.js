/*!
 * alias-viewer.js : 共有リンクで開いた文書を、新しい版が出たら知らせる
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * Aliasは「いまの版」を指すが、**開いたままのページは古い版のまま**になる。
 * 読んでいる最中に差し替えると驚くので、**既定では勝手に切り替えない**。
 * 上に帯を出して、押されたときだけ入れ替える。
 *
 * ただし、別の画面に出しておいて書き換えを追いかけたい使い方もある(AI が直していく文書を
 * 横で見る、会議で映しておく)。そのため右上のボタン(押すたびに OFF / ON)で「自動で最新に切り替える」も選べる。
 * ON のときは帯を出さずにすぐ入れ替え、読んでいた位置(全体の何割か)を保つ。
 * 設定はこのブラウザに覚えさせる(共有リンクごとではない)。
 *
 * 文書の中身は信用できない入力なので、iframeから allow-scripts を外している
 * (配信側もCSPで止めている)。このファイルが外部スクリプトなのは、このページ自身を
 * script-src 'self' で配信しているため。
 *
 * ただし .drawio と .mmd は**専用のビューアで描く**ため、そこだけはスクリプトを許す。
 * ビューアのページ自身が script-src 'self' のCSPで配信されており、図に仕込まれたものは
 * 動かない(本体の画面が同じことをしている)。
 */

/**
 * 文書の中身を出す枠の権限。
 *
 * スクリプトは**動かさない**(文書の中身は信用できない入力。配信側もCSPで止めている)。
 * ただし**リンクは辿れないといけない**。枠に入れる前は文書そのものが開いていたので、
 * 中のリンクは普通に押せていた。枠のままだと行き先が枠の中になり、同じ出どころなら
 * 画面が入れ子で開き(しかもスクリプトが動かないので壊れて見える)、外部ならCSPで
 * 止まって**何も起きない**。どちらも壊れているようにしか見えない(実際にそうなった)。
 *
 * そこで下の promoteLinks で、行き先のあるリンクには「画面ごと移動する」印を付ける。
 * 移動の許可はいずれも**人が押したときだけ**効く。枠の中でスクリプトが動かない以上、
 * 勝手に飛ばされることはなく、枠に入れる前にできたことを超えてもいない
 */
const INERT_SANDBOX = [
	"allow-same-origin",
	// 元から target="_blank" のリンク。開いた先で中身が死なないよう、枠の制限は引き継がせない
	"allow-popups",
	"allow-popups-to-escape-sandbox",
	// promoteLinks が付ける target="_top"。押したときだけ全体が移動する
	"allow-top-navigation-by-user-activation"
].join(" ");

const DRAWIO_EXTS = ["drawio"];
const MERMAID_EXTS = ["mmd", "mermaid"];
const extOf = (name) => String(name || "").split(".").pop().toLowerCase();

// このページのURLは、下でアドレスバーごと共有リンクのURLに差し替える。
// そうすると相対URLの基準も一緒に動いてしまうので、**動かす前に**アプリのルートを
// 控えておき、以後のURLはすべてここから組み立てる(リバースプロキシ配下でも、
// 実際に開かれているURLを基準に解決される)
const ROOT = new URL("./", window.location.href);
const urlOf = (path) => new URL(path, ROOT).href;

const params = new URLSearchParams(window.location.search);
const alias = params.get("alias") || "";

// 共有リンクの正規のURL。配布用として案内しているのはこの形
const CANONICAL_PATH = new URL(`api/documents/alias/${encodeURIComponent(alias)}/viewer`, ROOT).pathname;

// **アドレスバーに共有リンクのURLを出す。**
// 開いた先のアドレスバーを見て、それを人に貼る人がいる。このページのURL
// (alias-viewer.html?alias=...)を貼られても版をまたいで通じはするが、案内している形と
// 食い違うし、このページの名前を変えたときに過去に貼られたリンクが切れる。
// 開き直すとサーバーがまたこのページへ回してくれるので、差し替えても困らない
if (alias !== "") window.history.replaceState(null, "", CANONICAL_PATH);

/** その文書を、どのページでどう出すか */
const frameFor = (document_) => {
	const ext = extOf(document_.entryFile);
	const id = encodeURIComponent(document_.id);
	if (DRAWIO_EXTS.includes(ext)) {
		return {src: urlOf(`drawio-viewer.html?id=${id}`), sandbox: "allow-scripts allow-same-origin allow-popups"};
	}
	if (MERMAID_EXTS.includes(ext)) {
		return {src: urlOf(`mermaid-viewer.html?id=${id}`), sandbox: "allow-scripts allow-same-origin allow-popups"};
	}
	// それ以外(テキスト・HTML)は中身をそのまま出す。スクリプトは動かさない
	return {src: urlOf(`api/documents/${id}/file`), sandbox: INERT_SANDBOX};
};

const content = document.getElementById("content");

/**
 * 枠の中のリンクを、画面ごと移動するようにする(枠に入れる前と同じ辿り方に戻す)。
 *
 * 文書は必ず同じ出どころから出しているので、親から触れる。やるのは属性を足すだけで、
 * 中身を読んで何かするわけではない。
 * **ページ内の見出しへのリンク(#)は触らない。** あれは枠の中で効くのが正しく、
 * 画面ごと移動させると長い文書の目次が全部おかしくなる
 */
const promoteLinks = () => {
	let frameDocument = null;
	try {
		frameDocument = content.contentDocument;
	} catch (err) {
		return;   // 別の出どころへ移った後。触れないし、触る必要も無い
	}
	if (frameDocument == null) return;
	for (const link of frameDocument.querySelectorAll("a[href]")) {
		if (link.getAttribute("target") != null) continue;
		if ((link.getAttribute("href") || "").startsWith("#")) continue;
		link.setAttribute("target", "_top");
	}
};

content.addEventListener("load", promoteLinks);

/**
 * 枠の中の文書の、読んでいる位置(全体の何割まで下りているか)。
 * 自動で切り替えたときに同じあたりへ戻すために使う。版が変わると長さも変わるので、
 * 画素ではなく割合で持つ(末尾まで読んでいた人は、伸びた後も末尾にいられる)。
 * 触れない・まだ出ていないときは null
 */
const readScrollRatio = () => {
	try {
		const scroller = content.contentDocument?.scrollingElement;
		if (scroller == null) return null;
		const max = scroller.scrollHeight - scroller.clientHeight;
		return max > 0 ? scroller.scrollTop / max : 0;
	} catch (err) {
		return null;
	}
};

// 次に読み込み終えた文書で戻す位置。戻したら空にする
let pendingScrollRatio = null;

content.addEventListener("load", () => {
	const ratio = pendingScrollRatio;
	pendingScrollRatio = null;
	if (ratio == null || ratio <= 0) return;
	try {
		const scroller = content.contentDocument?.scrollingElement;
		if (scroller == null) return;
		scroller.scrollTop = ratio * Math.max(0, scroller.scrollHeight - scroller.clientHeight);
	} catch (err) {
		// 別の出どころへ移った後。戻さない
	}
});

const status = document.getElementById("status");
const updateBar = document.getElementById("updateBar");
const updateMessage = document.getElementById("updateMessage");
const reloadButton = document.getElementById("reloadButton");
const dismissButton = document.getElementById("dismissButton");
const authBar = document.getElementById("authBar");
const authLoginButton = document.getElementById("authLoginButton");
const autoPanel = document.getElementById("autoPanel");
const autoSwitch = document.getElementById("autoSwitch");
const autoState = document.getElementById("autoState");
const autoNotice = document.getElementById("autoNotice");

// いま出している版。これと指す先が食い違ったら、新しい版が出たということ
let shownDocumentId = null;
// いま出している枠で、読んでいる位置を保てるか(テキスト・HTML だけ。図は専用のビューアが描くので先頭から)
let shownKeepsPosition = false;

// ---- 自動で最新に切り替える(右上のボタン。押すたびに OFF / ON)----
// このブラウザに覚えさせる。保存できない環境(プライベートの窓の一部など)では、その場限りで効かせる
const AUTO_RELOAD_KEY = "documentManager.aliasViewer.autoReload";
const loadAutoReload = () => {
	try {
		return window.localStorage.getItem(AUTO_RELOAD_KEY) === "1";
	} catch (err) {
		return false;
	}
};
const saveAutoReload = (on) => {
	try {
		window.localStorage.setItem(AUTO_RELOAD_KEY, on ? "1" : "0");
	} catch (err) {
		// 覚えられないだけ。この画面では効く
	}
};
let autoReload = false;
const setAutoReload = (on) => {
	autoReload = on;
	autoSwitch.setAttribute("aria-pressed", String(on));
	autoState.textContent = on ? "ON" : "OFF";
};
setAutoReload(loadAutoReload());

const setStatus = (text, failed) => {
	status.textContent = text;
	status.classList.toggle("failed", failed === true);
	status.hidden = text === "";
};

// 未ログイン・期限切れのときは、ログインを挟んで共有リンクへ戻す
// (そこから改めてこのページへ回される)
const goToLogin = () => {
	window.location.replace(urlOf(`login?next=${encodeURIComponent(CANONICAL_PATH)}`));
};

/**
 * Aliasの指す先を引く。
 *
 * 401(未ログイン・期限切れ)と404(無いAlias)は**別物として扱う**。
 * まとめて「見つかりません」にすると、ログインすれば見られる人を追い返してしまう
 */
const resolveAlias = async () => {
	const res = await fetch(urlOf(`api/documents/alias/${encodeURIComponent(alias)}`));
	return {status: res.status, document: res.status === 200 ? await res.json() : null};
};

/**
 * 版を出す。scrollRatio を渡すと、読み込み終えたところでその位置へ戻す
 * (テキスト・HTML 同士のときだけ。図のビューアは自分で描くので先頭から)
 */
const show = (document_, {scrollRatio = null} = {}) => {
	shownDocumentId = document_.id;
	updateBar.hidden = true;
	const frame = frameFor(document_);
	const keepsPosition = frame.sandbox === INERT_SANDBOX;
	pendingScrollRatio = (keepsPosition && shownKeepsPosition) ? scrollRatio : null;
	shownKeepsPosition = keepsPosition;
	content.setAttribute("sandbox", frame.sandbox);
	content.src = frame.src;
	window.document.title = `${document_.entryFile} - Document Manager`;
	autoPanel.hidden = false;
	setStatus("");
};

// いつ・誰が上げたか。押すかどうかの判断材料になり、自動で変わったときも何に変わったかが分かる
const describeVersion = (document_) => {
	const when = new Date(document_.modified).toLocaleString("ja-JP");
	const who = document_.uploadedBy ? ` ${document_.uploadedBy}` : "";
	return `${when}${who}`;
};

const announce = (document_) => {
	updateMessage.textContent = `新しい版があります(${describeVersion(document_)})。`;
	updateBar.hidden = false;
};

// 自動で切り替えたことを数秒だけ知らせる。知らないうちに中身が変わったと思わせないため
let autoNoticeTimer = null;
const AUTO_NOTICE_MS = 5000;
const switchAutomatically = (document_) => {
	show(document_, {scrollRatio: readScrollRatio()});
	autoNotice.textContent = `新しい版に切り替えました(${describeVersion(document_)})`;
	autoNotice.hidden = false;
	window.clearTimeout(autoNoticeTimer);
	autoNoticeTimer = window.setTimeout(() => { autoNotice.hidden = true; }, AUTO_NOTICE_MS);
};

/**
 * 読んでいる途中でログインの期限が切れたときの知らせ。
 *
 * **画面は奪わない。** 文書は既に出ており、そのまま読み終えられる。いきなり
 * ログイン画面へ飛ばすと読んでいた位置を失うので、帯で知らせて、押されたときだけ送る。
 * 版の知らせはもう当てにならない(確かめる手段が無い)ので、出ていれば引っ込める
 */
const announceAuthExpired = () => {
	if (!authBar.hidden) return;
	updateBar.hidden = true;
	authBar.hidden = false;
};

const checkForUpdate = async () => {
	if (shownDocumentId == null) return;
	// ここでの失敗は黙って見送る。読んでいる最中に通信の都合で警告を出しても何もできない
	const result = await resolveAlias().catch(() => null);
	if (result?.status === 401) {
		announceAuthExpired();
		return;
	}
	if (result?.document == null || result.document.id === shownDocumentId) return;
	if (autoReload) {
		switchAutomatically(result.document);
	} else {
		announce(result.document);
	}
};

// ON にしたとき、もう新しい版が出ていれば(帯を「あとで」で閉じていても)その場で切り替える
// 押すたびに OFF / ON を入れ替える
autoSwitch.addEventListener("click", () => {
	const on = !autoReload;
	setAutoReload(on);
	saveAutoReload(on);
	if (on) checkForUpdate();
});

// 別のタブで切り替えたら、こちらもそろえる(同じブラウザに覚えさせている設定なので)
window.addEventListener("storage", (event) => {
	if (event.key === AUTO_RELOAD_KEY) setAutoReload(event.newValue === "1");
});

reloadButton.addEventListener("click", async () => {
	const result = await resolveAlias().catch(() => null);
	// 読んでいる間にログインの期限が切れることがある。そのときは読み直させる
	if (result?.status === 401) {
		goToLogin();
		return;
	}
	if (result?.document == null) {
		setStatus("最新を読み込めませんでした。開き直してください。", true);
		return;
	}
	show(result.document);
});

// 「あとで」も選べるようにする。帯が消せないと、読んでいる間ずっと場所を取る
dismissButton.addEventListener("click", () => { updateBar.hidden = true; });

// ここは利用者が自分で押している。読んでいた位置を失う覚悟の上なので、そのまま送る
authLoginButton.addEventListener("click", () => { goToLogin(); });

const start = async () => {
	if (alias === "") {
		setStatus("共有リンクが指定されていません。", true);
		return;
	}
	const current = await resolveAlias().catch(() => null);
	if (current == null) {
		setStatus("サーバーに接続できませんでした。時間をおいて開き直してください。", true);
		return;
	}
	if (current.status === 401) {
		goToLogin();
		return;
	}
	if (current.document == null) {
		setStatus("この共有リンクは見つかりませんでした。", true);
		return;
	}
	show(current.document);

	// 他の人が新しい版を上げたら知らせる。
	// 受け取るのは「何か変わった」だけなので、そのたびに指す先を引き直して確かめる
	const events = new EventSource(urlOf("api/documents/events"));
	events.addEventListener("documents-changed", () => { checkForUpdate(); });

	// 繋ぎ直せないときは、期限切れかどうかを確かめる。
	// EventSourceは繋ぎ直しのたびにerrorを投げるので、確かめるのは一度に一つだけにする
	// (通信が落ちているだけのときは何も言わない。401を見たときだけ知らせる)
	let probing = false;
	events.addEventListener("error", async () => {
		if (probing || !authBar.hidden) return;
		probing = true;
		try {
			const result = await resolveAlias().catch(() => null);
			if (result?.status === 401) announceAuthExpired();
		} finally {
			probing = false;
		}
	});

	// SSEが切れたまま気づかない場合に備えて、画面に戻ってきたときにも確かめる
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible") checkForUpdate();
	});
};

start();

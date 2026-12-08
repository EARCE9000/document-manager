/*!
 * upload-warnings.js : アップロードした物が、Document Manager の中では思ったとおりに動かないことを知らせる
 * Copyright(c) 2026 EARCE.NET
 * MIT Licensed
 *
 * ---- なぜ必要か ----
 * 文書の HTML・Markdown・MHTML は、プレビューでも PDF でもスクリプトを止めて表示する。
 * モックアップは JavaScript が動くが、オリジンを落とした囲い(CSP sandbox)の中なので、
 * localStorage・Worker・新しいタブ等は使えない(test/api/mockup-capabilities.e2e.js で確かめている)。
 *
 * Skill(SKILL.md)と AI 向けの利用ガイド(api/usage.md)にも書いてあるが、読まずに上げる相手もいる。
 * そこでアップロードの応答に `warnings`({code, message} の配列)を付け、上げたその場で伝える。
 * 同梱のクライアント(dm_client)は応答をそのまま出すので、CLI からアップロードした AI にも届く。
 *
 * 判定は文字列を探すだけの目安で、登録は止めない(当たっても登録は成功させる)。
 */

const fs = require("fs");
const path = require("path");

// 文書のうち、スクリプトを止めて表示する形式
const SCRIPT_IGNORED_EXTENSIONS = [".html", ".htm", ".mhtml", ".mht", ".md", ".markdown"];
// これより大きいファイルは調べない(目安のための読み込みで、重くしない)
const MAX_SCAN_BYTES = 5 * 1024 * 1024;

// Markdown の中のコード(説明のために <script> を書いた例)は、動かす物ではないので除く
const stripMarkdownCode = (text) => text
	.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "")
	.replace(/`[^`\n]*`/g, "");

const SCRIPT_PATTERNS = [
	/<script\b/i,
	// onclick= などのイベント属性(タグの中に限る)
	/<[a-z][^>]*\son[a-z]+\s*=/i,
	/\bhref\s*=\s*["']?\s*javascript:/i
];

/**
 * 文書のアップロードで知らせること。
 * @param {string} extension 拡張子(小文字・ドット付き)
 * @param {Buffer} data ファイルの中身
 * @param {{mockupsEnabled: boolean}} options モックアップ機能が使えるか(使えるときだけ、そちらへ案内する)
 * @returns {{code: string, message: string}[]}
 */
const documentWarnings = (extension, data, {mockupsEnabled = false} = {}) => {
	if (!SCRIPT_IGNORED_EXTENSIONS.includes(extension) || data == null || data.length > MAX_SCAN_BYTES) return [];
	let text = data.toString("utf-8");
	if (extension === ".md" || extension === ".markdown") text = stripMarkdownCode(text);
	if (!SCRIPT_PATTERNS.some((pattern) => pattern.test(text))) return [];
	return [{
		code: "script_ignored",
		message: "JavaScript(<script>・onclick などのイベント属性・javascript: のリンク)が含まれていますが、"
			+ "Document Manager の文書ではスクリプトは動きません(プレビューでも PDF でも止めて表示します)。"
			+ "JavaScript で組み立てた中身や動き(タブの切り替え・グラフの描画など)は表示されず、検索にも拾われません。"
			+ "文章・表・図は HTML に直接書き(図は SVG を直接書くか data: で埋め込む)、上げ直してください"
			+ (mockupsEnabled ? "。動く画面を見せたいときは、文書ではなくモックアップとして登録してください" : "")
	}];
};

// モックアップの中で使えない物。見つけたファイルを添えて知らせる
const MOCKUP_RULES = [
	{
		code: "storage_unavailable",
		pattern: /\b(?:localStorage|sessionStorage|indexedDB)\b|\bdocument\.cookie\b/,
		message: "localStorage・sessionStorage・IndexedDB・document.cookie は使えません(モックアップはオリジンを持たない囲いの中で動くため、"
			+ "触れた時点で SecurityError になり、その後の処理が止まります)。状態は JavaScript の変数に持ってください"
			+ "(ライブラリが使っている場合は、保存を切る設定にするか try/catch で囲む)"
	},
	{
		code: "worker_unavailable",
		pattern: /\bnew\s+(?:Shared)?Worker\s*\(|\bserviceWorker\.register\s*\(/,
		message: "Web Worker・Service Worker は使えません(SecurityError になります)。処理はページの中で行ってください"
	},
	{
		code: "clipboard_unavailable",
		pattern: /\bnavigator\.clipboard\b|\bexecCommand\s*\(\s*["']copy["']/,
		message: "クリップボードへのコピーは使えません(許可されません)。コピーのボタンは、押したら「コピーしました」と出すだけの見せかけにしてください"
	},
	{
		code: "new_tab_unavailable",
		pattern: /\btarget\s*=\s*["']?_blank\b|\bwindow\.open\s*\(/,
		message: "ブラウザの新しいタブ・ウィンドウは開けません(target=\"_blank\" のリンクも window.open も開きません)。"
			+ "ページの中のタブか、同じタブで移るリンクにしてください"
	},
	{
		code: "absolute_path",
		htmlOnly: true,
		pattern: /\b(?:src|href)\s*=\s*["']\/(?!\/)/i,
		message: "「/」で始まるパス(例 src=\"/assets/app.js\")は、モックアップの外(Document Manager のサーバーの根元)を指すため読めません。"
			+ "相対パス(./assets/app.js)にしてください(Vite なら vite.config の base: './')"
	}
];

/**
 * モックアップのアップロードで知らせること。
 * @param {string} siteDir 展開した場所
 * @param {{path: string}[]} files 展開したファイル(siteDir からの相対パス)
 * @returns {{code: string, message: string, files: string[]}[]}
 */
const mockupWarnings = (siteDir, files) => {
	const found = new Map();
	for (const file of files) {
		const isHtml = /\.html?$/i.test(file.path);
		if (!isHtml && !/\.m?js$/i.test(file.path)) continue;
		let text;
		try {
			const fullPath = path.join(siteDir, file.path);
			if (fs.statSync(fullPath).size > MAX_SCAN_BYTES) continue;
			text = fs.readFileSync(fullPath, "utf-8");
		} catch {
			continue;
		}
		for (const rule of MOCKUP_RULES) {
			if (rule.htmlOnly && !isHtml) continue;
			if (!rule.pattern.test(text)) continue;
			if (!found.has(rule.code)) found.set(rule.code, []);
			found.get(rule.code).push(file.path);
		}
	}
	return MOCKUP_RULES
		.filter((rule) => found.has(rule.code))
		.map((rule) => {
			const hits = found.get(rule.code);
			// ファイル名は多すぎると読めないので先頭だけ
			return {code: rule.code, message: rule.message, files: hits.slice(0, 5).concat(hits.length > 5 ? [`ほか ${hits.length - 5} 件`] : [])};
		});
};

module.exports = {documentWarnings, mockupWarnings, SCRIPT_IGNORED_EXTENSIONS};

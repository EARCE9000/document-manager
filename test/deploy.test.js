/*!
 * deploy.test.js : 運用構成(deploy/compose.yml)のうち、安全に関わる設定を守るテスト
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * 実行: リポジトリ直下で `npm test`
 *
 * 変換サービス(converter)はLibreOfficeで「信用できないファイルを開く」ため、被害を
 * ネットワーク構成で封じ込めている。ここが崩れると、細工された文書に外部への通信や
 * 他サービスへの到達を許してしまう(SSRF)。設定は目に見えないうえ変更も容易なため、
 * 意図が失われないようテストで固定する。
 *
 * YAMLパーサは依存に無いため、インデントを見る簡易な読み取りで必要な箇所だけを取り出す。
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const composeText = fs.readFileSync(path.join(__dirname, "..", "deploy", "compose.yml"), "utf-8");
const lines = composeText.split(/\r?\n/);

/** 指定した見出し(例: "services:" 直下の "  converter:")配下の行を、インデントが戻るまで返す */
const blockOf = (headingPattern) => {
	const start = lines.findIndex((line) => headingPattern.test(line));
	if (start < 0) return [];
	const indent = lines[start].search(/\S/);
	const block = [];
	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i];
		if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
		if (line.search(/\S/) <= indent) break;
		block.push(line);
	}
	return block;
};

/** ブロック内の "networks:" に列挙されたネットワーク名(リスト記法・マッピング記法の両方) */
const networksOf = (block) => {
	const start = block.findIndex((line) => /^\s*networks:\s*$/.test(line));
	if (start < 0) return [];
	const indent = block[start].search(/\S/);
	const names = [];
	for (let i = start + 1; i < block.length; i++) {
		const line = block[i];
		if (line.search(/\S/) <= indent) break;
		const listItem = /^\s*-\s*([A-Za-z0-9_-]+)\s*$/.exec(line);
		const mapItem = /^\s{6}([A-Za-z0-9_-]+):\s*$/.exec(line);
		if (listItem) names.push(listItem[1]);
		else if (mapItem) names.push(mapItem[1]);
	}
	return names;
};

test("compose: converterは変換専用ネットワークにしか参加しない", () => {
	const converter = blockOf(/^ {2}converter:\s*$/);
	assert.ok(converter.length > 0, "converterサービスが定義されている");
	assert.deepEqual(networksOf(converter), ["document_manager_convert"],
		"Weaviate等が居るネットワークに参加していない(細工された文書から到達させない)");
});

test("compose: 変換専用ネットワークは外部へ出られない(internal)", () => {
	const networks = blockOf(/^networks:\s*$/);
	const start = networks.findIndex((line) => /^\s*document_manager_convert:\s*$/.test(line));
	assert.ok(start >= 0, "document_manager_convert が定義されている");
	assert.match(networks[start + 1] || "", /internal:\s*true/,
		"internal: true が無いと、LibreOfficeが外部URLを取りに行けてしまう");
});

// アプリは application_network と内部用のネットワークの両方に居る。既定の経路の重みが同じだと、作り直した順番しだいで
// 内部用のほうから外へ出ようとして、OIDC の設定を取りに行けずに起動できなくなる(実際に起きた)
test("compose: アプリが外へ出る道は application_network にする(内部用のネットワークの経路を重くする)", () => {
	const app = networksOf(blockOf(/^ {2}app:\s*$/));
	assert.ok(app.includes("application_network") && app.includes("document_manager_internal"),
		"アプリが両方のネットワークに居る前提が変わった。このテストを見直す");
	const internal = blockOf(/^ {2}document_manager_internal:\s*$/).join("\n");
	const metric = Number(internal.match(/^\s+metric:\s*"?(\d+)"?\s*$/m)?.[1]);
	assert.ok(/^\s+driver_opts:\s*$/m.test(internal) && metric > 100,
		"document_manager_internal の driver_opts に metric(既定の 100 より大きい値)が無い");
});

test("compose: アプリはconverterと通信できる", () => {
	const app = blockOf(/^ {2}app:\s*$/);
	assert.ok(networksOf(app).includes("document_manager_convert"), "アプリは変換専用ネットワークに参加する");
});

test("compose: converterは書き込み不可・権限昇格不可で動かす", () => {
	const converter = blockOf(/^ {2}converter:\s*$/).join("\n");
	assert.match(converter, /read_only:\s*true/, "ファイルシステムは読み取り専用");
	assert.match(converter, /no-new-privileges:true/, "権限昇格を禁止する");
	assert.match(converter, /tmpfs:/, "作業場所はメモリ上の一時領域にする");
	assert.doesNotMatch(converter, /^\s*volumes:/m, "ホストのディレクトリを渡さない");
	assert.doesNotMatch(converter, /^\s*ports:/m, "ホストにポートを公開しない");
});

// 既定値がコード・compose.yml・ひな形の3か所に散っている。ずれると
// 「ひな形どおりに置いたのに効き方が違う」となり、原因が非常に追いにくい
test("既定のセッション寿命が、コードとcomposeとひな形で一致している", () => {
	const read = (...p) => fs.readFileSync(path.join(__dirname, "..", ...p), "utf-8");
	const pick = (text, re, where) => {
		const m = text.match(re);
		assert.ok(m, `${where} に SESSION_MAX_AGE_HOURS の既定値が見つからない`);
		return m[1];
	};

	const inCode = pick(read("app", "server.js"), /SESSION_MAX_AGE_HOURS \|\| (\d+)\)/, "app/server.js");
	const inCompose = pick(read("deploy", "compose.yml"), /SESSION_MAX_AGE_HOURS:\s*\$\{SESSION_MAX_AGE_HOURS:-(\d+)\}/, "deploy/compose.yml");
	const inExample = pick(read("deploy", "compose.env.example"), /^SESSION_MAX_AGE_HOURS="(\d+)"/m, "deploy/compose.env.example");

	assert.equal(inCompose, inCode, `compose.yml ${inCompose}h / server.js ${inCode}h`);
	assert.equal(inExample, inCode, `compose.env.example ${inExample}h / server.js ${inCode}h`);
});

// ---- compose.sh の確かめ(イメージの入れ替わり)----
// compose.sh は、動いているコンテナのイメージIDを、compose.yml と同じ既定値で組み立てたイメージ名のIDと比べる。
// 片方だけ版や名前を変えると、違うイメージと比べてしまい、入れ替わったかの確かめにならない
// (古いまま「入れ替わった」と出る、または合っているのに作り直し続けて失敗する)
const readRepo = (...p) => fs.readFileSync(path.join(__dirname, "..", ...p), "utf-8");
const composeShServices = () => {
	const text = readRepo("deploy", "compose.sh");
	const block = text.match(/^SERVICES=\(\r?\n([\s\S]*?)^\)/m);
	assert.ok(block, "deploy/compose.sh に SERVICES=( ... ) が見つからない");
	return [...block[1].matchAll(/^\s*"([^|"]+)\|([^|"]+)\|([^"]+)"\s*$/gm)]
		.map(([, service, container, image]) => ({service, container, image}));
};
// compose.sh は ${APP_CONTAINER} を使う(compose.yml の ${DOCUMENT_MANAGER_CONTAINER:-document_manager} と同じ値)
const APP_CONTAINER_EXPR = "${DOCUMENT_MANAGER_CONTAINER:-document_manager}";

test("compose.sh: 確かめるサービスのイメージ名とコンテナ名が、compose.yml と一致している", () => {
	const services = composeShServices();
	assert.ok(services.length > 0, "compose.sh の SERVICES からサービスを読めない");
	assert.match(readRepo("deploy", "compose.sh"), /APP_CONTAINER="\$\{DOCUMENT_MANAGER_CONTAINER:-document_manager\}"/,
		"compose.sh の APP_CONTAINER の既定値が compose.yml の container_name とずれている");
	for (const {service, container, image} of services) {
		const block = blockOf(new RegExp(`^ {2}${service}:\\s*$`)).join("\n");
		assert.ok(block !== "", `compose.yml にサービス ${service} が無い`);
		const inCompose = {
			// ${VAR:?メッセージ}(無ければ止める)は、値としては ${VAR} と同じ。compose.sh は先に必須を確かめるので ${VAR} と書く
			image: block.match(/^\s+image:\s*(\S.*?)\s*$/m)?.[1]?.replace(/\$\{(\w+):\?[^}]*\}/g, "${$1}"),
			container: block.match(/^\s+container_name:\s*(\S+)\s*$/m)?.[1]
		};
		assert.equal(image, inCompose.image, `${service} のイメージ名(compose.sh / compose.yml)`);
		assert.equal(container.replace("${APP_CONTAINER}", APP_CONTAINER_EXPR), inCompose.container,
			`${service} のコンテナ名(compose.sh / compose.yml)`);
	}
});

test("compose.sh: compose.yml の image を持つサービスを、すべて確かめている", () => {
	const checked = new Set(composeShServices().map((s) => s.service));
	const services = blockOf(/^services:\s*$/)
		.map((line) => line.match(/^ {2}([a-z0-9-]+):\s*$/)?.[1])
		.filter((name) => name != null && /^\s+image:/m.test(blockOf(new RegExp(`^ {2}${name}:\\s*$`)).join("\n")));
	assert.ok(services.length > 0, "compose.yml からサービスを読めない");
	for (const name of services) {
		assert.ok(checked.has(name), `compose.sh の SERVICES に ${name} が無い(入れ替わったかを確かめない)`);
	}
});

// Weaviate の版は、本番では設定ファイル(compose.env)で必ず決める。compose.yml・compose.sh に既定の版を置くと、
// git pull でその版が変わったとき、本番の Weaviate も知らないうちに上がる(minor を飛び越すと索引を読めなくなることがある)
test("本番の Weaviate の版は、compose.yml・compose.sh に既定の版を置かず、設定ファイルで必須にしている", () => {
	const image = blockOf(/^ {2}weaviate:\s*$/).join("\n").match(/^\s+image:\s*(\S.*?)\s*$/m)?.[1];
	assert.ok(image, "compose.yml の weaviate に image が無い");
	assert.match(image, /^docker\.io\/semitechnologies\/weaviate:\$\{WEAVIATE_VERSION:\?[^}]+\}$/,
		"compose.yml の Weaviate の版は ${WEAVIATE_VERSION:?…}(無ければ止める)にする。既定の版を置かない");
	const weaviate = composeShServices().find((s) => s.service === "weaviate");
	assert.ok(weaviate, "compose.sh の SERVICES に weaviate が無い");
	assert.equal(weaviate.image, "docker.io/semitechnologies/weaviate:${WEAVIATE_VERSION}",
		"compose.sh でも既定の版を置かない(置くと compose.yml と違う版を確かめることがある)");
	const required = readRepo("deploy", "compose.sh").match(/^for name in ([^;]+); do$/m)?.[1].split(/\s+/) || [];
	assert.ok(required.includes("WEAVIATE_VERSION"), "compose.sh が WEAVIATE_VERSION の無いまま起動してしまう");
});

// ${VAR:?メッセージ} のメッセージに「: 」を入れると、YAML が値の区切りと読み、compose.yml 全体が読めなくなる(実際に入れてしまった)
test("compose.yml: 必須の値のメッセージに「: 」を入れていない(YAML として読めなくなる)", () => {
	const broken = lines.filter((line) => !line.trimStart().startsWith("#") && /\$\{\w+:\?[^}]*: /.test(line));
	assert.deepEqual(broken, [], "${VAR:?…} のメッセージから「: 」を外す");
});

// ひな形の版と、開発用(docker-compose.yml)の既定の版をそろえておく。1 か所だけ上げると、本番と開発で違う版を試すことになる
test("Weaviate の版が、ひな形と開発用の docker-compose.yml で一致している", () => {
	const pick = (text, re, where) => {
		const m = text.match(re);
		assert.ok(m, `${where} に Weaviate の版が見つからない`);
		return m[1];
	};
	const inDev = pick(readRepo("docker-compose.yml"), /semitechnologies\/weaviate:\$\{WEAVIATE_VERSION:-([\d.]+)\}/, "docker-compose.yml");
	const inExample = pick(readRepo("deploy", "compose.env.example"), /^WEAVIATE_VERSION="([\d.]+)"/m,
		"deploy/compose.env.example(コメントにせず書く)");
	assert.equal(inExample, inDev, `compose.env.example ${inExample} / docker-compose.yml ${inDev}`);
});

// ---- 版の表記(YYYYMMDD.HHMM) ----
// 版を決めているのはCI。ここが画面の表記とずれると、Ver. 表示を見てもどのイメージか分からなくなる
const {displayVersion: shownVersion} = require("../app/lib/version.js");
const read = (...p) => fs.readFileSync(path.join(__dirname, "..", ...p), "utf-8");

for (const workflow of ["docker-publish.yml", "converter-publish.yml"]) {
	test(`${workflow}: 版を YYYYMMDD.HHMM(JST)で決めている`, () => {
		const text = read(".github", "workflows", workflow);
		assert.match(text, /TZ=Asia\/Tokyo date \+%Y%m%d\.%H%M\)/, "版の決め方が変わっている");
		// CIが作る値を、画面はそのまま出す(読み替えが要る形になっていない)
		assert.equal(shownVersion("20261013.0930"), "20261013.0930");
	});

	// 以前の形を対象から外すと、古いタグが消されずに永久に残る
	test(`${workflow}: 古いタグの整理が、いまの形と以前の形の両方を数える`, () => {
		const text = read(".github", "workflows", workflow);
		const matched = text.match(/grep -E '([^']+)'/);
		assert.ok(matched, "タグを選ぶ条件が見つからない");
		const pattern = new RegExp(matched[1]);
		assert.ok(pattern.test("20261013.0930"), "いまの形のタグが整理の対象になっていない");
		assert.ok(pattern.test("20260923_143012"), "以前の形のタグが整理の対象から外れている");
		for (const keep of ["latest", "20261013", "20261013.09301", "v1.2.3"]) {
			assert.equal(pattern.test(keep), false, `日時タグではない ${keep} まで消してしまう`);
		}
	});
}

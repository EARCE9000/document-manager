/*!
 * audit-key.spec.js : 監査ログを読むだけのAPIキー(audit)
 * Copyright(c) 2026 EARCE.NET
 * MIT Licensed
 *
 * 別のサービスが全員ぶんの監査ログを定期に読むためのキー。強さの並び(readonly < readwrite)の外にあり、
 * 通すのは GET api/admin/audit だけ。ここが甘いと、監査ログのために渡したキーで文書まで読めてしまう。
 *
 *   - audit のキーで監査ログは 200(応答の形は画面の管理者と同じ)
 *   - ほかの口(見る口・書く口・ほかの管理の口・認証の要らない口)はすべて 403 audit_only_key
 *   - readonly / readwrite のキーでは、これまでどおり監査ログを読めない
 *   - 発行できるのは管理者だけ(ほかは 403 admin_required)。期限は最長 1 年(無期限は無い)
 *   - 発行した人が管理者でなくなると 403 admin_required、台帳から外れると 401
 *
 * 権限を変えてよい利用者は serve.js が別に用意している(keys.revokeTargets.auditOwner / auditNonAdmin)
 */

const {test, expect} = require("@playwright/test");
const {loadKeys} = require("./config.js");

const keys = loadKeys();
const cookieHeader = (cookie) => ({Cookie: `${keys.sessionCookieName}=${encodeURIComponent(cookie)}`});
const bearer = (apiKey) => ({Authorization: `Bearer ${apiKey}`});
const admin = cookieHeader(keys.sessionCookie);
const {auditOwner, auditNonAdmin} = keys.revokeTargets;

test.describe.configure({mode: "serial"});

const issueAuditKey = async (request, session, expiryOption = "30d") => {
	const res = await request.post("api/apikeys", {headers: session, data: {label: "audit-test", role: "audit", expiryOption}});
	expect(res.status()).toBe(200);
	const body = await res.json();
	expect(body.role).toBe("audit");
	return body;
};

test.describe("監査ログを読むだけのAPIキー(audit)", () => {
	test("管理者は発行でき、そのキーで監査ログを読める。応答の形は画面と同じ", async ({request}) => {
		const created = await issueAuditKey(request, admin);
		try {
			const viaKey = await request.get("api/admin/audit?range=1d", {headers: bearer(created.apiKey)});
			expect(viaKey.status()).toBe(200);
			const keyBody = await viaKey.json();
			const viaScreen = await (await request.get("api/admin/audit?range=1d", {headers: admin})).json();
			expect(Object.keys(keyBody).sort()).toEqual(Object.keys(viaScreen).sort());
			expect(Array.isArray(keyBody.entries)).toBe(true);
			expect(keyBody.actions.length).toBeGreaterThan(0);
			// 絞り込みも同じように効く
			expect((await request.get("api/admin/audit?range=bad", {headers: bearer(created.apiKey)})).status()).toBe(400);
			// 一覧に audit として並ぶ
			const listed = (await (await request.get("api/apikeys", {headers: admin})).json()).find((row) => row.id === created.id);
			expect(listed.role).toBe("audit");
		} finally {
			await request.delete(`api/apikeys/${created.id}`, {headers: admin});
		}
	});

	test("監査ログのほかの口は、すべて 403 audit_only_key", async ({request}) => {
		const created = await issueAuditKey(request, admin);
		const headers = bearer(created.apiKey);
		try {
			const calls = [
				["見る口: 文書の一覧", () => request.get("api/documents", {headers})],
				["見る口: プロジェクト", () => request.get("api/projects", {headers})],
				["見る口: 操作の通知(SSE)", () => request.get("api/documents/events", {headers})],
				["見る口: 利用ガイド", () => request.get("api/usage.md", {headers})],
				["見る口: 監査ログ向けの利用ガイド", () => request.get("api/usage.md?for=audit", {headers})],
				["見る口: API の仕様", () => request.get("api/openapi.json", {headers})],
				["自分の確認", () => request.get("api/check_access_token", {headers})],
				["認証の要らない口: 版の確認", () => request.get("api/version", {headers})],
				["書く口: アップロード", () => request.post("api/documents", {headers, multipart: {uploadfile: {name: "a.md", mimeType: "text/markdown", buffer: Buffer.from("# a")}}})],
				["書く口: プロジェクトの作成", () => request.post("api/projects", {headers, data: {name: "audit-key-must-not-create"}})],
				["管理の口: 利用者の一覧", () => request.get("api/admin/users", {headers})],
				["管理の口: サーバーの状況", () => request.get("api/server-status", {headers})],
				["管理の口: セッション", () => request.get("api/admin/sessions", {headers})],
				["管理の口: タグ体系の更新", () => request.put("api/tag_order", {headers, data: {tags: []}})],
				["画面のログインだけの口: APIキーの一覧", () => request.get("api/apikeys", {headers})],
				["画面のログインだけの口: APIキーの発行", () => request.post("api/apikeys", {headers, data: {role: "audit", expiryOption: "30d"}})],
				["監査ログの口でも GET のほか", () => request.post("api/admin/audit", {headers, data: {}})],
				["監査ログの下の口", () => request.get("api/admin/audit/anything", {headers})],
				["無い口", () => request.get("api/no-such-endpoint", {headers})]
			];
			for (const [name, call] of calls) {
				const res = await call();
				expect(res.status(), name).toBe(403);
				expect((await res.json()).code, name).toBe("audit_only_key");
			}
			// 断った口は、監査ログに「権限で断った」として残る
			const denied = (await (await request.get("api/admin/audit?range=1d&action=access_denied", {headers: admin})).json()).entries;
			expect(denied.some((entry) => entry.via === "apikey" && entry.keyRole === "audit" && entry.target === "GET api/documents")).toBe(true);
		} finally {
			await request.delete(`api/apikeys/${created.id}`, {headers: admin});
		}
	});

	test("readonly / readwrite のキーでは、これまでどおり監査ログを読めない", async ({request}) => {
		for (const [name, apiKey] of [["readonly", keys.readonly], ["readwrite", keys.readwrite]]) {
			expect((await request.get("api/admin/audit", {headers: bearer(apiKey)})).status(), name).toBe(403);
		}
	});

	test("管理者でない人は発行できない(403 admin_required)。期限は最長 1 年", async ({request}) => {
		const res = await request.post("api/apikeys", {headers: cookieHeader(auditNonAdmin.cookies[0]), data: {role: "audit", expiryOption: "30d"}});
		expect(res.status()).toBe(403);
		expect((await res.json()).code).toBe("admin_required");
		// 発行されていない
		const listed = await (await request.get("api/apikeys", {headers: cookieHeader(auditNonAdmin.cookies[0])})).json();
		expect(listed.some((row) => row.role === "audit")).toBe(false);
		// 無期限は無い(ほかのキーと同じ)
		for (const expiryOption of ["unlimited", "never", ""]) {
			expect((await request.post("api/apikeys", {headers: admin, data: {role: "audit", expiryOption}})).status(), expiryOption).toBe(400);
		}
		const yearly = await issueAuditKey(request, admin, "365d");
		try {
			const days = (new Date(yearly.expiresAt).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
			expect(days).toBeGreaterThan(364);
			expect(days).toBeLessThanOrEqual(365);
		} finally {
			await request.delete(`api/apikeys/${yearly.id}`, {headers: admin});
		}
	});

	test("発行した人が管理者でなくなると 403 admin_required。戻すと読め、台帳から外すと 401", async ({request}) => {
		const ownerSession = cookieHeader(auditOwner.cookies[0]);
		const created = await issueAuditKey(request, ownerSession);
		const headers = bearer(created.apiKey);
		const userPath = `api/admin/users/${encodeURIComponent(auditOwner.user)}`;
		expect((await request.get("api/admin/audit", {headers})).status()).toBe(200);

		// 管理者でなくする(readwrite)。監査ログもほかの口も読めない
		expect((await request.put(userPath, {headers: admin, data: {role: "readwrite"}})).status()).toBe(200);
		for (const path of ["api/admin/audit", "api/documents"]) {
			const res = await request.get(path, {headers});
			expect(res.status(), path).toBe(403);
			expect((await res.json()).code, path).toBe("admin_required");
		}

		// 管理者へ戻すと、また読める
		expect((await request.put(userPath, {headers: admin, data: {role: "admin"}})).status()).toBe(200);
		expect((await request.get("api/admin/audit", {headers})).status()).toBe(200);

		// 台帳から外すと、キーは止まる(入れ直しても戻らない)
		expect((await request.delete(userPath, {headers: admin})).status()).toBe(200);
		expect((await request.get("api/admin/audit", {headers})).status()).toBe(401);
	});

	test("API の仕様と、監査ログ向けの利用ガイド", async ({request}) => {
		const spec = await (await request.get("api/openapi.json", {headers: bearer(keys.readonly)})).json();
		const audit = spec.paths["/api/admin/audit"].get;
		expect(audit["x-api-key-usable"]).toBe(true);
		expect(audit["x-api-key-roles"]).toEqual(["audit"]);
		expect(spec.paths["/api/apikeys"].post.requestBody.content["application/json"].schema.properties.role.enum).toContain("audit");
		// ほかの管理の口は、これまでどおり APIキーでは使えない
		expect(spec.paths["/api/admin/users"].get["x-api-key-usable"]).toBe(false);

		const guide = await request.get("api/usage.md?for=audit", {headers: admin});
		expect(guide.status()).toBe(200);
		const text = await guide.text();
		expect(text).toContain("/api/admin/audit");
		expect(text).toContain("audit_only_key");
		expect(text).toContain("admin_required");
		expect(text).toContain("nextBefore");
		// 文書の利用ガイドとは別物
		expect(text).not.toContain("uploadfile");
	});
});

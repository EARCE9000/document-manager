/*!
 * vector-search.js : Weaviate によるベクトル(意味)検索
 * Copyright(c) 2026 EARCE.NET <d.idei@earce.net>
 * MIT Licensed
 *
 * FTS5によるキーワード全文検索(db.js)を置き換えるものではなく、別コンテナで動く
 * Weaviate(OSS)を使った意味検索を追加の検索手段として提供する。Embeddingの計算は
 * Weaviate側のベクトライザーモジュールに任せるため、このモジュールはテキストの
 * 登録・削除・検索の仲介のみを行う。既定は自己ホストのtext2vec-transformers
 * (さらに別コンテナの推論サーバー、外部APIキー不要)だが、text2vec-cohere(Cohere SaaS)/
 * text2vec-openai/text2vec-aws(AWS Bedrock経由)等の外部API・クラウド方式にも切り替えられる
 * (下記VECTORIZERS参照)。既定値はWEAVIATE_VECTORIZER環境変数で指定し、「ベクトル索引」画面
 * (admin限定)からGUIで上書きもできる(getVectorizerSetting/updateVectorizerSetting参照)。
 * 認証情報(APIキー・AWSクレデンシャル)は常に環境変数から読み、DBには保存しない(GUIは
 * 「どのベクトライザーを使うか」の選択と、必要な環境変数が揃っているかの表示のみを担う)。
 * 切り替えは新規作成するWeaviateコレクションにのみ反映されるため、GUIから切り替えると
 * 既存コレクションを自動的に削除し、全文書の索引状態を未処理へ戻す(異なるベクトライザーの
 * ベクトルは互換性が無いため。切り替え後は「全件を再索引」で作り直すこと)。
 *
 * WEAVIATE_URL環境変数が未設定の間は完全に無効化される(任意機能)。既存の単一コンテナ
 * 運用(docker run)には影響を与えず、Weaviateが導入されていない/落ちている場合でも
 * 文書のアップロード・削除・復元自体は失敗させない(索引更新はベストエフォート)。
 *
 * indexDocument/removeDocumentは埋め込み計算に数秒かかるため、server.js側ではawaitせず
 * バックグラウンドで実行する(アップロード等のAPI応答をブロックしないため)。同一文書IDへの
 * 操作の実行順序はこのモジュール内部で直列化して保証する(runSerialized参照)。
 *
 * weaviate-client(公式JS/TSクライアント)はESM専用パッケージで、CJSビルドも内部で
 * ESM専用のuuidパッケージをrequireしており`require("weaviate-client")`は失敗する
 * (ERR_REQUIRE_ESM)。server.js内のmhtml-to-html(buildPreviewFile参照)と同様に、
 * dynamic import()で遅延ロードする。
 */

const path = require("path");
const logger = require("./logger.js")(path.basename(__filename));
const ds = require("./datastore.js");

const WEAVIATE_URL = process.env.WEAVIATE_URL || "";
// WeaviateはREST(WEAVIATE_URLのポート)とは別にgRPCポートを持つ(v3クライアントは
// バッチ登録・検索にgRPCを使う)。docker-compose.yml側のweaviateサービスの既定ポートに合わせる
const WEAVIATE_GRPC_PORT = Number(process.env.WEAVIATE_GRPC_PORT || 50051);
// 使用するベクトライザーモジュール名(Weaviate側でENABLE_MODULESに含めておく必要がある)の既定値。
// 未知の値が指定された場合はtext2vec-transformers(既定)にフォールバックする。
// 「ベクトル索引」画面(admin限定)からDBへ保存した値があればそちらを優先する(getVectorizerSetting参照)
const WEAVIATE_VECTORIZER_DEFAULT = process.env.WEAVIATE_VECTORIZER || "text2vec-transformers";
// AWS Bedrock経由のベクトライザー(text2vec-aws, service: "bedrock")用の設定。
// リージョンは必須。モデルは既定でCohereの多言語埋め込みモデル(Titan等に変更も可能)
// 1回のinsertMany(=Weaviateへの1リクエスト)で送るチャンク数。Weaviateはリクエスト単位で
// タイムアウト(既定90秒)を持つため、大きな文書の全チャンクを一度に送ると、CPUでの埋め込み計算が
// 間に合わずタイムアウトする(実測: 書籍1冊分のPDFで発生)。小分けにして1リクエストあたりの
// 計算量を抑える。数を増やすほどリクエスト数は減るが、1回あたりの所要時間は伸びる
const VECTOR_INSERT_BATCH_SIZE = Math.max(1, Number(process.env.VECTOR_INSERT_BATCH_SIZE || 50));
// Weaviateクライアントのタイムアウト(秒)。CPU実行の埋め込みは遅いため、既定より長めに取る
const VECTOR_INSERT_TIMEOUT_SECONDS = Math.max(1, Number(process.env.VECTOR_INSERT_TIMEOUT_SECONDS || 180));

const AWS_BEDROCK_REGION = process.env.AWS_BEDROCK_REGION || "";
const AWS_BEDROCK_MODEL = process.env.AWS_BEDROCK_MODEL || "cohere.embed-multilingual-v3";

const COLLECTION_NAME = "DocumentChunk";

// サポートするベクトライザーと、対応する設定の組み立て方・認証情報のヘッダー名・GUI表示用ラベル。
// 外部API/クラウド方式(cohere/openai/aws)はWeaviateコンテナ自体に認証情報を持たせず、
// このアプリのプロセス側の環境変数からリクエストヘッダーとして都度渡す
// (シークレットの置き場所をこのアプリ1箇所に集約するため。DBには保存しない)。
// requiredEnvは、この方式を使うために設定されているべき環境変数の一覧(GUI上で「未設定」の
// 判定・切り替え時のバリデーションに使う)。credentialsはrequiredEnvのうち実際にヘッダーとして
// 送るものだけを対象とする(AWSのregionのようにヘッダーではなくconfigure側で使うものは含まない)
const VECTORIZERS = {
	"text2vec-transformers": {
		label: "自己ホスト (text2vec-transformers)",
		configure: (weaviate) => weaviate.configure.vectorizer.text2VecTransformers({vectorizeCollectionName: false}),
		requiredEnv: [],
		credentials: []
	},
	"text2vec-cohere": {
		label: "Cohere (SaaS)",
		configure: (weaviate) => weaviate.configure.vectorizer.text2VecCohere({vectorizeCollectionName: false}),
		requiredEnv: ["COHERE_APIKEY"],
		credentials: [{envVar: "COHERE_APIKEY", header: "X-Cohere-Api-Key"}]
	},
	"text2vec-openai": {
		label: "OpenAI",
		configure: (weaviate) => weaviate.configure.vectorizer.text2VecOpenAI({vectorizeCollectionName: false}),
		requiredEnv: ["OPENAI_APIKEY"],
		credentials: [{envVar: "OPENAI_APIKEY", header: "X-OpenAI-Api-Key"}]
	},
	"text2vec-aws": {
		label: `Cohere (AWS Bedrock, ${AWS_BEDROCK_MODEL})`,
		configure: (weaviate) => weaviate.configure.vectorizer.text2VecAWS({
			vectorizeCollectionName: false,
			service: "bedrock",
			region: AWS_BEDROCK_REGION,
			model: AWS_BEDROCK_MODEL
		}),
		requiredEnv: ["AWS_BEDROCK_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
		credentials: [
			{envVar: "AWS_ACCESS_KEY_ID", header: "X-AWS-Access-Key"},
			{envVar: "AWS_SECRET_ACCESS_KEY", header: "X-AWS-Secret-Key"}
		]
	}
};

// 指定したベクトライザーが実際に使える状態か(requiredEnvが全て設定されているか)を返す。
// GUIの選択肢表示・切り替え時のバリデーションの両方で使う
const isVectorizerConfigured = (key) => {
	const vectorizer = VECTORIZERS[key];
	if (vectorizer == null) {
		return false;
	}
	return vectorizer.requiredEnv.every((envVar) => (process.env[envVar] || "") !== "");
};

const resolveVectorizer = async () => {
	// getVectorizerSetting は async。await を忘れるとキーが常に undefined になり、
	// 設定(環境変数・画面での選択)を無視して text2vec-transformers にフォールバックし続ける。
	// 外部API方式を選んだ構成では認証ヘッダーが組み立てられず、索引付けが黙って失敗する
	const key = (await getVectorizerSetting()).vectorizer;
	const vectorizer = VECTORIZERS[key];
	if (vectorizer == null) {
		logger.warn({vectorizer: key}, "::resolveVectorizer: 未知のベクトライザーが指定されたため、text2vec-transformersにフォールバックします");
		return VECTORIZERS["text2vec-transformers"];
	}
	return vectorizer;
};

// 外部API/クラウド方式のベクトライザー用に、認証情報をリクエストヘッダーとして組み立てる
// (text2vec-transformersのように認証情報が不要な方式ではcredentialsが空のため何もしない)
const buildConnectionHeaders = async () => {
	const vectorizer = await resolveVectorizer();
	const headers = {};
	for (const {envVar, header} of vectorizer.credentials) {
		const value = process.env[envVar] || "";
		if (value === "") {
			logger.warn({envVar}, "::buildConnectionHeaders: 認証情報の環境変数が未設定です");
			continue;
		}
		headers[header] = value;
	}
	return headers;
};

// 多言語text2vec-transformersモデルの最大シーケンス長(mpnet-base-v2は128トークン)を
// 超えて埋め込みの質が落ちないよう、本文をチャンク単位で登録・検索する(文字数ベースの
// 簡易分割。厳密なトークン数ではない)。既定値の180文字/オーバーラップ20文字は、実際の
// サンプル文書(日本語文学作品+英語原文、106件)でトークナイザーを用いて実測した結果に基づく:
// 旧既定値(400文字)では生成されるチャンクの25.4%が128トークンを超過していたが、180文字では
// 6.2%まで低減する(p90=119トークンで概ね収まる)。実測では、128トークンを超えても推論サーバーが
// 単純に切り捨てる訳ではないため致命的なデータ欠落にはならないが、モデルが学習時に想定した
// 長さを超えるほど平均プーリングでの意味の希釈(検索精度の低下)が懸念されるため、
// 収まりやすい値を既定にしている。環境変数を既定値としつつ、「ベクトル索引」画面(admin限定)
// からDBへ保存した値があればそちらを優先する(getChunkSettings参照)。変更は新規に索引付けする
// 文書からのみ反映されるため、既存文書に遡って適用したい場合は変更後に「全件を再索引」を行うこと
const CHUNK_SIZE_DEFAULT = Number(process.env.VECTOR_CHUNK_SIZE || 180);
const CHUNK_OVERLAP_DEFAULT = Number(process.env.VECTOR_CHUNK_OVERLAP || 20);
const CHUNK_SIZE_MIN = 50;
const CHUNK_SIZE_MAX = 4000;

// 文書ごとの索引状態(documents.vector_index_status: NULL=未処理/'ok'/'error')。
// 「失敗しているものを再実行する」画面(index.htmlのベクトル索引モーダル)のために、
// 各文書の索引結果をdocumentsテーブルに直接記録する(audit-log.js等と同様、このモジュールが
// 自分の関心事に関わる列の読み書きを担う)
const SQL_UPDATE_VECTOR_INDEX_STATUS = `
	UPDATE documents SET vector_index_status = @status, vector_index_error = @error, vector_indexed_at = @indexed_at WHERE id = @id
`;
// チャンク分割方法・埋め込みモデルの変更後は、既に'ok'で成功している文書も含めて
// 再索引が必要になり得るため、失敗した文書だけでなくアクティブな全文書の状態を返せるようにする
const SQL_SELECT_ALL_DOCUMENT_STATUSES = `
	SELECT id, entry_file, vector_index_status, vector_index_error, vector_indexed_at
	FROM documents
	WHERE deleted_at IS NULL
	ORDER BY entry_file
`;
// 本文は document_contents に持つ(lib/db.js の document_contents の注)
const SQL_SELECT_DOCUMENT_FOR_INDEXING = `
	SELECT d.id, c.content_text
	FROM documents d LEFT JOIN document_contents c ON c.document_id = d.id
	WHERE d.id = ? AND d.deleted_at IS NULL
`;
const SQL_SELECT_VECTOR_INDEX_STATUS = `
	SELECT vector_index_status, vector_index_error, vector_indexed_at FROM documents WHERE id = ?
`;
// 'processing'はプロセス内メモリのキュー(runSerialized/runEmbeddingExclusive)が進行中で
// あることを前提にした状態のため、サーバーの強制終了(クラッシュ・強制停止)を挟むとキューの
// 情報自体が失われ、DBにだけ'processing'が残って永久に「処理中」と表示され続けてしまう。
// 起動時に必ずクリンアップ(未処理へ戻す)して、次回の索引付け/バックフィルで再処理させる
const SQL_RESET_STALE_PROCESSING_STATUS = `
	UPDATE documents SET vector_index_status = NULL, vector_index_error = NULL WHERE vector_index_status = 'processing'
`;

// チャンク分割設定(GUIからの上書き)。id=1固定のシングルトン行で、NULLの間は環境変数の既定値を使う
const SQL_SELECT_CHUNK_SETTINGS = `SELECT chunk_size, chunk_overlap, updated_by, updated_at FROM vector_search_settings WHERE id = 1`;
const SQL_UPSERT_CHUNK_SETTINGS = `
	INSERT INTO vector_search_settings (id, chunk_size, chunk_overlap, updated_by, updated_at)
	VALUES (1, @chunk_size, @chunk_overlap, @updated_by, @updated_at)
	ON CONFLICT(id) DO UPDATE SET chunk_size = excluded.chunk_size, chunk_overlap = excluded.chunk_overlap, updated_by = excluded.updated_by, updated_at = excluded.updated_at
`;

// ベクトライザー選択(GUIからの上書き)。id=1固定のシングルトン行(チャンク分割設定と共有)で、
// NULLの間は環境変数(WEAVIATE_VECTORIZER)の既定値を使う
const SQL_SELECT_VECTORIZER_SETTING = `SELECT vectorizer, updated_by, updated_at FROM vector_search_settings WHERE id = 1`;
const SQL_UPSERT_VECTORIZER_SETTING = `
	INSERT INTO vector_search_settings (id, vectorizer, updated_by, updated_at)
	VALUES (1, @vectorizer, @updated_by, @updated_at)
	ON CONFLICT(id) DO UPDATE SET vectorizer = excluded.vectorizer, updated_by = excluded.updated_by, updated_at = excluded.updated_at
`;
// ベクトライザー切り替え時は、既存の索引付け済みベクトルが新しいベクトライザーとは
// 互換性が無くなる(Weaviate側のコレクション自体を削除するため)。アクティブな全文書の
// 索引状態を未処理へ戻し、「ベクトル索引」画面から「全件を再索引」を促す
const SQL_RESET_ALL_INDEX_STATUSES = `
	UPDATE documents SET vector_index_status = NULL, vector_index_error = NULL, vector_indexed_at = NULL WHERE deleted_at IS NULL
`;

const isEnabled = () => WEAVIATE_URL !== "";

/**
 * 現在有効なチャンク分割設定を返す。GUIから保存された値(vector_search_settings)があれば
 * それを優先し、無ければ環境変数(VECTOR_CHUNK_SIZE/VECTOR_CHUNK_OVERLAP)の既定値を使う
 */
const getChunkSettings = async () => {
	const row = await ds.get(SQL_SELECT_CHUNK_SETTINGS);
	return {
		chunkSize: row?.chunk_size ?? CHUNK_SIZE_DEFAULT,
		chunkOverlap: row?.chunk_overlap ?? CHUNK_OVERLAP_DEFAULT,
		isCustom: row?.chunk_size != null,
		updatedBy: row?.updated_by ?? null,
		updatedAt: row?.updated_at ?? null,
		defaultChunkSize: CHUNK_SIZE_DEFAULT,
		defaultChunkOverlap: CHUNK_OVERLAP_DEFAULT
	};
};

/**
 * チャンク分割設定をGUIから上書き保存する。新規に索引付けする文書からのみ反映され、
 * 既存の索引付け済み文書には遡って適用されない(呼び出し元で「全件を再索引」を促すこと)
 */
const updateChunkSettings = async ({chunkSize, chunkOverlap}, updatedBy) => {
	if (!Number.isInteger(chunkSize) || chunkSize < CHUNK_SIZE_MIN || chunkSize > CHUNK_SIZE_MAX) {
		throw new Error(`chunkSizeは${CHUNK_SIZE_MIN}〜${CHUNK_SIZE_MAX}の整数で指定してください`);
	}
	if (!Number.isInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize) {
		throw new Error("chunkOverlapは0以上かつchunkSize未満の整数で指定してください");
	}
	await ds.run(SQL_UPSERT_CHUNK_SETTINGS, {chunk_size: chunkSize, chunk_overlap: chunkOverlap, updated_by: updatedBy, updated_at: new Date().toISOString()});
	return getChunkSettings();
};

/**
 * チャンク分割設定を環境変数の既定値に戻す(GUIでの上書きを解除する)
 */
const resetChunkSettings = async () => {
	await ds.run(SQL_UPSERT_CHUNK_SETTINGS, {chunk_size: null, chunk_overlap: null, updated_by: null, updated_at: null});
	return getChunkSettings();
};

/**
 * 現在有効なベクトライザーの設定情報を返す。GUIから保存された値(vector_search_settings)が
 * あればそれを優先し、無ければ環境変数(WEAVIATE_VECTORIZER)の既定値を使う。
 * optionsには選択可能な全ベクトライザーとその設定済み状態(configured)を含める
 * (GUI側で未設定の選択肢を判別できるようにするため)
 */
const getVectorizerSetting = async () => {
	const row = await ds.get(SQL_SELECT_VECTORIZER_SETTING);
	const key = (row?.vectorizer != null && VECTORIZERS[row.vectorizer] != null) ? row.vectorizer : WEAVIATE_VECTORIZER_DEFAULT;
	return {
		vectorizer: key,
		label: VECTORIZERS[key]?.label ?? key,
		isCustom: row?.vectorizer != null,
		updatedBy: row?.updated_by ?? null,
		updatedAt: row?.updated_at ?? null,
		defaultVectorizer: WEAVIATE_VECTORIZER_DEFAULT,
		options: Object.entries(VECTORIZERS).map(([optionKey, v]) => ({key: optionKey, label: v.label, configured: isVectorizerConfigured(optionKey)}))
	};
};

let clientPromise = null;

const ensureCollection = async (weaviate, client) => {
	if (await client.collections.exists(COLLECTION_NAME)) {
		return;
	}
	await client.collections.create({
		name: COLLECTION_NAME,
		vectorizers: (await resolveVectorizer()).configure(weaviate),
		properties: [
			{name: "documentId", dataType: weaviate.dataType.TEXT, skipVectorization: true, indexFilterable: true},
			{name: "chunkIndex", dataType: weaviate.dataType.INT, skipVectorization: true},
			{name: "text", dataType: weaviate.dataType.TEXT}
		]
	});
	logger.info({collection: COLLECTION_NAME, vectorizer: (await getVectorizerSetting()).vectorizer}, "::ensureCollection: Weaviateコレクションを作成しました");
};

// Weaviateクライアントの初期化(初回呼び出し時のみ接続・コレクション確認を行い、以降は使い回す)。
// 接続に失敗した場合は次回呼び出し時に再試行できるようキャッシュを破棄する
const getClient = () => {
	if (clientPromise == null) {
		clientPromise = (async () => {
			const weaviate = await import("weaviate-client");
			const url = new URL(WEAVIATE_URL);
			const httpSecure = url.protocol === "https:";
			const client = await weaviate.connectToCustom({
				httpHost: url.hostname,
				httpPort: Number(url.port || (httpSecure ? 443 : 80)),
				httpSecure,
				grpcHost: url.hostname,
				grpcPort: WEAVIATE_GRPC_PORT,
				grpcSecure: httpSecure,
				headers: await buildConnectionHeaders(),
				skipInitChecks: true,
				// insert(埋め込み計算を伴う)は時間がかかるため、既定より長い上限にする
				timeout: {init: 30, query: 60, insert: VECTOR_INSERT_TIMEOUT_SECONDS}
			});
			await ensureCollection(weaviate, client);
			return client;
		})();
		clientPromise.catch((err) => {
			logger.error(err, "::getClient: Weaviateへの接続に失敗しました");
			clientPromise = null;
		});
	}
	return clientPromise;
};

/**
 * Weaviate側のDocumentChunkコレクションを削除し、キャッシュ済みの接続を破棄する。
 * ベクトライザー切り替え時に呼ぶ(異なるベクトライザーのベクトルは互換性が無いため、
 * 既存のコレクションを残したまま新しいベクトライザーを設定しても正しく動作しない)。
 * 次回のgetClient()呼び出し時に、新しい設定でコレクションが自動的に再作成される
 * (ensureCollection参照)。あわせてアクティブな全文書の索引状態を未処理へ戻す
 */
const recreateCollection = async () => {
	if (isEnabled()) {
		try {
			const client = await getClient();
			if (await client.collections.exists(COLLECTION_NAME)) {
				await client.collections.delete(COLLECTION_NAME);
			}
		} catch (err) {
			logger.error(err, "::recreateCollection: 既存コレクションの削除に失敗しました");
		} finally {
			clientPromise = null;
		}
	}
	await ds.run(SQL_RESET_ALL_INDEX_STATUSES);
	onStatusChange();
};

/**
 * ベクトライザーをGUIから切り替える(admin限定、呼び出し元のserver.jsでロールチェックする)。
 * 必要な環境変数(requiredEnv)が揃っていないベクトライザーへの切り替えは拒否する。
 * 切り替えに伴い、既存コレクションの削除・索引状態のリセットを行う(recreateCollection参照)ため、
 * 呼び出し元で「全件を再索引」を促すこと
 */
const updateVectorizerSetting = async (vectorizerKey, updatedBy) => {
	const vectorizer = VECTORIZERS[vectorizerKey];
	if (vectorizer == null) {
		throw new Error(`未知のvectorizerです: ${vectorizerKey}`);
	}
	if (!isVectorizerConfigured(vectorizerKey)) {
		throw new Error(`${vectorizer.label}は必要な環境変数(${vectorizer.requiredEnv.join(", ")})が設定されていないため切り替えられません`);
	}
	await ds.run(SQL_UPSERT_VECTORIZER_SETTING, {vectorizer: vectorizerKey, updated_by: updatedBy, updated_at: new Date().toISOString()});
	await recreateCollection();
	return getVectorizerSetting();
};

/**
 * ベクトライザーを環境変数の既定値に戻す(GUIでの上書きを解除する)。
 * 実際に切り替わる(現在の設定と既定値が異なる)場合のみコレクションを再作成する
 */
const resetVectorizerSetting = async () => {
	const before = await getVectorizerSetting();
	await ds.run(SQL_UPSERT_VECTORIZER_SETTING, {vectorizer: null, updated_by: null, updated_at: null});
	if (before.isCustom && before.vectorizer !== WEAVIATE_VECTORIZER_DEFAULT) {
		await recreateCollection();
	}
	return getVectorizerSetting();
};

// 本文を段落境界を優先しつつ約chunkSize文字ごとに分割する。段落自体がchunkSizeを
// 超える場合はchunkOverlap分重ねながら固定長で分割する。chunkSize/chunkOverlapを
// 省略した場合は現在有効な設定(getChunkSettings参照)を使う
const chunkText = async (text, chunkSize, chunkOverlap) => {
	if (chunkSize == null || chunkOverlap == null) {
		const settings = await getChunkSettings();
		chunkSize = chunkSize ?? settings.chunkSize;
		chunkOverlap = chunkOverlap ?? settings.chunkOverlap;
	}
	// Windows形式(CRLF)の改行だと\rが\nの間に挟まり/\n{2,}/にマッチしないため、
	// 段落境界を検出できず文書全体が1段落扱いになってしまう(実機で確認したバグ)。
	// 分割前に\r\nを正規化しておく
	const paragraphs = text.replace(/\r\n/g, "\n").split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter((paragraph) => paragraph !== "");
	const chunks = [];
	let current = "";

	const flush = () => {
		if (current.trim() !== "") {
			chunks.push(current.trim());
		}
		current = "";
	};

	for (const paragraph of paragraphs) {
		if (paragraph.length > chunkSize) {
			flush();
			for (let i = 0; i < paragraph.length; i += chunkSize - chunkOverlap) {
				chunks.push(paragraph.slice(i, i + chunkSize));
			}
			continue;
		}
		if (current !== "" && current.length + paragraph.length + 2 > chunkSize) {
			flush();
		}
		current = current === "" ? paragraph : `${current}\n\n${paragraph}`;
	}
	flush();

	return chunks;
};

const removeDocumentChunks = async (collection, documentId) => {
	await collection.data.deleteMany(collection.filter.byProperty("documentId").equal(documentId));
};

// 索引状態(processing/ok/error/未処理)が変化するたびにserver.js側へ通知するためのフック。
// server.js側でSSE配信(broadcastDocumentsChanged)を登録することで、「ベクトル索引」画面を
// 開いている全クライアントへバックグラウンド処理の開始・完了をリアルタイムに反映できる。
// 未登録(デフォルト)の場合は何もしない
let onStatusChange = () => {};
const setStatusChangeListener = (listener) => {
	onStatusChange = listener;
};

// 索引結果(処理中/成功/失敗)をdocuments.vector_index_status等へ記録する。記録自体の失敗は
// 索引処理の成否に影響させない(ログのみ)。DBへ記録するのは、プロセス再起動後も状態を
// 引き継ぐため、および複数クライアントから見えるようにするため(inFlightIndexingは
// プロセス内メモリのみで、再起動やSSE通知には使えない)
// datastore経由でasync化。SQLiteバックエンドでは ds.run が同期的に書き込みを完了するため、
// このrecordIndexResultをawaitせずに呼んでも、呼び出し側の同期処理が続く前にDBへは反映される
// (indexDocumentが'processing'を同期記録することに依存する下記の不変条件はSQLiteでは保たれる。
//  Postgres対応時は、この同期前提が崩れるため呼び出し順序の見直しが必要)
const recordIndexResult = async (documentId, status, error) => {
	try {
		await ds.run(SQL_UPDATE_VECTOR_INDEX_STATUS, {id: documentId, status, error, indexed_at: status === "ok" ? new Date().toISOString() : null});
	} catch (err) {
		logger.error({err, documentId}, "::recordIndexResult");
	}
	onStatusChange();
};

// indexDocument/removeDocumentは呼び出し元(server.js)からawaitせずバックグラウンドで
// 実行される(埋め込み計算に数秒かかるため、アップロード/削除APIの応答をブロックしないよう
// fire-and-forgetで呼ばれる)。同一文書IDに対する操作(アップロード直後の削除、削除直後の
// 復元等)が入れ替わって実行されると、Weaviate側に古い/削除済みのはずのチャンクが
// 残ってしまう恐れがあるため、文書IDごとに前の操作の完了を待ってから次を実行するよう
// 直列化する(異なる文書ID同士は並行実行されるため、一括バックフィル等の速度には影響しない)
const pendingByDocument = new Map();
const runSerialized = (documentId, task) => {
	const previous = pendingByDocument.get(documentId) || Promise.resolve();
	const next = previous.then(task, task);
	pendingByDocument.set(documentId, next);
	next.finally(() => {
		if (pendingByDocument.get(documentId) === next) {
			pendingByDocument.delete(documentId);
		}
	});
	return next;
};

// 埋め込み計算(t2v-transformers等の推論サーバー呼び出し)は文書1件だけでもCPUを使い切る
// 重い処理であるため(実機ではCPU使用率がピーク400%超に達することを確認済み)、文書ごとの
// 直列化(runSerialized)とは別に、埋め込みを伴う処理全体をグローバルに1件ずつ実行する。
// これが無いと、複数文書の連続アップロード時にindexDocumentが並行に走ってしまい、推論サーバーに
// リクエストが殺到してWeaviate側の90秒タイムアウトに達し、索引付けが軒並み失敗する(実機で確認済み)
let embeddingQueueTail = Promise.resolve();
const runEmbeddingExclusive = (task) => {
	const result = embeddingQueueTail.then(task, task);
	embeddingQueueTail = result.then(() => {}, () => {});
	return result;
};

// 索引付け中の文書に対して、アップロード直後のバックグラウンド処理と手動の再実行が
// ほぼ同時に呼ばれるなど、同一文書への重複リクエストが発生し得る(vector_index_status='processing'は
// UI上での視認性のためのものであり、それを見た利用者が再実行するのを完全に防ぐことはできない。
// 複数ブラウザタブや、SSE通知が届く前の連打などもあり得る)。indexDocumentは常に現在の
// content_textを元に全チャンクを作り直すため、進行中の索引付けと同じ内容を二重に処理しても
// 結果は変わらず無駄になるだけである。そのため、既に進行中の索引付けがあればそれに合流し
// (新たな処理は開始せず、同じ結果を待つだけにする)、推論サーバーへの負荷と待ち時間を増やさないようにする
const inFlightIndexing = new Map();

/**
 * 指定文書のチャンクを登録し直す(既存チャンクは一旦全削除してから再登録する)。
 * 成功/失敗をdocuments.vector_index_status等へ記録し、「失敗した文書の再実行」画面から
 * 状態を確認できるようにする。Weaviate未設定時は何もしない(状態も更新しない)。
 * エラー時も例外は投げず、呼び出し元(アップロード/復元処理)を失敗させない
 */
const indexDocument = (documentId, contentText) => {
	if (!isEnabled()) {
		return Promise.resolve();
	}
	if (contentText == null || contentText.trim() === "") {
		// 索引対象の本文が無い(画像等)。エラーではないのでok扱いにする
		recordIndexResult(documentId, "ok", null);
		return Promise.resolve();
	}
	const inFlight = inFlightIndexing.get(documentId);
	if (inFlight != null) {
		return inFlight;
	}
	// 実際の埋め込み計算(runEmbeddingExclusiveの順番待ちを含む)を始める前に、同期的に
	// 'processing'を記録する。こうすることで、呼び出し元(server.js)がこの直後に行う
	// SSE通知(documents-changed)の時点で、DBには既に'processing'が反映されている
	recordIndexResult(documentId, "processing", null);
	const promise = runSerialized(documentId, () => runEmbeddingExclusive(async () => {
		try {
			const client = await getClient();
			const collection = client.collections.use(COLLECTION_NAME);
			await removeDocumentChunks(collection, documentId);
			const chunks = await chunkText(contentText);
			// 1リクエストあたりの埋め込み計算量を抑えるため、小分けにして登録する
			// (全チャンクを一度に送ると、大きな文書ではWeaviate側のタイムアウトに達する)
			for (let offset = 0; offset < chunks.length; offset += VECTOR_INSERT_BATCH_SIZE) {
				const batch = chunks.slice(offset, offset + VECTOR_INSERT_BATCH_SIZE);
				await collection.data.insertMany(batch.map((text, indexInBatch) => ({
					documentId,
					chunkIndex: offset + indexInBatch,
					text
				})));
			}
			await recordIndexResult(documentId, "ok", null);
		} catch (err) {
			logger.error({err, documentId}, "::indexDocument");
			await recordIndexResult(documentId, "error", String(err?.message || err));
		}
	}));
	inFlightIndexing.set(documentId, promise);
	promise.finally(() => {
		if (inFlightIndexing.get(documentId) === promise) {
			inFlightIndexing.delete(documentId);
		}
	});
	return promise;
};

/**
 * 指定文書のチャンクを削除する(論理削除時に呼ぶ。ベストエフォート)。索引状態も未処理に戻す
 */
const removeDocument = (documentId) => {
	if (!isEnabled()) {
		return Promise.resolve();
	}
	return runSerialized(documentId, async () => {
		try {
			const client = await getClient();
			const collection = client.collections.use(COLLECTION_NAME);
			await removeDocumentChunks(collection, documentId);
			await recordIndexResult(documentId, null, null);
		} catch (err) {
			logger.error({err, documentId}, "::removeDocument");
		}
	});
};

/**
 * 意味検索。文書IDごとに最もスコアの良いチャンク1件(ベクトル距離が小さいほど近い)へ
 * 集約して返す。Weaviate未設定時はnull(呼び出し元で503を返すため)、エラー時は空配列を返す
 */
const search = async (query, limit) => {
	if (!isEnabled()) {
		return null;
	}
	try {
		const client = await getClient();
		const collection = client.collections.use(COLLECTION_NAME);
		// 同一文書の複数チャンクがヒットする分を見込んで多めに取得し、文書単位に集約後にlimit件へ絞る
		const result = await collection.query.nearText(query, {
			limit: limit * 3,
			returnMetadata: ["distance"]
		});

		const bestByDocument = new Map();
		for (const obj of result.objects) {
			const documentId = obj.properties.documentId;
			const distance = obj.metadata?.distance ?? Number.POSITIVE_INFINITY;
			const existing = bestByDocument.get(documentId);
			if (existing == null || distance < existing.distance) {
				bestByDocument.set(documentId, {documentId, distance, snippet: obj.properties.text});
			}
		}
		const sorted = [...bestByDocument.values()].sort((a, b) => a.distance - b.distance);
		return sorted.slice(0, limit);
	} catch (err) {
		logger.error({err, query}, "::search");
		return [];
	}
};

// Weaviate側に既にチャンクが存在する文書IDの一覧を取得する(バックフィル時に、既に索引済みの
// 文書を除外するために使う。vectorを含まないプロパティのみ取得するため軽量)
const getIndexedDocumentIds = async () => {
	const client = await getClient();
	const collection = client.collections.use(COLLECTION_NAME);
	const ids = new Set();
	for await (const obj of collection.iterator({returnProperties: ["documentId"]})) {
		ids.add(obj.properties.documentId);
	}
	return ids;
};

// ---- 「未処理」の文書を順に索引付けする ----
// 「全件を再索引」・起動時の差分の取り込み・「失敗・未処理を再実行」は、どれも対象を先に「未処理」(NULL)にしてから、
// 未処理の文書をサーバーが上から順に処理する。こうしておくと、
//  - 「ベクトル索引」画面に、残りの対象が全部並ぶ(処理が進むと「成功」に変わる)
//  - ブラウザを閉じても続く。途中で再起動しても、起動時に未処理の文書から続きを処理する
//    (処理中だった文書は recoverStaleProcessing が未処理へ戻すので、半端に入ったチャンクも作り直される)
// 失敗(error)した文書は自動では繰り返さない(壊れた文書で起動のたびに失敗し続けないよう、人が再実行する)。
// 並びは画面と同じ(entry_file 順)にし、画面の上から順に片付くようにする
const SQL_SELECT_PENDING_DOCUMENT_IDS = `
	SELECT id FROM documents WHERE deleted_at IS NULL AND vector_index_status IS NULL ORDER BY entry_file
`;
const SQL_SELECT_PENDING_DOCUMENT_FOR_INDEXING = `
	SELECT d.id, c.content_text
	FROM documents d LEFT JOIN document_contents c ON c.document_id = d.id
	WHERE d.id = ? AND d.deleted_at IS NULL AND d.vector_index_status IS NULL
`;
// 起動時: Weaviate に 1 つもチャンクが無いのに「成功」になっている文書(Weaviate を空にした等)を未処理へ戻す。
// 本文の無い文書(画像等)はチャンクを作らないので対象にしない。最終成功の日時は残す
const SQL_SELECT_INDEXED_CANDIDATES = `
	SELECT d.id
	FROM documents d JOIN document_contents c ON c.document_id = d.id
	WHERE d.deleted_at IS NULL AND d.vector_index_status = 'ok' AND c.content_text IS NOT NULL AND TRIM(c.content_text) <> ''
`;
const SQL_MARK_PENDING = `
	UPDATE documents SET vector_index_status = NULL, vector_index_error = NULL WHERE id = ? AND deleted_at IS NULL
`;
// 「全件を再索引」: 処理中の文書は、いま作り直している最中なので触らない(終われば成功/失敗になる)
const SQL_MARK_ALL_PENDING = `
	UPDATE documents SET vector_index_status = NULL, vector_index_error = NULL
	WHERE deleted_at IS NULL AND (vector_index_status IS NULL OR vector_index_status <> 'processing')
`;
// 「失敗・未処理を再実行」: 失敗を未処理へ戻す(もとから未処理のものはそのまま)
const SQL_MARK_FAILED_PENDING = `
	UPDATE documents SET vector_index_status = NULL, vector_index_error = NULL WHERE deleted_at IS NULL AND vector_index_status = 'error'
`;
const SQL_COUNT_PENDING = `
	SELECT COUNT(*) AS count FROM documents WHERE deleted_at IS NULL AND vector_index_status IS NULL
`;

// 未処理の文書を処理する係は 1 つだけにする(2 つ走ると同じ文書を取り合う)。
// 走っている間に呼ばれたら、今の一巡が終わったあともう一巡する(その間に未処理へ戻された文書を拾う)
let pendingWorker = null;
let pendingRerun = false;
const processPendingDocuments = () => {
	if (!isEnabled()) {
		return Promise.resolve();
	}
	if (pendingWorker != null) {
		pendingRerun = true;
		return pendingWorker;
	}
	pendingWorker = (async () => {
		try {
			do {
				pendingRerun = false;
				const ids = (await ds.all(SQL_SELECT_PENDING_DOCUMENT_IDS)).map((row) => row.id);
				if (ids.length === 0) {
					continue;
				}
				logger.info({count: ids.length}, "::processPendingDocuments: 未処理の文書を順に索引付けします");
				for (const id of ids) {
					// 待っている間に、アップロード直後の索引付けや個別の再実行で片付いた・アーカイブされた文書は飛ばす
					const row = await ds.get(SQL_SELECT_PENDING_DOCUMENT_FOR_INDEXING, [id]);
					if (row != null) {
						await indexDocument(row.id, row.content_text);
					}
				}
				logger.info({count: ids.length}, "::processPendingDocuments: 一巡しました");
			} while (pendingRerun);
		} catch (err) {
			logger.error(err, "::processPendingDocuments");
		} finally {
			pendingWorker = null;
		}
	})();
	return pendingWorker;
};

const countPending = async () => Number((await ds.get(SQL_COUNT_PENDING))?.count ?? 0);

/**
 * サーバー起動時に呼ぶ(recoverStaleProcessing の後)。Weaviate にチャンクが 1 つも無いのに「成功」の文書
 * (このベクトル検索を入れる前からある文書・Weaviate のデータを空にした場合)を未処理へ戻し、
 * 未処理の文書を順に索引付けする。サーバーの起動を止めないよう、呼び出し元では await しない
 */
const resumePendingIndexing = async () => {
	if (!isEnabled()) {
		return;
	}
	try {
		const indexedIds = await getIndexedDocumentIds();
		const missing = (await ds.all(SQL_SELECT_INDEXED_CANDIDATES)).filter((row) => !indexedIds.has(row.id));
		for (const row of missing) {
			await ds.run(SQL_MARK_PENDING, [row.id]);
		}
		if (missing.length > 0) {
			logger.info({count: missing.length}, "::resumePendingIndexing: Weaviate に無い文書を未処理に戻しました");
			onStatusChange();
		}
	} catch (err) {
		// Weaviate に届かなくても、もとから未処理の文書は処理しに行く(届かなければ、その文書が失敗になるだけ)
		logger.error(err, "::resumePendingIndexing");
	}
	await processPendingDocuments();
};

/**
 * 「全件を再索引」。アクティブな全文書を未処理へ戻し、順に索引付けする(待たずに返る)。
 * 戻り値は、未処理になった件数(画面に出す)
 */
const queueReindexAll = async () => {
	await ds.run(SQL_MARK_ALL_PENDING);
	onStatusChange();
	processPendingDocuments();
	return countPending();
};

/**
 * 「失敗・未処理を再実行」。失敗した文書を未処理へ戻し、未処理の文書を順に索引付けする(待たずに返る)。
 * 戻り値は、未処理になった件数
 */
const queueRetryFailed = async () => {
	await ds.run(SQL_MARK_FAILED_PENDING);
	onStatusChange();
	processPendingDocuments();
	return countPending();
};

/**
 * アクティブな全文書の索引状態(status: null=未処理 / 'processing'=バックグラウンド処理中 /
 * 'ok' / 'error')を返す。「ベクトル索引」画面(index.html)から呼ばれる。失敗した文書の
 * 再実行だけでなく、チャンク分割方法や埋め込みモデルを変更した際に成功済みの文書も含めて
 * 再索引したいケースに対応するため、'ok'の文書も返す
 */
const listIndexStatuses = async () => (await ds.all(SQL_SELECT_ALL_DOCUMENT_STATUSES)).map((row) => ({
	id: row.id,
	entryFile: row.entry_file,
	status: row.vector_index_status,
	error: row.vector_index_error,
	indexedAt: row.vector_indexed_at
}));

/**
 * 指定文書を再度索引付けする(失敗した文書の再実行用)。対象が存在しない/
 * 既にアーカイブ済みの場合はnullを返す
 */
const retryDocument = async (documentId) => {
	const row = await ds.get(SQL_SELECT_DOCUMENT_FOR_INDEXING, [documentId]);
	if (row == null) {
		return null;
	}
	await indexDocument(row.id, row.content_text);
	const statusRow = await ds.get(SQL_SELECT_VECTOR_INDEX_STATUS, [documentId]);
	return {
		id: documentId,
		status: statusRow?.vector_index_status ?? null,
		error: statusRow?.vector_index_error ?? null,
		indexedAt: statusRow?.vector_indexed_at ?? null
	};
};

/**
 * サーバー起動時に呼ぶ。前回の起動時に'processing'のまま残っている文書(強制終了等で
 * プロセス内キューの情報が失われたもの)を「未処理」に戻し、次回の索引付け/バックフィルで
 * 再処理されるようにする。Weaviate未設定時は何もしない
 */
const recoverStaleProcessing = async () => {
	if (!isEnabled()) {
		return;
	}
	try {
		const result = await ds.run(SQL_RESET_STALE_PROCESSING_STATUS);
		if (result.changes > 0) {
			logger.warn({count: result.changes}, "::recoverStaleProcessing: 前回起動時に処理中のまま残っていた文書を未処理に戻しました");
		}
	} catch (err) {
		logger.error(err, "::recoverStaleProcessing");
	}
};

module.exports = {
	isEnabled, indexDocument, removeDocument, search, chunkText, listIndexStatuses, retryDocument,
	resumePendingIndexing, queueReindexAll, queueRetryFailed, processPendingDocuments,
	getChunkSettings, updateChunkSettings, resetChunkSettings, setStatusChangeListener, recoverStaleProcessing,
	getVectorizerSetting, updateVectorizerSetting, resetVectorizerSetting
};

# 録音(mp3/mp4)から自動でリサーチを作る

商談・対面インタビューをiPhone等で録音した音声/動画を silo にアップロードすると、
自前ホスティングのWhisperで書き起こし、Claude Haikuでタイトル・概要を付けて、
新規リサーチとして自動登録する機能です。

## 設計方針

- **生の音声は残さない**。`research-audio` バケットは一時置き場で、書き起こし完了後に削除する。
  DB/Storageの容量が録音本数に比例して増え続けないようにするため。
- **書き起こしは自前ホスティングのWhisper**(`faster-whisper`, `large-v3`, int8量子化)で行い、
  OpenAI等の有料ASR APIは使わない。1分あたりの課金は発生せず、コストはCloud Runの実行時間(CPU秒)のみ。
- **Claudeのトークン消費はタイトル・概要の要約1回だけ**に絞る。全文の構造化(ファクト抽出等)はこの機能の範囲外。
- 処理は重いため Cloud Run **Jobs**(サービスではなくバッチ実行)として切り出し、
  Next.js(Vercel)側の実行時間制限に縛られないようにしている。

## 全体の流れ

1. ユーザーが silo のリサーチ一覧で「録音から作成」→ファイルを選択
2. ブラウザから `research-audio` バケットへ直接アップロード(`src/lib/audio.ts`)。
   Supabase Free プランの 1 ファイル上限(50MB)に収まるよう、45MB を超えるファイルは `.part000` 〜 に分割して上げ、ワーカーが結合する
   (起動に失敗したら、上げた音声を消して `cancel_media_job` で job を閉じる)
3. `media_job` レコードを作成し、`/api/research-audio/process` を呼ぶ
4. そのAPIルートが Cloud Run Jobs の実行を起動して即座に202を返す
5. Cloud Run上の `worker/process.py` が:
   - 音声をダウンロード → ffmpegでmono/16kHz wavに変換
   - faster-whisperで書き起こし(`initial_prompt` に固有名詞リストを渡して誤認識を減らす)
   - Claude Haikuでタイトル・対象者・概要を生成
   - `admin_create_research_from_job` で新規リサーチを作成、議事録を暗号化保存
   - `research-audio` から生音声を削除
6. クライアントは `media_job` を10秒おきにポーリングし、完了したらリサーチ画面へ遷移する

## 必要な環境変数

| 変数 | 用途 |
|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | ワーカーがRLSを越えて `media_job`/`research_file` を更新するため(importスクリプトと共用可) |
| `ANTHROPIC_API_KEY` | Haikuでの要約生成用 |
| `GCP_SERVICE_ACCOUNT_KEY` | Next.js側からCloud Run Jobsを起動するためのサービスアカウント鍵(JSON文字列) |
| `GCP_PROJECT_ID` / `CLOUD_RUN_REGION` / `CLOUD_RUN_JOB_NAME` | 起動先のCloud Run Jobを特定するため |
| `ANTHROPIC_WORKSPACE_ID`(任意) | ワークスペースに紐づかない API キーを使うときの送信先ワークスペース ID（`deploy.sh` の既定は Default） |
| `ASR_GLOSSARY`(任意) | 書き起こし精度を上げるための固有名詞リスト(人物名・会社名など) |

サービスアカウントには `roles/run.invoker` を付与してください。

## デプロイ(Cloud Run Jobs)

Cloud Shell で `worker/` を置いて `bash deploy.sh` を実行すれば、以下（シークレット・サービスアカウント・ビルド・Job 作成・Vercel 用の鍵）をまとめて行います。手で行う場合の目安は次のとおりです。

```bash
cd worker
gcloud builds submit --tag asia-northeast1-docker.pkg.dev/$GCP_PROJECT_ID/silo/whisper-worker

gcloud run jobs deploy silo-whisper-worker \
  --image asia-northeast1-docker.pkg.dev/$GCP_PROJECT_ID/silo/whisper-worker \
  --region asia-northeast1 \
  --memory 4Gi --cpu 4 \
  --max-retries 1 \
  --task-timeout 3600 \
  --set-env-vars SUPABASE_URL=...,SUPABASE_SERVICE_ROLE_KEY=...,ANTHROPIC_API_KEY=...,ASR_GLOSSARY="..."
```

メモリ/CPUは `large-v3` をCPUで動かす前提の目安です。処理時間重視なら増やし、
コスト重視なら `medium` モデルに切り替えてください(`Dockerfile` の `WHISPER_MODEL` ビルド引数)。

## 運用メモ

- 放置された`queued`/処理中のまま終わらない `media_job` は、日次cron等から
  `select admin_cleanup_stale_jobs();` を呼んで `error` にしてください(Supabaseの `pg_cron` 推奨)。
- 失敗した job の生音声は自動削除されません(再試行・デバッグのため)。`admin_cleanup_stale_jobs`
  はDBレコードを `error` にするだけなので、ストレージ側のゴミを掃除する別バッチが必要であれば追加してください。
- コスト目安(60分の録音1件あたり): ASR $0(自前ホスティング) + Cloud Run実行時間 数十円程度
  + Haiku要約 数円〜十数円程度。ストレージは処理後削除のため恒常増加なし。

## 今回は対象外にしたこと

- silo の「リサーチ→ファクト→インサイト」抽出パイプラインへの自動投入(MCP経由のClaudeに
  `propose_facts`/`propose_insights` を別途依頼する運用を想定)
- 話者分離(発言者ラベルは付与しない)
- リアルタイム(会議中)の文字起こし

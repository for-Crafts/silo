#!/usr/bin/env bash
# silo-whisper-worker を Cloud Run Jobs にデプロイする（Cloud Shell で実行する想定）。
#   1. Artifact Registry / Secret Manager / 実行用サービスアカウントを用意
#   2. Cloud Build でイメージをビルド（Whisper large-v3 を焼き込むので 15〜30 分かかる）
#   3. Cloud Run Job を作成・更新
#   4. Vercel から Job を起動するためのサービスアカウントと鍵（~/silo-vercel-invoker-key.json）を作る
# 秘密の値（Supabase service_role key / Anthropic API key）は実行中に入力を求める。画面には表示されない。
# 何度実行しても、既にあるものは作り直さない（イメージのビルドと Job の更新だけはやり直す）。
set -euo pipefail

PROJECT="${GCP_PROJECT_ID:-quote-forcrafts}"
REGION="${CLOUD_RUN_REGION:-asia-northeast1}"
JOB="${CLOUD_RUN_JOB_NAME:-silo-whisper-worker}"
REPO=silo
IMAGE="$REGION-docker.pkg.dev/$PROJECT/$REPO/whisper-worker"
SUPABASE_URL="${SUPABASE_URL:-https://mwjowbvdekfkiwgpwxtg.supabase.co}"
# ワークスペースに紐づかない Anthropic API キーを使う場合の送信先（for Crafts の Default ワークスペース）
ANTHROPIC_WORKSPACE_ID="${ANTHROPIC_WORKSPACE_ID:-wrkspc_019iRXK5zHSAyM97LzMNi4Kb}"
RUN_SA="silo-whisper-worker@$PROJECT.iam.gserviceaccount.com"
INVOKER_SA="silo-vercel-invoker@$PROJECT.iam.gserviceaccount.com"
KEY_FILE="$HOME/silo-vercel-invoker-key.json"

cd "$(dirname "$0")"
gcloud config set project "$PROJECT" >/dev/null

echo "== 1/4 準備（Artifact Registry・シークレット・サービスアカウント）"
gcloud artifacts repositories describe "$REPO" --location="$REGION" >/dev/null 2>&1 \
  || gcloud artifacts repositories create "$REPO" --repository-format=docker --location="$REGION"

ensure_secret() {
  local name=$1 label=$2 value
  if ! gcloud secrets describe "$name" >/dev/null 2>&1; then
    read -rsp "$label を貼り付けて Enter（表示されません）: " value; echo
    [ -n "$value" ] || { echo "$label が空です" >&2; exit 1; }
    printf %s "$value" | gcloud secrets create "$name" --data-file=- --replication-policy=automatic >/dev/null
    echo "  シークレット $name を作成しました"
  fi
}
ensure_secret silo-supabase-service-role-key SUPABASE_SERVICE_ROLE_KEY
ensure_secret silo-anthropic-api-key ANTHROPIC_API_KEY

gcloud iam service-accounts describe "$RUN_SA" >/dev/null 2>&1 \
  || gcloud iam service-accounts create silo-whisper-worker --display-name="silo whisper worker (Cloud Run Job)"
for s in silo-supabase-service-role-key silo-anthropic-api-key; do
  gcloud secrets add-iam-policy-binding "$s" --member="serviceAccount:$RUN_SA" \
    --role=roles/secretmanager.secretAccessor >/dev/null
done

echo "== 2/4 イメージのビルド（15〜30 分）"
gcloud builds submit . --tag "$IMAGE" --timeout=3600s --machine-type=e2-highcpu-8

echo "== 3/4 Cloud Run Job の作成・更新"
gcloud run jobs deploy "$JOB" \
  --image "$IMAGE" --region "$REGION" \
  --memory 8Gi --cpu 4 --max-retries 0 --task-timeout 3600 \
  --service-account "$RUN_SA" \
  --set-env-vars "SUPABASE_URL=$SUPABASE_URL,ANTHROPIC_WORKSPACE_ID=$ANTHROPIC_WORKSPACE_ID" \
  --set-secrets "SUPABASE_SERVICE_ROLE_KEY=silo-supabase-service-role-key:latest,ANTHROPIC_API_KEY=silo-anthropic-api-key:latest"

echo "== 4/4 Vercel から起動するためのサービスアカウント"
gcloud iam service-accounts describe "$INVOKER_SA" >/dev/null 2>&1 \
  || gcloud iam service-accounts create silo-vercel-invoker --display-name="silo (Vercel) -> Cloud Run Job invoker"
# 引数(job_id)を渡して実行するには run.jobs.runWithOverrides が要る。この Job に限って付与する
gcloud run jobs add-iam-policy-binding "$JOB" --region "$REGION" \
  --member="serviceAccount:$INVOKER_SA" --role=roles/run.developer >/dev/null
if [ ! -f "$KEY_FILE" ]; then
  gcloud iam service-accounts keys create "$KEY_FILE" --iam-account="$INVOKER_SA"
fi

echo
echo "完了しました。"
echo "  Vercel に設定する値: GCP_PROJECT_ID=$PROJECT  CLOUD_RUN_REGION=$REGION  CLOUD_RUN_JOB_NAME=$JOB"
echo "  GCP_SERVICE_ACCOUNT_KEY には $KEY_FILE の中身を貼り付けてください（Cloud Shell のメニュー → ダウンロード）"

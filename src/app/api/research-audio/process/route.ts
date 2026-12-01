import { createClient } from "@/lib/supabase/server";

/**
 * 音声アップロード完了後にクライアントから呼ばれる。
 * Cloud Run Jobs の実行を起動するだけで、重い処理(ダウンロード・ffmpeg・書き起こし)は
 * このAPIルート自体では行わない(Vercelの実行時間制限に縛られないようにするため)。
 */
export async function POST(req: Request) {
  const { job_id } = (await req.json()) as { job_id?: string };
  if (!job_id) return Response.json({ error: "job_id is required" }, { status: 400 });

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "ログインが必要です" }, { status: 401 });

  // RLS(media_job_member_select)が効くので、他workspaceのjobは見えない=なりすまし起動を防げる
  const { data: job, error } = await supabase
    .from("media_job")
    .select("id, workspace_id, status")
    .eq("id", job_id)
    .maybeSingle();
  if (error || !job) return Response.json({ error: "jobが見つかりません" }, { status: 404 });
  if (job.status !== "queued") {
    return Response.json({ status: "already_started" }, { status: 202 });
  }

  const projectId = process.env.GCP_PROJECT_ID;
  const region = process.env.CLOUD_RUN_REGION || "asia-northeast1";
  const jobName = process.env.CLOUD_RUN_JOB_NAME || "silo-whisper-worker";
  if (!projectId || !process.env.GCP_SERVICE_ACCOUNT_KEY) {
    return Response.json(
      { error: "書き起こしサーバーが未設定です（GCP_PROJECT_ID / GCP_SERVICE_ACCOUNT_KEY）" },
      { status: 503 }
    );
  }

  let accessToken: string;
  try {
    accessToken = await getGcpAccessToken();
  } catch (e) {
    return Response.json({ error: `GCP の認証に失敗しました: ${e instanceof Error ? e.message : String(e)}` }, { status: 502 });
  }

  const execRes = await fetch(
    `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/jobs/${jobName}:run`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        overrides: {
          containerOverrides: [{ args: [job_id] }],
        },
      }),
    }
  );
  if (!execRes.ok) {
    const text = await execRes.text();
    return Response.json({ error: `Cloud Runの起動に失敗しました (${execRes.status}): ${text.slice(0, 300)}` }, { status: 502 });
  }

  return Response.json({ status: "accepted" }, { status: 202 });
}

/**
 * GCPのサービスアカウント鍵(JSON)からアクセストークンを取得する。
 * Vercel環境ではADC(Application Default Credentials)が使えないため、
 * サービスアカウントキーのJSONを GCP_SERVICE_ACCOUNT_KEY に丸ごと保存して読む方式にしている。
 * 既に別の用途(GAS連携など)でGCP認証を共通化している場合は、そのヘルパーに置き換えてください。
 */
async function getGcpAccessToken(): Promise<string> {
  const raw = process.env.GCP_SERVICE_ACCOUNT_KEY;
  if (!raw) throw new Error("GCP_SERVICE_ACCOUNT_KEY が設定されていません");
  const { GoogleAuth } = await import("google-auth-library");
  const auth = new GoogleAuth({
    credentials: JSON.parse(raw),
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
  });
  const client = await auth.getClient();
  const token = await client.getAccessToken();
  if (!token.token) throw new Error("GCPアクセストークンの取得に失敗しました");
  return token.token;
}

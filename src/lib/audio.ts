"use client";

import { createClient } from "@/lib/supabase/client";

export const AUDIO_BUCKET = "research-audio";

const ALLOWED_EXT = new Set(["mp3", "mp4", "m4a", "wav", "webm", "mov"]);

function extOf(file: File): string {
  const fromName = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (ALLOWED_EXT.has(fromName)) return fromName;
  // 拡張子が無い/不明なファイル名(iPhoneのボイスメモ共有など)は MIME から推測する
  if (file.type.includes("mp4") || file.type.includes("m4a")) return "m4a";
  if (file.type.includes("mpeg") || file.type.includes("mp3")) return "mp3";
  if (file.type.includes("wav")) return "wav";
  return "bin";
}

/**
 * 録音ファイルを research-audio バケットへ直接アップロードし、
 * media_job(進捗追跡レコード)を作成する。
 * 本体のダウンロード・ffmpeg変換・書き起こし・リサーチ作成はすべてワーカー(Cloud Run)側で行う。
 */
export async function uploadAudioForTranscription(
  file: File,
  target: { workspaceId: string; userId: string }
): Promise<{ jobId: string; path: string }> {
  const supabase = createClient();
  const ext = extOf(file);
  const path = `${target.workspaceId}/_pending/${crypto.randomUUID()}.${ext}`;

  const { error: uploadError } = await supabase.storage
    .from(AUDIO_BUCKET)
    .upload(path, file, { contentType: file.type || "application/octet-stream", upsert: false });
  if (uploadError) throw uploadError;

  const { data: job, error: jobError } = await supabase
    .from("media_job")
    .insert({
      workspace_id: target.workspaceId,
      storage_path: path,
      original_filename: file.name,
      created_by: target.userId,
    })
    .select("id")
    .single();
  if (jobError || !job) {
    // jobの作成に失敗したら、置きっぱなしの音声を残さない
    await supabase.storage.from(AUDIO_BUCKET).remove([path]);
    throw jobError ?? new Error("media_jobの作成に失敗しました");
  }

  // Cloud Runワーカーの起動はサーバ側(APIルート)に任せる。
  // クライアントからGoogle Cloudの認証情報には触れない。
  const res = await fetch("/api/research-audio/process", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ job_id: job.id }),
  });
  if (!res.ok) throw new Error("書き起こし処理の開始に失敗しました");

  return { jobId: job.id, path };
}

export type MediaJobStatus = {
  id: string;
  status: "queued" | "processing" | "transcribing" | "summarizing" | "done" | "error";
  research_id: string | null;
  error_message: string | null;
};

/** media_job を1件ポーリングする(RLSにより自分のworkspaceの分だけ読める)。 */
export async function pollMediaJob(jobId: string): Promise<MediaJobStatus | null> {
  const { data } = await createClient()
    .from("media_job")
    .select("id, status, research_id, error_message")
    .eq("id", jobId)
    .maybeSingle();
  return data as MediaJobStatus | null;
}

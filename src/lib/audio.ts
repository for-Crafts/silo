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

/** Supabase Free プランの 1 ファイル上限(50MB)より小さく分割する */
const PART_SIZE = 45 * 1024 * 1024;
/** バケット側の上限と同じ(分割数 200 × 45MB ≒ 9GB) */
const MAX_PARTS = 200;

export function partPath(base: string, index: number) {
  return `${base}.part${String(index).padStart(3, "0")}`;
}

/**
 * 録音ファイルを research-audio バケットへ直接アップロードし、
 * media_job(進捗追跡レコード)を作成して書き起こしを起動する。
 * 45MB を超えるファイルは分割して上げ、ワーカー(Cloud Run)側で結合する。
 * 途中で失敗したら、上げた音声を消し、job を error にして閉じる(置きっぱなしにしない)。
 */
export async function uploadAudioForTranscription(
  file: File,
  target: { workspaceId: string; userId: string },
  onProgress?: (done: number, total: number) => void
): Promise<{ jobId: string; path: string }> {
  const supabase = createClient();
  const ext = extOf(file);
  const base = `${target.workspaceId}/_pending/${crypto.randomUUID()}.${ext}`;
  const partCount = Math.max(1, Math.ceil(file.size / PART_SIZE));
  if (partCount > MAX_PARTS) throw new Error("ファイルが大きすぎます（約 9GB まで）");
  const paths = partCount === 1 ? [base] : Array.from({ length: partCount }, (_, i) => partPath(base, i));
  const contentType = file.type || "application/octet-stream";

  const uploaded: string[] = [];
  const cleanupAudio = async () => {
    if (uploaded.length) await supabase.storage.from(AUDIO_BUCKET).remove(uploaded);
  };

  try {
    for (let i = 0; i < paths.length; i++) {
      const blob = partCount === 1 ? file : file.slice(i * PART_SIZE, (i + 1) * PART_SIZE);
      const { error } = await supabase.storage.from(AUDIO_BUCKET).upload(paths[i], blob, { contentType, upsert: false });
      if (error) throw new Error(`アップロードに失敗しました: ${error.message}`);
      uploaded.push(paths[i]);
      onProgress?.(i + 1, paths.length);
    }
  } catch (e) {
    await cleanupAudio();
    throw e;
  }

  const { data: job, error: jobError } = await supabase
    .from("media_job")
    .insert({
      workspace_id: target.workspaceId,
      storage_path: base,
      part_count: partCount,
      original_filename: file.name,
      created_by: target.userId,
    })
    .select("id")
    .single();
  if (jobError || !job) {
    await cleanupAudio();
    throw new Error(`処理の登録に失敗しました: ${jobError?.message ?? "不明なエラー"}`);
  }

  // Cloud Runワーカーの起動はサーバ側(APIルート)に任せる。
  // クライアントからGoogle Cloudの認証情報には触れない。
  let startError: string | null = null;
  try {
    const res = await fetch("/api/research-audio/process", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ job_id: job.id }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      startError = body?.error ?? `HTTP ${res.status}`;
    }
  } catch (e) {
    startError = e instanceof Error ? e.message : String(e);
  }
  if (startError) {
    await Promise.all([cleanupAudio(), supabase.rpc("cancel_media_job", { p_job_id: job.id, p_reason: startError })]);
    throw new Error(`書き起こし処理を開始できませんでした: ${startError}`);
  }

  return { jobId: job.id, path: base };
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

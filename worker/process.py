"""
silo-whisper-worker

Cloud Run Jobs で1回の実行につき1件の media_job を処理する:
  1. research-audio バケットから音声/動画をダウンロード
  2. ffmpeg で mono/16kHz wav に変換
  3. 自前ホスティングの faster-whisper (large-v3, int8) で書き起こし
     -> OpenAI等の有料ASR APIを使わないため、1分あたりの課金は発生しない
  4. Claude Haiku でタイトル・概要だけを要約(トークン消費はここだけに閉じる)
  5. admin_create_research_from_job で新規リサーチを作成(議事録は暗号化保存)
  6. research-audio から生音声を削除し、media_job を done にする

失敗した場合は media_job を error にして終了する(生音声は残し、デバッグ・再試行できるようにする。
放置分は admin_cleanup_stale_jobs が後で掃除する)。

起動方法: python process.py <job_id>
"""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from faster_whisper import WhisperModel
from supabase import Client, create_client
from anthropic import Anthropic

WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "large-v3")
ANTHROPIC_MODEL = os.environ.get("ANTHROPIC_SUMMARY_MODEL", "claude-haiku-4-5")
# 固有名詞の誤認識対策(人物名・会社名などを silo 側で生成し環境変数に渡す想定)。
ASR_GLOSSARY = os.environ.get("ASR_GLOSSARY", "")
# ワークスペースに紐づかない API キーを使う場合は、送信先ワークスペースの ID を指定する
ANTHROPIC_WORKSPACE_ID = os.environ.get("ANTHROPIC_WORKSPACE_ID", "").strip()

_model: WhisperModel | None = None


def whisper_model() -> WhisperModel:
    global _model
    if _model is None:
        _model = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8")
    return _model


def admin_client() -> Client:
    url = os.environ["SUPABASE_URL"]
    key = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
    return create_client(url, key)


def to_tiptap_paragraphs(text: str) -> dict:
    """プレーンテキストを最小限のTiptap JSON(段落の並び)に変換する。"""
    paragraphs = [p.strip() for p in text.split("\n") if p.strip()]
    if not paragraphs:
        paragraphs = [""]
    return {
        "type": "doc",
        "content": [
            {"type": "paragraph", "content": [{"type": "text", "text": p}] if p else []}
            for p in paragraphs
        ],
    }


def summarize_with_haiku(transcript: str) -> dict:
    """タイトル・一行概要・短い概要の3点だけをHaikuに作らせる。1リクエストのみ。"""
    headers = {"anthropic-workspace-id": ANTHROPIC_WORKSPACE_ID} if ANTHROPIC_WORKSPACE_ID else None
    client = Anthropic(default_headers=headers)
    # 長時間の書き起こしでも1リクエストで収まるよう、先頭+末尾を中心に渡す(全文は silo 側で後から読める)
    MAX_CHARS = 60_000
    body = transcript if len(transcript) <= MAX_CHARS else (
        transcript[: MAX_CHARS // 2] + "\n\n…(中略)…\n\n" + transcript[-MAX_CHARS // 2 :]
    )
    prompt = (
        "以下は商談・対面インタビューの書き起こしです。JSONのみで答えてください。\n"
        '{"title": "対象者/会社名を含む短いタイトル", "subject": "対象者名や役職(分かる範囲で)", '
        '"overview": "3〜5行程度の要約(箇条書きではなく短い文章)"}\n\n'
        f"---\n{body}\n---"
    )
    resp = client.messages.create(
        model=ANTHROPIC_MODEL,
        max_tokens=500,
        messages=[{"role": "user", "content": prompt}],
    )
    raw = resp.content[0].text if resp.content else "{}"
    try:
        start, end = raw.index("{"), raw.rindex("}") + 1
        return json.loads(raw[start:end])
    except (ValueError, json.JSONDecodeError):
        return {"title": "音声から作成したリサーチ", "subject": "", "overview": raw[:500]}


def part_paths(job: dict) -> list[str]:
    """分割アップロード(45MBずつ)なら .part000〜 の一覧、そうでなければ storage_path 1つ。"""
    base = job["storage_path"]
    n = int(job.get("part_count") or 1)
    return [base] if n <= 1 else [f"{base}.part{i:03d}" for i in range(n)]


def main(job_id: str) -> None:
    supabase = admin_client()

    def update(status: str, **kw):
        supabase.rpc(
            "admin_update_media_job",
            {"p_job_id": job_id, "p_status": status, **kw},
        ).execute()

    job_res = supabase.table("media_job").select("*").eq("id", job_id).single().execute()
    job = job_res.data
    if not job:
        print(f"media_job {job_id} not found", file=sys.stderr)
        return

    update("processing")

    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "input"
        wav = Path(tmp) / "audio.wav"
        try:
            # 分割されていれば順番に追記して元のファイルに戻す(バイト列の単純結合)
            with src.open("wb") as f:
                for path in part_paths(job):
                    f.write(supabase.storage.from_("research-audio").download(path))

            subprocess.run(
                ["ffmpeg", "-y", "-i", str(src), "-ac", "1", "-ar", "16000", str(wav)],
                check=True,
                capture_output=True,
            )

            update("transcribing")
            segments, info = whisper_model().transcribe(
                str(wav),
                language="ja",
                initial_prompt=ASR_GLOSSARY or None,
                vad_filter=True,  # 無音区間をスキップして処理時間を短縮する
            )
            lines = [f"[{seg.start:.1f}s] {seg.text.strip()}" for seg in segments]
            transcript = "\n".join(lines)
            duration = info.duration

            update("summarizing")
            try:
                summary = summarize_with_haiku(transcript)
            except Exception as e:  # noqa: BLE001 — 要約に失敗しても書き起こしは捨てない
                print(f"summary failed, falling back: {e}", file=sys.stderr)
                stem = Path(job.get("original_filename") or "").stem
                summary = {
                    "title": stem or "音声から作成したリサーチ",
                    "subject": "",
                    "overview": f"（自動要約に失敗しました。議事録の全文は保存されています）\n{str(e)[:300]}",
                }

            research_id = supabase.rpc(
                "admin_create_research_from_job",
                {
                    "p_job_id": job_id,
                    "p_title": summary.get("title") or "音声から作成したリサーチ",
                    "p_subject": summary.get("subject") or "",
                    "p_overview": to_tiptap_paragraphs(summary.get("overview", "")),
                    "p_transcript": transcript,
                },
            ).execute().data

            supabase.storage.from_("research-audio").remove(part_paths(job))

            update(
                "done",
                p_duration=duration,
                p_model=f"whisper-{WHISPER_MODEL}-self-hosted",
                p_cost=0,
            )
            print(f"done: research_id={research_id}")
        except Exception as e:  # noqa: BLE001 — jobを確実にerror状態にするため広く捕捉する
            update("error", p_error=str(e))
            raise


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("usage: process.py <job_id>", file=sys.stderr)
        sys.exit(1)
    main(sys.argv[1])

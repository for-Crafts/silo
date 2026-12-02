"""
silo-whisper-worker

Cloud Run Jobs で1回の実行につき1件の media_job を処理する:
  1. research-audio バケットから音声/動画をダウンロード（分割アップロードなら結合）
  2. ffmpeg で mono/16kHz wav に変換
  3. 自前ホスティングの faster-whisper (large-v3, int8) で書き起こし
     -> 固有名詞の辞書（asr_glossary）を initial_prompt に渡して聞き違いを減らす
  4. 話者分離（speechbrain ECAPA + クラスタリング）で「誰が話したか」を付ける
  5. 時系列順に「[mm:ss] 話者N：本文」に並べ、新規リサーチの本文と暗号化議事録に保存
     （要約はしない。タイトルは録音のファイル名）
  6. ファイル名・書き起こしから固有名詞を拾って辞書に足す（次の録音から使われる）
  7. research-audio から生音声を削除し、media_job を done にする

有料の API（ASR・LLM）は使わない。コストは Cloud Run の実行時間のみ。
失敗した場合は media_job を error にして終了する（生音声は残し、再試行できるようにする）。

起動方法: python process.py <job_id>
"""

import os
import subprocess
import sys
import tempfile
from pathlib import Path

from faster_whisper import WhisperModel
from supabase import Client, create_client

import diarize
import glossary

WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "large-v3")

_model: WhisperModel | None = None


def whisper_model() -> WhisperModel:
    global _model
    if _model is None:
        _model = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8")
    return _model


def admin_client() -> Client:
    return create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_ROLE_KEY"])


def to_tiptap(lines: list[str]) -> dict:
    """1 行 = 1 段落の Tiptap JSON。silo のリサーチ本文（research_file.body）にそのまま入る。"""
    return {
        "type": "doc",
        "content": [{"type": "paragraph", "content": [{"type": "text", "text": l}]} for l in lines if l]
        or [{"type": "paragraph"}],
    }


def part_paths(job: dict) -> list[str]:
    """分割アップロード(45MBずつ)なら .part000〜 の一覧、そうでなければ storage_path 1つ。"""
    base = job["storage_path"]
    n = int(job.get("part_count") or 1)
    return [base] if n <= 1 else [f"{base}.part{i:03d}" for i in range(n)]


def main(job_id: str) -> None:
    supabase = admin_client()

    def update(status: str, **kw):
        supabase.rpc("admin_update_media_job", {"p_job_id": job_id, "p_status": status, **kw}).execute()

    job = supabase.table("media_job").select("*").eq("id", job_id).single().execute().data
    if not job:
        print(f"media_job {job_id} not found", file=sys.stderr)
        return

    update("processing")
    filename = job.get("original_filename") or ""

    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "input"
        wav = Path(tmp) / "audio.wav"
        try:
            with src.open("wb") as f:
                for path in part_paths(job):
                    f.write(supabase.storage.from_("research-audio").download(path))

            subprocess.run(
                ["ffmpeg", "-y", "-i", str(src), "-ac", "1", "-ar", "16000", str(wav)],
                check=True,
                capture_output=True,
            )

            update("transcribing")
            try:
                prompt = glossary.load_prompt(supabase)
            except Exception as e:  # noqa: BLE001 — 辞書が読めなくても書き起こしは続ける
                print(f"glossary load failed: {e}", file=sys.stderr)
                prompt = os.environ.get("ASR_GLOSSARY") or None
            print(f"initial_prompt: {prompt}")
            segments, info = whisper_model().transcribe(
                str(wav),
                language="ja",
                initial_prompt=prompt,
                vad_filter=True,  # 無音区間をスキップして処理時間を短縮する
            )
            segs = [diarize.Seg(s.start, s.end, s.text) for s in segments if s.text.strip()]

            update("diarizing")
            try:
                speakers = diarize.assign_speakers(str(wav), segs)
            except Exception as e:  # noqa: BLE001 — 話者分離に失敗しても、話者なしで保存する
                print(f"diarization failed: {e}", file=sys.stderr)
                speakers = [0] * len(segs)
            lines = diarize.to_lines(segs, speakers)
            transcript = "\n".join(lines)

            title = Path(filename).stem or "音声から作成したリサーチ"
            research_id = supabase.rpc(
                "admin_create_research_from_job",
                {"p_job_id": job_id, "p_title": title, "p_subject": "", "p_overview": None, "p_transcript": transcript},
            ).execute().data
            # 画面で読めるよう、本文（自由記述）にも時系列の書き起こしを入れる
            supabase.table("research_file").update({"body": to_tiptap(lines)}).eq("id", research_id).execute()

            try:
                glossary.learn(supabase, transcript, filename)
            except Exception as e:  # noqa: BLE001
                print(f"glossary learn failed: {e}", file=sys.stderr)

            supabase.storage.from_("research-audio").remove(part_paths(job))
            update("done", p_duration=info.duration, p_model=f"whisper-{WHISPER_MODEL}-self-hosted", p_cost=0)
            print(f"done: research_id={research_id} speakers={len(set(speakers)) if speakers else 0}")
        except Exception as e:  # noqa: BLE001 — jobを確実にerror状態にするため広く捕捉する
            update("error", p_error=str(e)[:1000])
            raise


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("usage: process.py <job_id>", file=sys.stderr)
        sys.exit(1)
    main(sys.argv[1])

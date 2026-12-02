"""
話者分離（誰が話したか）。

Whisper の区切り（セグメント）ごとに、その区間の声から話者の特徴ベクトル（ECAPA 埋め込み）を作り、
似ている声どうしをまとめる（階層クラスタリング）。人数は決め打ちせず、声の近さのしきい値で決まる。
モデル（speechbrain/spkrec-ecapa-voxceleb）は無料・ログイン不要で、イメージに同梱している。
"""

from __future__ import annotations

import os
import wave
from dataclasses import dataclass

import numpy as np

SPEAKER_MODEL_DIR = os.environ.get("SPEAKER_MODEL_DIR", "/models/ecapa")
# コサイン距離のしきい値。小さくすると話者が増え、大きくすると減る
SPEAKER_DISTANCE = float(os.environ.get("SPEAKER_DISTANCE", "0.7"))
MIN_WINDOW_SEC = 1.5  # 短すぎる区間は声の特徴が取れないので、前後に広げて使う

_encoder = None


@dataclass
class Seg:
    start: float
    end: float
    text: str


def load_wav(path: str) -> tuple[np.ndarray, int]:
    """ffmpeg が出した 16bit mono wav を float32 の配列で読む。"""
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        data = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    return data, sr


def _embed(audio: np.ndarray, sr: int, segs: list[Seg]) -> np.ndarray:
    global _encoder
    import torch
    from speechbrain.inference.speaker import EncoderClassifier

    if _encoder is None:
        _encoder = EncoderClassifier.from_hparams(
            source=SPEAKER_MODEL_DIR, savedir=SPEAKER_MODEL_DIR, run_opts={"device": "cpu"}
        )
    total = len(audio) / sr
    vecs = []
    for s in segs:
        mid = (s.start + s.end) / 2
        half = max((s.end - s.start) / 2, MIN_WINDOW_SEC / 2)
        a, b = max(0.0, mid - half), min(total, mid + half)
        chunk = torch.from_numpy(audio[int(a * sr) : max(int(b * sr), int(a * sr) + 1)]).unsqueeze(0)
        with torch.no_grad():
            v = _encoder.encode_batch(chunk).squeeze().cpu().numpy()
        vecs.append(v / (np.linalg.norm(v) + 1e-9))
    return np.stack(vecs)


def cluster(vecs: np.ndarray, distance: float = SPEAKER_DISTANCE) -> list[int]:
    """似た声をまとめて話者番号を振る。番号は登場順（最初に話した人が 0）。"""
    if len(vecs) < 2:
        return [0] * len(vecs)
    from sklearn.cluster import AgglomerativeClustering

    raw = AgglomerativeClustering(
        n_clusters=None, metric="cosine", linkage="average", distance_threshold=distance
    ).fit_predict(vecs)
    order: dict[int, int] = {}
    return [order.setdefault(int(r), len(order)) for r in raw]


def assign_speakers(wav_path: str, segs: list[Seg]) -> list[int]:
    if len(segs) < 2:
        return [0] * len(segs)
    audio, sr = load_wav(wav_path)
    return cluster(_embed(audio, sr, segs))


def fmt_time(sec: float) -> str:
    sec = int(sec)
    h, m, s = sec // 3600, sec % 3600 // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def to_lines(segs: list[Seg], speakers: list[int]) -> list[str]:
    """時系列順に「[mm:ss] 話者N：本文」。同じ人が続く間は 1 行にまとめる。"""
    lines: list[str] = []
    cur: int | None = None
    start = 0.0
    texts: list[str] = []
    for seg, spk in zip(segs, speakers):
        if spk != cur and texts:
            lines.append(f"[{fmt_time(start)}] 話者{cur + 1}：{''.join(texts)}")
            texts = []
        if not texts:
            start, cur = seg.start, spk
        texts.append(seg.text.strip())
    if texts:
        lines.append(f"[{fmt_time(start)}] 話者{cur + 1}：{''.join(texts)}")
    return lines

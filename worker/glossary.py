"""
固有名詞の辞書（ASR_GLOSSARY）。

Whisper は initial_prompt に渡した語を「この録音に出てきそうな語」として扱うので、
人名・社名を渡しておくと聞き違い（例：for Crafts → フォークラフト）が減る。

辞書は Supabase の asr_glossary テーブルに溜めていく:
  - manual     … 人が登録した語（例：岩本）。常に使う
  - filename   … 録音のファイル名から取った語（人が付けた名前なので信頼できる）。常に使う
  - transcript … 書き起こしから取った語。聞き違いを覚えてしまわないよう、2 回以上出てきたものだけ使う
"""

from __future__ import annotations

import os
import re
from typing import Iterable

# Whisper の initial_prompt は 224 トークンまで。日本語は 1 文字 ≒ 1〜2 トークンなので文字数で控えめに切る
PROMPT_MAX_CHARS = 150
TRANSCRIPT_MIN_HITS = 2
KATAKANA = re.compile(r"^[ァ-ヴー・]+$")

_tagger = None


def _tag(text: str):
    global _tagger
    if _tagger is None:
        from fugashi import Tagger

        _tagger = Tagger()
    return _tagger(text)


def extract_terms(text: str) -> list[str]:
    """連続する名詞をまとめ、固有名詞らしいものだけを返す（重複なし・出現順）。

    - カタカナだけで 2 語以上がつながっている → まとめて 1 語（フォークラフツ、シェアシマ）
    - 名前（固有名詞・辞書にない語）を 1 つ含む → まとめて 1 語（岩本、六甲バター）
    - 名前が 2 つ以上並ぶ → 名前ごとに分ける（オイシス / 新免）
    """
    out: list[str] = []
    seen: set[str] = set()
    buf: list = []

    def add(term: str) -> None:
        if len(term) >= 2 and term not in seen:
            seen.add(term)
            out.append(term)

    def special(w) -> bool:
        return w.feature.pos2 == "固有名詞" or (w.is_unk and w.feature.pos2 != "数詞")

    def flush() -> None:
        if not buf:
            return
        surface = "".join(w.surface for w in buf)
        specials = [w for w in buf if special(w)]
        if len(buf) >= 2 and KATAKANA.match(surface):
            add(surface)  # フォー+クラフツ、シェア+シマ
        elif len(specials) == 1:
            add(surface)  # 六甲+バター、岩本（名前 1 つ＋普通名詞なら、まとまりで覚える）
        else:
            for w in specials:  # オイシス+新免 のように名前が 2 つ以上並ぶときは分ける
                add(w.surface)
        buf.clear()

    for w in _tag(text):
        if w.feature.pos1 == "名詞" and w.feature.pos2 != "数詞" and not w.surface.isdigit():
            buf.append(w)
        else:
            flush()
    flush()
    return out


def build_prompt(rows: Iterable[dict], extra: str = "") -> str | None:
    """辞書の行（term, source, hits）から initial_prompt を作る。よく出る語から順に、文字数の上限まで。"""
    terms: list[str] = []
    for t in [s.strip() for s in re.split(r"[,、\n]+", extra) if s.strip()]:
        if t not in terms:
            terms.append(t)
    ranked = sorted(
        (r for r in rows if r["source"] in ("manual", "filename") or r["hits"] >= TRANSCRIPT_MIN_HITS),
        key=lambda r: (r["source"] != "manual", -r["hits"]),
    )
    for r in ranked:
        if r["term"] not in terms:
            terms.append(r["term"])
    prompt = ""
    for t in terms:
        nxt = f"{prompt}、{t}" if prompt else t
        if len(nxt) > PROMPT_MAX_CHARS:
            break
        prompt = nxt
    return prompt or None


def load_prompt(supabase) -> str | None:
    rows = (
        supabase.table("asr_glossary")
        .select("term, source, hits")
        .order("hits", desc=True)
        .limit(300)
        .execute()
        .data
        or []
    )
    return build_prompt(rows, os.environ.get("ASR_GLOSSARY", ""))


def learn(supabase, transcript: str, filename: str) -> None:
    """ファイル名と書き起こしから固有名詞を拾って辞書に足す（失敗しても書き起こしは止めない）。"""
    stem = os.path.splitext(filename or "")[0]
    from_name = extract_terms(stem) if stem else []
    from_text = [t for t in extract_terms(transcript) if t not in from_name]
    for terms, source in ((from_name, "filename"), (from_text, "transcript")):
        if terms:
            supabase.rpc("admin_learn_asr_terms", {"p_terms": terms, "p_source": source}).execute()

import type { JSONContent } from "@tiptap/react";

/* ------------------------------------------------------------------
 * リサーチ本文（body）は 1 つの自由記述。
 * body がまだ無い旧データは、背景・インタビュー概要・発話表から組み立てて見せる
 * （元のデータは消さない。編集した時点で body に保存される）。
 * ------------------------------------------------------------------ */

type Doc = { type?: string; content?: JSONContent[] } | null | undefined;
type UtteranceLike = { speaker: string; insight_text: string; note: string };

const text = (t: string): JSONContent[] => (t ? [{ type: "text", text: t }] : []);
const heading = (t: string): JSONContent => ({ type: "heading", attrs: { level: 2 }, content: text(t) });
const cell = (t: string, header = false): JSONContent => ({
  type: header ? "tableHeader" : "tableCell",
  content: [{ type: "paragraph", content: text(t) }],
});

/** 中身のない doc（空段落だけ等）か */
export function isEmptyDoc(doc: unknown): boolean {
  const d = doc as Doc;
  if (!d || !Array.isArray(d.content) || d.content.length === 0) return true;
  const hasText = (n: JSONContent): boolean =>
    (n.type === "text" && !!n.text?.trim()) || n.type === "image" || n.type === "mention" || (n.content ?? []).some(hasText);
  return !d.content.some(hasText);
}

/** 表示・編集する本文。body があればそれ、無ければ旧フィールドから組み立てる（空なら null） */
export function composeBody(
  research: { body?: unknown; background?: unknown; overview?: unknown },
  utterances: UtteranceLike[] = []
): JSONContent | null {
  if (research.body) return research.body as JSONContent;

  const blocks: JSONContent[] = [];
  const section = (title: string, doc: unknown) => {
    if (isEmptyDoc(doc)) return;
    blocks.push(heading(title), ...((doc as Doc)?.content ?? []));
  };
  section("背景", research.background);
  section("インタビュー概要", research.overview);

  const rows = utterances.filter((u) => u.speaker.trim() || u.insight_text.trim() || u.note.trim());
  if (rows.length) {
    blocks.push(heading("録画データ"), {
      type: "table",
      content: [
        { type: "tableRow", content: ["発話者", "顧客のインサイト", "補足"].map((h) => cell(h, true)) },
        ...rows.map((u) => ({ type: "tableRow", content: [cell(u.speaker), cell(u.insight_text), cell(u.note)] })),
      ],
    });
  }
  return blocks.length ? { type: "doc", content: blocks } : null;
}

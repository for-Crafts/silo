-- 0007: リサーチ本文を 1 つの自由記述（Tiptap JSON）にまとめる
-- 背景（background）・インタビュー概要（overview）・発話表（utterance）・議事録（transcript_enc）は消さずに残す。
-- body が null のリサーチは、画面と MCP で上記から本文を組み立てて表示し、最初の編集時に body へ保存する。

alter table research_file add column if not exists body jsonb;

grant select (body) on research_file to authenticated;
grant insert (body) on research_file to authenticated;
grant update (body) on research_file to authenticated;

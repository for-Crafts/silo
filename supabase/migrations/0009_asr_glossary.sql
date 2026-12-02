-- 0009: 書き起こしの固有名詞辞書（ASR_GLOSSARY）と、話者分離の進捗ステータス
--
-- Whisper の initial_prompt に人名・社名を渡すと聞き違いが減る。辞書は録音のたびに育てる:
--   manual     … 人が登録した語。常に使う（初期値：岩本）
--   filename   … 録音のファイル名から取った語（人が付けた名前なので信頼できる）。常に使う
--   transcript … 書き起こしから取った語。聞き違いを覚えないよう、2 回以上出てきたものだけ使う
-- 間違って覚えた語は、この表から行を消せば使われなくなる。

-- 1) 進捗に diarizing（話者分離中）を追加
alter table media_job drop constraint if exists media_job_status_check;
alter table media_job add constraint media_job_status_check
  check (status in ('queued', 'processing', 'transcribing', 'diarizing', 'summarizing', 'done', 'error'));

-- 2) 辞書
create table if not exists asr_glossary (
  term text primary key,
  source text not null default 'transcript' check (source in ('manual', 'filename', 'transcript')),
  hits int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table asr_glossary enable row level security;
drop policy if exists "asr_glossary_member_select" on asr_glossary;
create policy "asr_glossary_member_select" on asr_glossary for select to authenticated using (true);

-- 3) ワーカー（service_role）から語をまとめて足す。既にある語は出現回数を増やす
create or replace function admin_learn_asr_terms(p_terms text[], p_source text) returns void
language sql security definer set search_path = public as $$
  insert into asr_glossary (term, source, hits)
  select distinct trim(t), p_source, 1 from unnest(p_terms) as t where length(trim(t)) >= 2
  on conflict (term) do update set
    hits = asr_glossary.hits + 1,
    updated_at = now(),
    -- 信頼度の高い出どころを優先して残す（manual > filename > transcript）
    source = case
      when asr_glossary.source = 'manual' or excluded.source = 'manual' then 'manual'
      when asr_glossary.source = 'filename' or excluded.source = 'filename' then 'filename'
      else 'transcript'
    end;
$$;
revoke all on function admin_learn_asr_terms(text[], text) from public, anon, authenticated;
grant execute on function admin_learn_asr_terms(text[], text) to service_role;

-- 4) 初期登録
insert into asr_glossary (term, source, hits) values ('岩本', 'manual', 100)
on conflict (term) do update set source = 'manual';

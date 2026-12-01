-- 0008: 音声/動画(mp3/mp4)からのリサーチ自動生成
--
-- 設計方針:
-- 1) 生音声は一時置き場(research-audio バケット)にのみ置き、処理が終わったら削除する。
--    DB/Storage の容量が録音本数に比例して増え続けないようにするため。
-- 2) 書き起こし自体はワーカー(Cloud Run, 自前ホスティングの Whisper)が行う。
--    OpenAI 等の有料 ASR API を使わないので、1 分あたりの課金は発生しない。
-- 3) Claude(Anthropic API)は「タイトル・概要の要約」1 回だけに使い、トークン消費を固定費化する。
-- 4) 進捗は media_job で追跡し、クライアントはこれをポーリングする。

-- ---------------------------------------------------------------
-- 1) アップロード用ストレージバケット(private, 一時置き場)
-- パス規約: {workspace_id}/{research_id}/{uuid}.{ext}
-- ---------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'research-audio',
  'research-audio',
  false,
  52428800, -- 50MB。Supabase Free プランの 1 ファイル上限に合わせる。長い録音はクライアントが 45MB ずつに分割して上げ、ワーカーが結合する
  array['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/wav', 'audio/x-wav', 'audio/webm',
        'video/mp4', 'video/quicktime', 'video/webm', 'application/octet-stream']
)
on conflict (id) do nothing;

drop policy if exists "research_audio_select" on storage.objects;
drop policy if exists "research_audio_insert" on storage.objects;
drop policy if exists "research_audio_delete" on storage.objects;

create policy "research_audio_select" on storage.objects for select to authenticated
  using (bucket_id = 'research-audio' and can_write_workspace(((storage.foldername(name))[1])::uuid));

create policy "research_audio_insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'research-audio' and can_write_workspace(((storage.foldername(name))[1])::uuid));

create policy "research_audio_delete" on storage.objects for delete to authenticated
  using (bucket_id = 'research-audio' and can_write_workspace(((storage.foldername(name))[1])::uuid));

-- ---------------------------------------------------------------
-- 2) 処理状況の追跡(音声本体ではなくメタデータだけを永続化する)
-- ---------------------------------------------------------------
create table media_job (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace(id) on delete cascade,
  research_id uuid references research_file(id) on delete cascade,
  storage_path text not null,
  original_filename text not null default '',
  -- 分割アップロードの数。1 なら storage_path そのものが音声。2 以上なら storage_path.part000〜 に分かれている
  part_count int not null default 1 check (part_count between 1 and 200),
  status text not null default 'queued'
    check (status in ('queued', 'processing', 'transcribing', 'summarizing', 'done', 'error')),
  duration_seconds numeric,
  model_used text,
  cost_estimate_usd numeric(10, 4) not null default 0,
  error_message text,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  audio_deleted_at timestamptz
);
create index on media_job(workspace_id, status);
create index on media_job(research_id);

alter table media_job enable row level security;

create policy "media_job_member_select" on media_job for select to authenticated
  using (workspace_id in (select current_workspace_ids()));

create policy "media_job_writer_insert" on media_job for insert to authenticated
  with check (can_write_workspace(workspace_id));

-- update/delete はワーカー(service_role)専用関数のみを通す。クライアントは状態を読むだけ。
-- 例外：書き起こしの起動に失敗したとき、作成者本人が queued の job を error にして閉じられる。
create or replace function cancel_media_job(p_job_id uuid, p_reason text default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  update media_job set status = 'error', error_message = coalesce(p_reason, '書き起こしを開始できませんでした')
  where id = p_job_id and created_by = auth.uid() and status = 'queued';
end $$;
revoke all on function cancel_media_job(uuid, text) from public, anon;
grant execute on function cancel_media_job(uuid, text) to authenticated;

create trigger media_job_set_updated_at before update on media_job
  for each row execute function set_updated_at();

-- ---------------------------------------------------------------
-- 3) ワーカー(Cloud Run, service_role)専用の更新関数
-- ---------------------------------------------------------------
create or replace function admin_update_media_job(
  p_job_id uuid,
  p_status text,
  p_duration numeric default null,
  p_model text default null,
  p_cost numeric default null,
  p_error text default null
) returns void
language plpgsql security definer set search_path = public as $$
begin
  update media_job set
    status = p_status,
    duration_seconds = coalesce(p_duration, duration_seconds),
    model_used = coalesce(p_model, model_used),
    cost_estimate_usd = coalesce(p_cost, cost_estimate_usd),
    error_message = p_error,
    audio_deleted_at = case when p_status = 'done' then now() else audio_deleted_at end
  where id = p_job_id;
  if not found then raise exception 'media_job not found'; end if;
end $$;
revoke all on function admin_update_media_job(uuid, text, numeric, text, numeric, text) from public, anon, authenticated;
grant execute on function admin_update_media_job(uuid, text, numeric, text, numeric, text) to service_role;

-- 新規リサーチの作成も service_role から行えるようにする(ワーカーはログインユーザーのトークンを持たないため)
create or replace function admin_create_research_from_job(
  p_job_id uuid,
  p_title text,
  p_subject text,
  p_overview jsonb,
  p_transcript text
) returns uuid
language plpgsql security definer set search_path = public, extensions as $$
declare
  j record;
  rid uuid;
begin
  select * into j from media_job where id = p_job_id;
  if not found then raise exception 'media_job not found'; end if;

  insert into research_file (workspace_id, folder_id, title, subject, overview, created_by, updated_by, ext_id)
  values (j.workspace_id, null, p_title, p_subject, p_overview, j.created_by, j.created_by, 'audio-' || p_job_id::text)
  returning id into rid;

  update research_file
  set transcript_enc = case when p_transcript is null or p_transcript = '' then null
                            else pgp_sym_encrypt(p_transcript, transcript_key()) end
  where id = rid;

  update media_job set research_id = rid where id = p_job_id;
  return rid;
end $$;
revoke all on function admin_create_research_from_job(uuid, text, text, jsonb, text) from public, anon, authenticated;
grant execute on function admin_create_research_from_job(uuid, text, text, jsonb, text) to service_role;

-- ---------------------------------------------------------------
-- 4) 放置された未処理 job を掃除する(日次 cron から呼ぶ想定)
-- ---------------------------------------------------------------
create or replace function admin_cleanup_stale_jobs(p_older_than interval default '7 days') returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update media_job set status = 'error', error_message = coalesce(error_message, 'stale: auto-expired')
  where status in ('queued', 'processing', 'transcribing', 'summarizing') and created_at < now() - p_older_than;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function admin_cleanup_stale_jobs(interval) from public, anon, authenticated;
grant execute on function admin_cleanup_stale_jobs(interval) to service_role;

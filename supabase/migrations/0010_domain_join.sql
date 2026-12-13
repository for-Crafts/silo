-- 0010: 会社のドメイン（@for-crafts.com）で Google ログインした人を、自動でワークスペースに参加させる
--
-- これまでは member 表に手で追加された人しか使えず、2 人目以降は「招待されていません」になっていた。
-- workspace_domain に登録したドメインのメールアドレス（Google で確認済みのもの）なら、
-- 初回ログイン時に claim_workspace_by_domain() が member を作る。ドメイン外の人は今までどおり招待制。

create table if not exists workspace_domain (
  domain text primary key,                                     -- 例：for-crafts.com（小文字）
  workspace_id uuid not null references workspace(id) on delete cascade,
  role text not null default 'editor' check (role in ('admin', 'editor', 'viewer')),
  created_at timestamptz not null default now()
);
alter table workspace_domain enable row level security;
drop policy if exists "workspace_domain_admin_all" on workspace_domain;
create policy "workspace_domain_admin_all" on workspace_domain for all to authenticated
  using (is_workspace_admin(workspace_id)) with check (is_workspace_admin(workspace_id));

-- ログイン中の本人を、メールのドメインに対応するワークスペースへ参加させる。
-- すでにメンバーなら何もしない。参加させたワークスペース ID（または既存の ID）を返し、対象外なら null。
create or replace function claim_workspace_by_domain() returns uuid
language plpgsql security definer set search_path = public, auth as $$
declare
  u record;
  d record;
  existing uuid;
begin
  select id, lower(email) as email, email_confirmed_at into u from auth.users where id = auth.uid();
  if u.id is null or u.email is null or u.email_confirmed_at is null then
    return null;  -- 未ログイン、またはメールが確認されていない
  end if;

  select workspace_id into existing from member where user_id = u.id limit 1;
  if existing is not null then
    return existing;
  end if;

  select * into d from workspace_domain where domain = split_part(u.email, '@', 2);
  if d.workspace_id is null then
    return null;  -- 登録されていないドメイン（招待制のまま）
  end if;

  insert into member (workspace_id, user_id, email, role)
  values (d.workspace_id, u.id, u.email, d.role)
  on conflict (workspace_id, user_id) do nothing;
  return d.workspace_id;
end $$;
revoke all on function claim_workspace_by_domain() from public, anon;
grant execute on function claim_workspace_by_domain() to authenticated;

-- for Crafts のワークスペース（岩本が admin のもの）に @for-crafts.com を紐づける
insert into workspace_domain (domain, workspace_id, role)
select 'for-crafts.com', m.workspace_id, 'editor'
from member m join auth.users u on u.id = m.user_id
where lower(u.email) = 'iwamoto@for-crafts.com' and m.role = 'admin'
limit 1
on conflict (domain) do nothing;

-- すでに Google ログインしたが member が無いままの人（例：石田）を、いま参加させる
insert into member (workspace_id, user_id, email, role)
select d.workspace_id, u.id, lower(u.email), d.role
from auth.users u
join workspace_domain d on d.domain = split_part(lower(u.email), '@', 2)
where u.email_confirmed_at is not null
  and not exists (select 1 from member m where m.user_id = u.id)
on conflict (workspace_id, user_id) do nothing;

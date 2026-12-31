-- Migration 0058 — team keys that the server can't swap (#827).
--
-- Clients no longer believe the server about whose key is whose. An invite link carries a secret
-- that never reaches the server; with it, the invitee proves their key and an admin's device wraps
-- the team's keys for them. After that, whoever holds the team's key can vouch for a member's key.
-- The server only stores these proofs. It can't check them, and a wrong one is ignored by clients.

-- ---------------------------------------------------------------------------
-- team_member_proofs: "this public key belongs to this member", for one key epoch.
--   maker = 'team'       proof made with the team's key of that epoch, for everyone in the team
--   maker = 'eph:<pub>'  the invitee's answer to an invite, made with the link's secret. The
--                        matching scope_keys row ('eph:<pub>', see 0044) holds that secret, sealed
--                        under the team's key, so that any admin's device can check the answer.
-- ---------------------------------------------------------------------------
create table if not exists public.team_member_proofs (
  scope_id   uuid not null references public.scopes (id) on delete cascade,
  key_epoch  integer not null check (key_epoch >= 0),
  user_id    uuid not null references auth.users (id) on delete cascade,
  maker      text not null check (maker = 'team' or maker like 'eph:%'),
  public_key text not null,
  proof      text not null,
  created_at timestamptz not null default now(),
  primary key (scope_id, key_epoch, user_id, maker),
  constraint team_member_proofs_size_ck check (
    length(maker) <= 128 and length(public_key) <= 128 and length(proof) <= 128
  )
);

alter table public.team_member_proofs enable row level security;
revoke all on public.team_member_proofs from anon, authenticated;
grant select, insert, delete on public.team_member_proofs to authenticated;

create policy team_member_proofs_read on public.team_member_proofs
  for select to authenticated using (public.is_member(scope_id));
-- Members publish their own, admins also those of the people they give a new key to.
create policy team_member_proofs_insert on public.team_member_proofs
  for insert to authenticated with check (
    (user_id = (select auth.uid()) and public.is_member(scope_id))
    or (
      public.scope_role(scope_id) = 'admin'
      and public.scope_has_member(scope_id, user_id::text)
    )
  );
create policy team_member_proofs_delete on public.team_member_proofs
  for delete to authenticated using (public.scope_role(scope_id) = 'admin');

-- ---------------------------------------------------------------------------
-- put_team_key_wrap: store one member's wrap of a team's key. Returns whether it was stored.
--
-- Wraps can't be updated (0012), but two cases need it:
--   * members replace their own, with one they made themselves, so that their other devices can
--     tell that it is genuine. They can only hurt themselves with it;
--   * an admin replaces the empty placeholder ('AA==') of someone who had no confirmed key when
--     the team's key was changed. Any other wrap is left alone.
-- ---------------------------------------------------------------------------
create or replace function public.put_team_key_wrap(
  p_scope uuid,
  p_user uuid,
  p_epoch integer,
  p_wrapped text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_epoch integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_scope::text, 0));
  if not public.is_member(p_scope)
     or (p_user is distinct from auth.uid() and public.scope_role(p_scope) is distinct from 'admin')
  then
    raise exception 'only a scope admin may store a key for someone else' using errcode = '42501';
  end if;
  if not public.scope_has_member(p_scope, p_user::text) then
    raise exception 'not a member of this team' using errcode = '22023';
  end if;
  select key_epoch into v_epoch from public.scopes where id = p_scope and kind = 'team';
  if not found then
    raise exception 'only a team has shared keys' using errcode = '22023';
  end if;
  if p_epoch is null or p_epoch < 0 or p_epoch > v_epoch then
    raise exception 'unknown key epoch' using errcode = '22023';
  end if;

  delete from public.scope_keys
   where scope_id = p_scope
     and member_user_id = p_user::text
     and key_epoch = p_epoch
     and (p_user = auth.uid() or wrapped_dek = 'AA==');
  insert into public.scope_keys (
    scope_id, author_id, member_user_id, wrapped_dek, key_epoch, updated_at
  )
  values (p_scope, auth.uid(), p_user::text, p_wrapped, p_epoch, now())
  on conflict do nothing;
  return found;
end;
$$;

revoke all on function public.put_team_key_wrap(uuid, uuid, integer, text)
  from public, anon, authenticated;
grant execute on function public.put_team_key_wrap(uuid, uuid, integer, text)
  to authenticated;

-- ---------------------------------------------------------------------------
-- replace_scope_key: an admin replaces a team's key without removing anyone. Needed for teams from
-- before this, whose key the server may know, and after a suspected leak.
--
-- Same rules as remove_scope_member_rotating (0057): the epoch and every wrap commit together, and a
-- concurrent change is refused. That is a 409 here, not 40001 as in 0057: PostgREST repeats a
-- transaction that fails with 40001 by itself, and this one would never succeed. Members without a
-- wrap keep the epochs they have.
--
-- rotate_scope_key (0030) stays revoked (0054): it moves the epoch without any wrap.
-- ---------------------------------------------------------------------------
create or replace function public.replace_scope_key(
  p_scope uuid,
  p_expected_epoch integer,
  p_wraps jsonb
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_epoch integer;
  v_new_epoch integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_scope::text, 0));
  if public.scope_role(p_scope) is distinct from 'admin' then
    raise exception 'only a scope admin may replace the team key' using errcode = '42501';
  end if;
  select key_epoch into v_epoch
    from public.scopes
   where id = p_scope and kind = 'team'
   for update;
  if not found then
    raise exception 'only a team has a key to replace' using errcode = '22023';
  end if;
  if v_epoch is distinct from p_expected_epoch then
    raise exception 'team key changed concurrently; retry' using errcode = 'PT409';
  end if;

  if jsonb_typeof(p_wraps) is distinct from 'array' then
    raise exception 'wraps must be an array' using errcode = '22023';
  end if;
  -- `is not true`, so that a missing or null field is refused too.
  if exists (
    select 1
      from jsonb_array_elements(p_wraps) as wrap
     where (
       jsonb_typeof(wrap -> 'member_user_id') = 'string'
       and jsonb_typeof(wrap -> 'wrapped_dek') = 'string'
       and length(wrap ->> 'wrapped_dek') between 1 and 4096
       and public.scope_has_member(p_scope, wrap ->> 'member_user_id')
     ) is not true
  ) then
    raise exception 'each wrap must hold a key for a current team member' using errcode = '22023';
  end if;
  if not exists (
    select 1
      from jsonb_array_elements(p_wraps) as wrap
     where wrap ->> 'member_user_id' = auth.uid()::text
  ) then
    raise exception 'wraps must include the caller' using errcode = '22023';
  end if;

  v_new_epoch := v_epoch + 1;
  update public.scopes set key_epoch = v_new_epoch where id = p_scope;
  insert into public.scope_keys (
    scope_id, author_id, member_user_id, wrapped_dek, key_epoch, updated_at
  )
  select p_scope, auth.uid(), wrap ->> 'member_user_id', wrap ->> 'wrapped_dek', v_new_epoch, now()
    from jsonb_array_elements(p_wraps) as wrap;
  -- As in 0049: the links that are out were made for the old key.
  delete from public.pending_invites where scope_id = p_scope;
  return v_new_epoch;
end;
$$;

revoke all on function public.replace_scope_key(uuid, integer, jsonb)
  from public, anon, authenticated;
grant execute on function public.replace_scope_key(uuid, integer, jsonb)
  to authenticated;

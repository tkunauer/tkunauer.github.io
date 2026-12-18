-- Our Library – database setup.
-- Paste this whole file into Supabase → SQL Editor → New query → Run.

create extension if not exists pgcrypto;

create table if not exists public.folders (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  parent_id  uuid references public.folders(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.items (
  id           uuid primary key default gen_random_uuid(),
  url          text not null,
  source       text not null default 'web',          -- 'instagram' | 'web'
  ig_code      text,                                 -- Instagram shortcode, for the embed player
  folder_id    uuid references public.folders(id) on delete set null,
  auto_filed   boolean not null default false,       -- folder was picked by the AI
  title        text,
  summary      text,
  author       text,
  note         text,
  caption      text,
  cover_path   text,                                 -- file in the "covers" storage bucket
  content_type text,                                 -- recipe | places | tips | other
  recipe       jsonb,
  places       jsonb,
  tips         jsonb,
  tags         jsonb,
  status       text not null default 'processing',   -- processing | ready | needs_caption | error
  error        text,
  created_at   timestamptz not null default now()
);

-- Küchenchef-Auswertung je Rezept (safe to re-run on an existing database).
alter table public.items add column if not exists chef jsonb;

create index if not exists items_folder_idx on public.items(folder_id);
create index if not exists folders_parent_idx on public.folders(parent_id);

-- Lock the tables: only the server function (service role) may read or write.
alter table public.folders enable row level security;
alter table public.items   enable row level security;

-- Public bucket for cover images (file names are random and unguessable).
insert into storage.buckets (id, name, public)
values ('covers', 'covers', true)
on conflict (id) do nothing;

-- A few starter folders (rename or delete them in the app).
insert into public.folders (name)
select v from (values ('Cuisine'), ('Travel'), ('Design'), ('Fashion')) as t(v)
where not exists (select 1 from public.folders);

insert into public.folders (name, parent_id)
select sub, (select id from public.folders where name = 'Cuisine' and parent_id is null limit 1)
from (values ('Asian'), ('Italian'), ('Quick dinners'), ('Baking')) as t(sub)
where not exists (select 1 from public.folders where parent_id is not null);

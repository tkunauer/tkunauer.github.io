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
  status       text not null default 'pending',      -- pending | gathering | waiting_ai | processing | ready | needs_caption | error
  error        text,
  created_at   timestamptz not null default now()
);

-- Küchenchef-Auswertung je Rezept (safe to re-run on an existing database).
alter table public.items add column if not exists chef jsonb;
-- Structured recipe data from web pages.
alter table public.items add column if not exists extra jsonb;
alter table public.items alter column status set default 'pending';
create index if not exists items_status_idx on public.items(status);
create index if not exists items_ig_code_idx on public.items(ig_code);

create index if not exists items_folder_idx on public.items(folder_id);
create index if not exists folders_parent_idx on public.folders(parent_id);

-- Questions to the in-app assistant (shared by both of you).
create table if not exists public.asks (
  id         uuid primary key default gen_random_uuid(),
  question   text not null,
  answer     text,
  item_id    uuid references public.items(id) on delete set null,
  sources    jsonb,
  created_at timestamptz not null default now()
);

-- What you like: creators and topics from your old Instagram account (import) plus your own pins.
create table if not exists public.taste (
  id          text primary key default 'main',
  creators    jsonb not null default '[]',   -- [{u, saved, liked, commented, searched, following, last, cols:{collection:count}}]
  topics      jsonb not null default '[]',   -- topics Instagram had inferred, e.g. "Cooking"
  searches    jsonb not null default '[]',   -- your past keyword searches, newest first
  prefs       jsonb not null default '{}',   -- {pinned:[username], hidden:[username]}
  imported_at timestamptz,
  updated_at  timestamptz not null default now()
);

-- Interests for this phase of life ("I'm getting into road cycling"): searches, hashtags and creators to explore.
create table if not exists public.interests (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  goal       text,                                  -- what you wrote
  status     text not null default 'active',        -- active | paused
  plan       jsonb not null default '{}',           -- {searches, hashtags, creators, web, starter}
  folder_id  uuid references public.folders(id) on delete set null,
  created_at timestamptz not null default now()
);

-- Lock the tables: only the server function (service role) may read or write.
alter table public.folders enable row level security;
alter table public.items   enable row level security;
alter table public.asks    enable row level security;
alter table public.taste   enable row level security;
alter table public.interests enable row level security;

-- Public bucket for cover images (file names are random and unguessable).
insert into storage.buckets (id, name, public)
values ('covers', 'covers', true)
on conflict (id) do nothing;

-- Starter folders = your Instagram collections (only if there are no folders yet).
-- Rename, nest or delete them in the app at any time.
do $$
declare r uuid; t uuid;
begin
  if exists (select 1 from public.folders) then return; end if;
  insert into public.folders (name) values ('Recipes') returning id into r;
  insert into public.folders (name, parent_id) values
    ('Asian', r), ('Curries & Noodles', r), ('Seafood & Fish', r), ('Meat & Poultry', r),
    ('Salads & Veg', r), ('Italian & Mediterranean', r), ('Snacks & Sides', r), ('Baking & Sweets', r);
  insert into public.folders (name) values ('Travel & Places') returning id into t;
  insert into public.folders (name, parent_id) values ('Argentina', t), ('Vienna', t);
  insert into public.folders (name) values
    ('Home & Interior'), ('Style & Grooming'), ('Sport & Training'), ('Cycling & Hiking'),
    ('AI'), ('Work & Business'), ('Music'), ('Art, Film & Culture'), ('Humour & Memes');
end $$;

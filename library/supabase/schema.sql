-- Our Library – database setup.
-- Paste this whole file into Supabase → SQL Editor → New query → Run.

create extension if not exists pgcrypto;

create table if not exists public.folders (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  parent_id  uuid references public.folders(id) on delete set null,
  icon       text,                                 -- emoji shown on the topic tab
  position   integer,                              -- order of the topic tabs (lowest first)
  created_at timestamptz not null default now()
);
alter table public.folders add column if not exists icon text;      -- for databases set up before topics had tabs
alter table public.folders add column if not exists position integer;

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
-- Events: {name, kind, starts, ends, date_text, venue, address, city, price, url, recurring, summary}.
alter table public.items add column if not exists event jsonb;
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

-- Events found by the assistant: your own searches ("food pop-up this Saturday") and the weekend preview.
create table if not exists public.event_finds (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null default 'search',        -- search | weekly
  query      text,
  city       text,
  date_from  date,
  date_to    date,
  events     jsonb not null default '[]',
  status     text not null default 'working',       -- working | ready | error
  error      text,
  created_at timestamptz not null default now()
);
create index if not exists event_finds_created_idx on public.event_finds(created_at desc);

-- What the AI costs: one row per call (estimated from the tokens), for the monthly overview and the daily limit.
create table if not exists public.usage_log (
  id            bigint generated always as identity primary key,
  day           date not null,                      -- Vienna date
  kind          text not null,                      -- analyse | ask | filter | events | interest
  input_tokens  integer not null default 0,
  output_tokens integer not null default 0,
  searches      integer not null default 0,
  cost_usd      numeric(10, 6) not null default 0,
  created_at    timestamptz not null default now()
);
create index if not exists usage_log_day_idx on public.usage_log(day);

-- Lock the tables: only the server function (service role) may read or write.
alter table public.folders enable row level security;
alter table public.items   enable row level security;
alter table public.asks    enable row level security;
alter table public.taste   enable row level security;
alter table public.interests enable row level security;
alter table public.event_finds enable row level security;
alter table public.usage_log enable row level security;

-- Public bucket for cover images (file names are random and unguessable).
insert into storage.buckets (id, name, public)
values ('covers', 'covers', true)
on conflict (id) do nothing;

-- Starter topics (tabs) and their categories (only if there are no folders yet).
-- Rename, nest, re-icon or delete them in the app at any time.
do $$
declare c uuid; t uuid; s uuid; k uuid;
begin
  if exists (select 1 from public.folders) then return; end if;
  insert into public.folders (name, icon, position) values ('Cooking', 'cook', 1) returning id into c;
  insert into public.folders (name, parent_id) values
    ('Austrian & Alpine', c), ('Italian & Mediterranean', c), ('Asian', c), ('Curries & Noodles', c),
    ('Seafood & Fish', c), ('Meat & Poultry', c), ('Salads & Veg', c), ('Snacks & Sides', c), ('Baking & Sweets', c);
  insert into public.folders (name, icon, position) values ('Travel & Places', 'travel', 2) returning id into t;
  insert into public.folders (name, parent_id) values ('Argentina', t), ('Vienna', t);
  insert into public.folders (name, icon, position) values ('Sport & Outdoors', 'sport', 6) returning id into s;
  insert into public.folders (name, parent_id) values ('Cycling', s), ('Hiking', s), ('Training', s);
  insert into public.folders (name, icon, position) values ('Culture', 'culture', 8) returning id into k;
  insert into public.folders (name, parent_id) values ('Music', k), ('Art & Film', k);
  insert into public.folders (name, icon, position) values
    ('Events', 'events', 3), ('AI & Tech', 'ai', 4), ('Home & Interior', 'home', 5), ('Work & Business', 'work', 7), ('Style & Grooming', 'style', 9);
end $$;

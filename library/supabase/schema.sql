-- Our Library – database setup.
-- Paste this whole file into Supabase → SQL Editor → New query → Run.

create extension if not exists pgcrypto;

create table if not exists public.folders (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  parent_id  uuid references public.folders(id) on delete set null,
  icon       text,                                 -- icon shown in the menu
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

-- Newest posts of Instagram professional accounts (public data, shared by all spaces), kept a few hours.
create table if not exists ig_cache (
  username text primary key,
  at timestamptz not null default now(),
  posts jsonb not null default '[]',
  error text,
  name text
);
alter table ig_cache enable row level security; -- only the server (service role) reads it

-- Newer Supabase projects no longer grant table access automatically: let the server function in.
grant usage on schema public to service_role;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

-- Public bucket for cover images (file names are random and unguessable).
insert into storage.buckets (id, name, public)
values ('covers', 'covers', true)
on conflict (id) do nothing;

-- One library per person: every row belongs to a "space" (the name from the SPACE_CODES secret).
-- The server only ever reads and writes the rows of the person whose code was sent.
alter table public.folders     add column if not exists space text not null default 'main';
alter table public.items       add column if not exists space text not null default 'main';
alter table public.asks        add column if not exists space text not null default 'main';
alter table public.taste       add column if not exists space text not null default 'main';
alter table public.interests   add column if not exists space text not null default 'main';
alter table public.event_finds add column if not exists space text not null default 'main';
alter table public.usage_log   add column if not exists space text not null default 'main';
create index if not exists folders_space_idx     on public.folders(space);
create index if not exists items_space_idx       on public.items(space);
create index if not exists asks_space_idx        on public.asks(space);
create index if not exists interests_space_idx   on public.interests(space);
create index if not exists event_finds_space_idx on public.event_finds(space);
create index if not exists usage_log_space_idx   on public.usage_log(space, day);

-- Starter topics are created by the server the first time each person opens their library.

-- Places on the map: Instagram accounts with a fixed place, Google Maps lists and city research done in Claude.
create table if not exists public.map_places (
  id         uuid primary key default gen_random_uuid(),
  space      text not null default 'main',
  key        text not null,                          -- lower(name)|lower(city), one row per place
  city       text not null,
  name       text not null,
  cat        text not null default 'other',          -- restaurant | streetfood | cafe | bakery | bar | wine | listening | club | live | culture | market | popup | other
  area       text,
  address    text,
  lat        double precision,
  lng        double precision,
  instagram  text,
  website    text,
  source     text not null default 'claude',         -- instagram | google | claude
  list       text,                                   -- Google Maps list or research name
  note       text,
  created_at timestamptz not null default now(),
  unique (space, key)
);
create index if not exists map_places_space_city_idx on public.map_places(space, city);
alter table public.map_places enable row level security;
grant all on public.map_places to service_role;

-- Newest post date (for "posted recently") and the last 12 captions (to judge what an account posts about).
alter table public.ig_cache add column if not exists last_at timestamptz, add column if not exists sample jsonb;

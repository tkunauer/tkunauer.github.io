// Our Library – backend (Supabase Edge Function, Deno)
//
// One function serves the whole API. Each person has their own library ("space") and their
// own code, sent in the `x-space-code` header; there are no user accounts. Every table row
// carries the space it belongs to, and all reads and writes are limited to the caller's space.
// The Claude connector uses /mcp/<space code> instead (no header possible).
//
// AI: with ANTHROPIC_API_KEY set, the server analyses every new post right away (sorting, recipe,
// Küchenchef) and answers questions inside the app – Claude Haiku, roughly 0.1 cent per post or question.
// Without a key, the Claude app can do the same through the connector at /mcp/<space code>.
//
// Routes (all under /functions/v1/api):
//   GET    /library                 -> { folders, items, asks, ai }
//   POST   /ask                     { question, item_id? } -> { answer, sources }  (needs the API key)
//   POST   /queue/analyse           -> analyse up to 3 waiting posts (after an import)
//   POST   /filter                  { query?, interests?, tiles: [{ code, text }] } -> { keep, saved }  (Instagram Focus)
//   POST   /items                   { url | text, folder_id?, note? } -> item
//   PATCH  /items/:id               { folder_id?, title?, note?, caption?, recipe?, places?, tips?, chef? }
//   POST   /items/:id/reprocess     { caption? }  -> read the post again (optionally with pasted caption)
//   GET    /videos/pending          -> posts whose video still has to be read (video reader)
//   GET    /items/:id/video         -> the video file;  POST /items/:id/frames { frames, transcript } or { none: true }
//   DELETE /items/:id
//   POST   /import                  { entries: [{ url, collection, caption?, author? }] }  (Instagram data export)
//   POST   /queue/scrape            -> fetch captions + covers for up to 5 imported posts (free)
//   POST   /folders                 { name, parent_id?, icon?, position? }
//   PATCH  /folders/:id             { name?, parent_id?, icon?, position? }   (icon: key from the app's icon set; position: order in the menu)
//   DELETE /folders/:id             (items and sub-folders move to the parent)
//   GET    /events                  -> { prefs, finds, weekend, today, ai }  (starts the weekend preview on Thu–Sun)
//   GET    /places                  -> { places }   POST /places/import { city, source, list?, places, sources?, sites? }   DELETE /places/:id
//   POST   /events/find             { q, city?, from?, to?, web? } -> find  (Instagram posts + calendars; web: true adds the paid web search)
//   GET    /usage                   -> {today, month, limit, by_kind}   (estimated AI costs)
//   PATCH  /usage                   { daily_usd }                     (0 = no limit)
//   POST   /events/save             { event } -> item  (keep a found event in the library)
//   PATCH  /events/prefs            { city?, likes?, sources?, hashtags?, sites? }   (sources, hashtags, sites belong to the chosen city)
//   PATCH  /feeds                   { topic, city?, users }            (a creator list per topic and city for Instagram Focus; [] removes it)
//
// Secrets (Project Settings -> Edge Functions -> Secrets):
//   SPACE_CODES        one library per person: "name:code,name:code" (e.g. "tobias:abc…,anna:xyz…")
//   SPACE_CODE         older single-library setups: one code for the library "main"
//   CHEF_LOCATION      optional, default "Wien (Österreich)"
//   ANTHROPIC_API_KEY  Claude API key: automatic analysis and the in-app assistant (a few cents a month)

import { createClient } from "npm:@supabase/supabase-js@2";
import { AsyncLocalStorage } from "node:async_hooks";
import Anthropic from "npm:@anthropic-ai/sdk@1.16.0";
import { zodOutputFormat } from "npm:@anthropic-ai/sdk@1.16.0/helpers/zod";
import { z } from "npm:zod@4.6.7";

const raw = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

// Whose library a request works on. Set once per request; background work started from it keeps it.
const spaceStore = new AsyncLocalStorage<string>();
const currentSpace = () => spaceStore.getStore() ?? "main";

// Codes per person from the secrets: SPACE_CODES="tobias:code1,anna:code2" (or the older single SPACE_CODE).
const SPACES: { name: string; code: string }[] = [
  ...(Deno.env.get("SPACE_CODES") ?? "").split(",").map((p) => {
    const at = p.indexOf(":");
    return { name: p.slice(0, at).trim().toLowerCase(), code: p.slice(at + 1).trim().replace(/^["']|["']$/g, "") };
  }).filter((x) => /^[a-z0-9_-]{1,32}$/.test(x.name) && x.code.length >= 8),
  ...(Deno.env.get("SPACE_CODE") ? [{ name: "main", code: Deno.env.get("SPACE_CODE")! }] : []),
];
function spaceFor(raw: string) {
  // Forgiving input: spaces, quotes or a pasted "name:code" still work (never the whole list).
  let code = raw.trim().replace(/^["']|["']$/g, "").trim();
  if (!code.includes(",") && code.includes(":")) code = code.slice(code.indexOf(":") + 1).trim();
  let found: string | null = null;
  for (const s of SPACES) if (safeEqual(code, s.code)) found = s.name; // check every code, so timing says nothing
  return found;
}

// Every table query goes through here and only ever sees the current person's rows.
// deno-lint-ignore no-explicit-any
type Rows = any;
const withSpace = (rows: Rows) => (Array.isArray(rows) ? rows.map((r) => ({ ...r, space: currentSpace() })) : { ...rows, space: currentSpace() });
const db = {
  storage: raw.storage,
  from(table: string) {
    const q = raw.from(table);
    const space = currentSpace();
    return {
      select: <Q extends string = "*">(columns?: Q, opts?: { count?: "exact" | "planned" | "estimated"; head?: boolean }) => q.select<Q>(columns, opts).eq("space", space),
      insert: (rows: Rows) => q.insert(withSpace(rows)),
      upsert: (rows: Rows, opts?: { onConflict?: string }) => q.upsert(withSpace(rows), opts),
      update: (values: Rows) => q.update(values).eq("space", space),
      delete: () => q.delete().eq("space", space),
    };
  },
};
const anthropic = Deno.env.get("ANTHROPIC_API_KEY") ? new Anthropic() : null;
const MODEL = "claude-haiku-5-5";

// ---------------------------------------------------------------------------
// What the AI costs: every call is logged with its tokens, so the app can show
// the month's spending and stop at a daily limit.
// Claude Haiku 5.5: $0.10 per million input tokens, $0.50 per million output tokens; web search $10 per 1000.
// ---------------------------------------------------------------------------
const PRICE = { input: 0.10 / 1e6, output: 0.50 / 1e6, search: 10 / 1000 };
const DEFAULT_DAILY_USD = 0.5;
type Usage = { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number | null } | null };

async function track(kind: string, r: { usage?: Usage | null }) {
  const u = r.usage ?? {};
  const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  const output = u.output_tokens ?? 0;
  const searches = u.server_tool_use?.web_search_requests ?? 0;
  const cost = input * PRICE.input + output * PRICE.output + searches * PRICE.search;
  const { error } = await db.from("usage_log").insert({ day: viennaDate(), kind, input_tokens: input, output_tokens: output, searches, cost_usd: cost });
  if (error) console.warn("usage log failed", error.message);
}

async function dailyLimit() {
  const v = (await tasteRow()).prefs.limits?.daily_usd;
  return typeof v === "number" && isFinite(v) && v >= 0 ? v : DEFAULT_DAILY_USD;
}

async function spent(fromDay: string) {
  const { data } = await db.from("usage_log").select("kind,cost_usd,day").gte("day", fromDay);
  return data ?? [];
}

/** Stops new AI work once today's estimate reaches the daily limit (0 = no limit). */
async function checkBudget() {
  const limit = await dailyLimit();
  if (!limit) return;
  const today = (await spent(viennaDate())).reduce((n, r) => n + Number(r.cost_usd), 0);
  if (today >= limit) throw new Error(`Today's AI limit of $${limit.toFixed(2)} is used up – it starts again tomorrow. You can change it in Settings.`);
}

async function getUsage() {
  const today = viennaDate();
  const rows = await spent(today.slice(0, 8) + "01");
  const round = (n: number) => Math.round(n * 10000) / 10000;
  const byKind: Record<string, { calls: number; usd: number }> = {};
  rows.forEach((r) => { const k = byKind[r.kind] ??= { calls: 0, usd: 0 }; k.calls++; k.usd = round(k.usd + Number(r.cost_usd)); });
  const total = (xs: typeof rows) => round(xs.reduce((n, r) => n + Number(r.cost_usd), 0));
  return { today: total(rows.filter((r) => r.day === today)), month: total(rows), limit: await dailyLimit(), by_kind: byKind, ai: !!anthropic };
}

async function setUsageLimit(b: { daily_usd?: unknown }) {
  const v = Number(b.daily_usd);
  if (!isFinite(v) || v < 0 || v > 100) throw new Error("Please enter an amount between 0 and 100.");
  const row = await tasteRow();
  const prefs = { ...row.prefs, limits: { daily_usd: Math.round(v * 100) / 100 } };
  const { error } = await db.from("taste").upsert({ id: currentSpace(), prefs, updated_at: new Date().toISOString() });
  if (error) throw error;
  return await getUsage();
}
const BUCKET = "covers";
const CHEF_LOCATION = Deno.env.get("CHEF_LOCATION") ?? "Wien (Österreich)";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-space-code, mcp-protocol-version, mcp-session-id",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });
}

function safeEqual(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// deno-lint-ignore no-explicit-any
type Item = Record<string, any>;
type Folder = { id: string; name: string; parent_id: string | null };

// ---------------------------------------------------------------------------
// HTTP entry point
// ---------------------------------------------------------------------------
Deno.serve(async (req) => gzipped(req, await handle(req)));

/** Big JSON answers (the library, feeds) go out compressed when the caller accepts it – about a sixth of the size. */
async function gzipped(req: Request, res: Response) {
  if (!/\bgzip\b/.test(req.headers.get("accept-encoding") ?? "") || res.headers.has("content-encoding") || !(res.headers.get("content-type") ?? "").startsWith("application/json")) return res;
  const body = await res.text();
  const headers = new Headers(res.headers);
  if (body.length < 4096) return new Response(body, { status: res.status, headers });
  headers.set("content-encoding", "gzip");
  headers.append("vary", "accept-encoding");
  return new Response(new Blob([body]).stream().pipeThrough(new CompressionStream("gzip")), { status: res.status, headers });
}

async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (!SPACES.length) return json({ error: "SPACE_CODES secret is not set on the server" }, 500);

  const path = new URL(req.url).pathname.replace(/^.*?\/api(?=\/|$)/, "").replace(/\/+$/, "") || "/";
  const parts = path.split("/").filter(Boolean);

  // Claude connector (MCP). The space code is part of the URL.
  if (parts[0] === "mcp") {
    const mcpSpace = spaceFor(decodeURIComponent(parts[1] ?? ""));
    if (!mcpSpace) return json({ error: "Wrong space code" }, 401);
    return await spaceStore.run(mcpSpace, () => handleMcp(req));
  }

  // Health check of the Instagram connection: says only whether it works, never any data.
  if (req.method === "GET" && path === "/ig-check") return json(await igCheck());

  const space = spaceFor(req.headers.get("x-space-code") ?? "");
  if (!space) return json({ error: "Wrong space code" }, 401);
  const body = ["POST", "PATCH"].includes(req.method) ? await req.json().catch(() => ({})) : {};
  return await spaceStore.run(space, () => route(req, path, parts, body));
}

// deno-lint-ignore no-explicit-any
async function route(req: Request, path: string, parts: string[], body: any): Promise<Response> {
  try {
    if (req.method === "GET" && path === "/library") return json(await getLibrary());
    if (req.method === "POST" && path === "/queue/scrape") return json(await queueScrape());
    if (req.method === "POST" && path === "/import") return json(await importEntries(body));
    if (req.method === "POST" && path === "/queue/analyse") return json(await queueAnalyse());
    if (req.method === "POST" && path === "/ask") return json(await ask(body));
    if (req.method === "POST" && path === "/filter") return json(await filterTiles(body));
    if (req.method === "DELETE" && parts[0] === "asks" && parts[1]) return json(await deleteAsk(parts[1]));
    if (req.method === "GET" && path === "/taste") return json(await getTaste());
    if (req.method === "POST" && path === "/taste/import") return json(await importTaste(body));
    if (req.method === "POST" && path === "/taste/creator") return json(await setCreatorPref(body));
    if (req.method === "GET" && path === "/events") return json(await getEvents());
    if (req.method === "POST" && path === "/events/find") return json(await findEvents(body));
    if (req.method === "GET" && path === "/usage") return json(await getUsage());
    if (req.method === "PATCH" && path === "/usage") return json(await setUsageLimit(body));
    if (req.method === "POST" && path === "/events/save") return json(await saveEvent(body), 201);
    if (req.method === "PATCH" && path === "/events/prefs") return json(await setEventPrefs(body));
    if (req.method === "PATCH" && path === "/feeds") return json(await setFeed(body));
    if (req.method === "PUT" && path === "/feeds/order") return json(await orderFeeds(body));
    if (req.method === "POST" && path === "/feed") return json(await readFeed(body));
    if (req.method === "POST" && path === "/feed/check") return json(await checkEmbeds(body));
    if (req.method === "POST" && path === "/pulse") return json(await pulse(body));
    if (req.method === "GET" && path === "/crews") return json(await listCrews());
    if (req.method === "PATCH" && path === "/crews") return json(await setCrew(body));
    if (req.method === "GET" && path === "/places") return json(await listPlaces());
    if (req.method === "POST" && path === "/places/import") return json(await importPlaces(body));
    if (req.method === "DELETE" && parts[0] === "places" && parts[1]) return json(await deletePlace(parts[1]));
    if (parts[0] === "interests") {
      if (req.method === "POST" && parts.length === 1) return json(await createInterest(body), 201);
      if (req.method === "POST" && parts[2] === "more") return json(await moreIdeas(parts[1]));
      if (req.method === "PATCH" && parts[1]) return json(await updateInterest(parts[1], body));
      if (req.method === "DELETE" && parts[1]) return json(await deleteInterest(parts[1]));
    }

    if (req.method === "GET" && path === "/videos/pending") return json(await pendingVideos());
    if (req.method === "GET" && path === "/thumbs/pending") return json(await pendingThumbs());
    if (parts[0] === "items") {
      if (req.method === "POST" && parts.length === 1) return json(await createItem(body), 201);
      const id = parts[1];
      if (req.method === "POST" && parts[2] === "reprocess") return json(await reprocess(id, body));
      if (req.method === "GET" && parts[2] === "media") return json(await itemMedia(id));
      if (req.method === "GET" && parts[2] === "video") return await itemVideo(id);
      if (req.method === "POST" && parts[2] === "frames") return json(await itemFrames(id, body));
      if (req.method === "POST" && parts[2] === "thumb") return json(await saveThumb(id, body));
      if (req.method === "PATCH") return json(await updateItem(id, body));
      if (req.method === "DELETE") return json(await deleteItem(id));
    }

    if (parts[0] === "folders") {
      if (req.method === "POST" && parts.length === 1) return json(await createFolder(body), 201);
      const id = parts[1];
      if (req.method === "PATCH") return json(await updateFolder(id, body));
      if (req.method === "DELETE") return json(await deleteFolder(id));
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : (e as { message?: string })?.message ?? String(e) }, 400);
  }
}

// ---------------------------------------------------------------------------
// Library, folders, items
// ---------------------------------------------------------------------------
// A new person's library starts with these topics and categories (once; delete what you don't need).
const STARTER: [string, string | null, string[]][] = [
  ["Cooking", "cook", ["Austrian & Alpine", "Italian & Mediterranean", "Asian", "Curries & Noodles", "Seafood & Fish", "Meat & Poultry", "Salads & Veg", "Snacks & Sides", "Baking & Sweets"]],
  ["Travel & Places", "travel", ["Argentina", "Vienna"]],
  ["Events", "events", []],
  ["AI & Tech", "ai", []],
  ["Home & Interior", "home", []],
  ["Sport & Outdoors", "sport", ["Cycling", "Hiking", "Training"]],
  ["Work & Business", "work", []],
  ["Culture", "culture", ["Music", "Art & Film"]],
  ["Style & Grooming", "style", []],
];
async function ensureStarter() {
  const row = await tasteRow();
  if ((row.prefs as { seeded?: boolean }).seeded) return;
  const { count } = await db.from("folders").select("id", { count: "exact", head: true });
  if (!count) {
    for (const [k, [name, icon, subs]] of STARTER.entries()) {
      const { data: top, error } = await db.from("folders").insert({ name, icon, position: k + 1 }).select().single();
      if (error) throw error;
      if (subs.length) await db.from("folders").insert(subs.map((n) => ({ name: n, parent_id: top.id })));
    }
  }
  await db.from("taste").upsert({ id: currentSpace(), prefs: { ...row.prefs, seeded: true }, updated_at: new Date().toISOString() });
}

async function getLibrary() {
  await ensureStarter();
  const [folders, items, asks] = await Promise.all([
    db.from("folders").select("*").order("name"),
    db.from("items").select("*").order("created_at", { ascending: false }),
    db.from("asks").select("*").order("created_at", { ascending: false }).limit(30),
  ]);
  if (folders.error) throw folders.error;
  if (items.error) throw items.error;
  return { folders: folders.data, items: items.data, asks: asks.data ?? [], ai: anthropic ? "claude-api" : "claude-app", space: currentSpace() };
}

async function allFolders(): Promise<Folder[]> {
  const { data, error } = await db.from("folders").select("id,name,parent_id");
  if (error) throw error;
  return data ?? [];
}

function folderPath(folders: Folder[], id: string | null): string {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out: string[] = [];
  let cur = id ? byId.get(id) : undefined;
  let guard = 0;
  while (cur && guard++ < 30) { out.unshift(cur.name); cur = cur.parent_id ? byId.get(cur.parent_id) : undefined; }
  return out.join(" › ");
}

const alnum = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9äöüß]/g, "");

/** Find a folder for a path like "Recipes › Asian", "Recipes — Asian" or just "Asian". */
function findFolder(folders: Folder[], path: string | null | undefined): Folder | null {
  if (!path) return null;
  const segs = path.split(/\s*(?:›|>|\/|—|–|\s-\s)\s*/).map((s) => s.trim()).filter(Boolean);
  if (!segs.length) return null;
  const same = (a: string, b: string) => {
    const x = alnum(a), y = alnum(b);
    if (!x || !y) return false;
    if (x === y) return true;
    const [s, l] = x.length < y.length ? [x, y] : [y, x];
    return s.length >= 5 && l.startsWith(s); // tolerate shortened names like "Salads, Veg & …"
  };
  // Full path match first, then by the last segment anywhere in the tree.
  const full = folders.filter((f) => {
    const p = folderPath(folders, f.id).split(" › ");
    return p.length === segs.length && p.every((n, i) => same(n, segs[i]));
  });
  if (full.length) return full[0];
  const last = segs[segs.length - 1];
  const byName = folders.filter((f) => same(f.name, last));
  if (byName.length === 1) return byName[0];
  if (byName.length > 1 && segs.length > 1) {
    const parent = byName.find((f) => f.parent_id && same(folders.find((p) => p.id === f.parent_id)?.name ?? "", segs[segs.length - 2]));
    if (parent) return parent;
  }
  return byName[0] ?? null;
}

async function ensureFolderPath(folders: Folder[], path: string): Promise<Folder | null> {
  const found = findFolder(folders, path);
  if (found) return found;
  const segs = path.split(/\s*(?:›|>|\/|—|–|\s-\s)\s*/).map((s) => s.trim()).filter(Boolean);
  let parent: Folder | null = null;
  for (let i = 0; i < segs.length; i++) {
    const sub = segs.slice(0, i + 1).join(" › ");
    const existing = findFolder(folders, sub);
    if (existing && (i === 0 ? !existing.parent_id || segs.length === 1 : existing.parent_id === parent?.id)) { parent = existing; continue; }
    const created: Folder = await createFolder({ name: segs[i], parent_id: parent?.id ?? null });
    folders.push(created);
    parent = created;
  }
  return parent;
}

// A key from the app's icon set ("cook", "travel" …); older rows may still hold an emoji.
const cleanIcon = (v: unknown) => (typeof v === "string" && v.trim() ? (/^[a-z][a-z-]{0,23}$/.test(v.trim()) ? v.trim() : Array.from(v.trim()).slice(0, 4).join("")) : null);

async function createFolder(b: { name?: string; parent_id?: string | null; icon?: string | null; position?: number | null }) {
  const name = (b.name ?? "").trim().slice(0, 80);
  if (!name) throw new Error("Folder name is required");
  const { data, error } = await db.from("folders").insert({ name, parent_id: b.parent_id || null, icon: cleanIcon(b.icon), position: Number.isFinite(b.position) ? Math.round(Number(b.position)) : null }).select().single();
  if (error) throw error;
  return data;
}

async function updateFolder(id: string, b: { name?: string; parent_id?: string | null; icon?: string | null; position?: number | null }) {
  const patch: Record<string, unknown> = {};
  if (typeof b.name === "string" && b.name.trim()) patch.name = b.name.trim().slice(0, 80);
  if ("icon" in b) patch.icon = cleanIcon(b.icon);
  if ("position" in b) patch.position = Number.isFinite(b.position) ? Math.round(Number(b.position)) : null;
  if ("parent_id" in b) {
    if (b.parent_id && (await isDescendant(b.parent_id, id))) throw new Error("A folder can't be moved into itself");
    patch.parent_id = b.parent_id || null;
  }
  const { data, error } = await db.from("folders").update(patch).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

async function isDescendant(candidate: string, ancestor: string) {
  const parent = new Map((await allFolders()).map((f) => [f.id, f.parent_id]));
  let cur: string | null = candidate;
  while (cur) {
    if (cur === ancestor) return true;
    cur = parent.get(cur) ?? null;
  }
  return false;
}

async function deleteFolder(id: string) {
  const { data: folder, error } = await db.from("folders").select("*").eq("id", id).single();
  if (error) throw error;
  await db.from("items").update({ folder_id: folder.parent_id }).eq("folder_id", id);
  await db.from("folders").update({ parent_id: folder.parent_id }).eq("parent_id", id);
  await db.from("folders").delete().eq("id", id);
  return { ok: true };
}

const URL_RE = /https?:\/\/[^\s<>"']+/i;

type NewItem = {
  url?: string; text?: string; folder_id?: string | null; note?: string; caption?: string;
  // Sent by the Instagram Focus script, which sees the post while you're logged in:
  author?: string; image_url?: string; video_url?: string; fallback_text?: string;
};

async function createItem(b: NewItem) {
  const raw = `${b.url ?? ""} ${b.text ?? ""}`;
  const match = raw.match(URL_RE);
  if (!match) throw new Error("No link found");
  const url = cleanUrl(match[0]);
  const ig = instagramCode(url);

  // Already saved? Return the existing entry instead of a duplicate.
  const dup = ig
    ? await db.from("items").select("*").eq("ig_code", ig.code).limit(1)
    : await db.from("items").select("*").eq("url", url).limit(1);
  if (dup.data?.length) return { ...dup.data[0], duplicate: true };

  const { data, error } = await db.from("items").insert({
    url,
    source: ig ? "instagram" : "web",
    ig_code: ig?.code ?? null,
    folder_id: b.folder_id || null,
    auto_filed: !b.folder_id,
    note: (b.note ?? "").slice(0, 2000),
    caption: str(b.caption, 20000),
    author: str(b.author, 80),
    extra: pageExtra(b),
    status: "pending",
  }).select().single();
  if (error) throw error;

  // Fetching caption and cover is free; the AI step follows in the Claude app (or via the Claude API if set up).
  runInBackground(gather(data.id, str(b.caption, 20000)).then((ok) => { if (ok && anthropic) return analyseWithClaudeApi(data.id); }));
  return data;
}

function pageExtra(b: NewItem) {
  const httpsUrl = (u?: string) => (typeof u === "string" && /^https:\/\/[^\s]+$/.test(u) ? u.slice(0, 2000) : null);
  const extra = { image_url: httpsUrl(b.image_url), video_url: httpsUrl(b.video_url), fallback_text: str(b.fallback_text, 3000) };
  return extra.image_url || extra.video_url || extra.fallback_text ? extra : null;
}

async function updateItem(id: string, b: Record<string, unknown>) {
  const allowed = ["folder_id", "title", "note", "caption", "recipe", "places", "tips", "summary", "chef", "tags", "event"];
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (k in b) patch[k] = b[k];
  if ("folder_id" in patch) { patch.folder_id = patch.folder_id || null; patch.auto_filed = false; }
  if ("event" in patch) patch.event = normEvent(patch.event);
  const { data, error } = await db.from("items").update(patch).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

async function deleteItem(id: string) {
  const { data } = await db.from("items").select("cover_path,extra").eq("id", id).single();
  if (data?.cover_path) await db.storage.from(BUCKET).remove([data.cover_path]);
  if (data?.extra?.thumb_path) await db.storage.from(BUCKET).remove([data.extra.thumb_path]);
  const { error } = await db.from("items").delete().eq("id", id);
  if (error) throw error;
  return { ok: true };
}

async function reprocess(id: string, b: { caption?: string }) {
  const { data, error } = await db.from("items")
    .update({ status: "pending", error: null, content_type: null, ...(b.caption ? { caption: b.caption } : {}) })
    .eq("id", id).select().single();
  if (error) throw error;
  if (b.caption) {
    // Pasted caption: nothing to fetch, ready for the AI step right away.
    await db.from("items").update({ status: "waiting_ai" }).eq("id", id);
    if (anthropic) runInBackground(analyseWithClaudeApi(id));
    return { ...data, status: anthropic ? "processing" : "waiting_ai" };
  }
  runInBackground(gather(id, null).then((ok) => { if (ok && anthropic) return analyseWithClaudeApi(id); }));
  return data;
}

function runInBackground(p: Promise<unknown>) {
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p.catch((e) => console.error("background task failed", e)));
}

// ---------------------------------------------------------------------------
// Instagram data export import
// ---------------------------------------------------------------------------
// Collection names from the old account that don't match a folder by name: try the topic
// with the same first word ("Sport & Training" → Sport & Outdoors) or a known synonym.
const TOPIC_SYNONYMS: Record<string, string> = { kochen: "cooking", rezepte: "cooking", recipes: "cooking", recipe: "cooking", food: "cooking", reisen: "travel", wohnen: "home", interior: "home", ki: "ai", tech: "ai", musik: "culture", kultur: "culture", arbeit: "work", business: "work" };
function folderForCollection(folders: Folder[], col: string): Folder | null {
  const found = findFolder(folders, col);
  if (found) return found;
  const word = (s: string) => alnum(s.split(/[\s,&/›>—–-]+/).filter(Boolean)[0] ?? "");
  const w = word(col);
  const target = TOPIC_SYNONYMS[w] ?? w;
  if (!target) return null;
  return folders.find((f) => !f.parent_id && word(f.name) === target) ?? null;
}

type ImportEntry = {
  url?: string; collection?: string | null; caption?: string | null; author?: string | null;
  // Prepared import (analysed beforehand): folder path and the short analysis.
  folder?: string | null; saved_at?: string | null; title?: string | null; summary?: string | null;
  content_type?: string | null; tags?: unknown; tips?: unknown; places?: unknown; recipe?: unknown; chef?: unknown;
};
async function importEntries(b: { entries?: ImportEntry[] }) {
  const entries = (b.entries ?? []).slice(0, 500);
  const folders = await allFolders();
  const { data: existing } = await db.from("items").select("ig_code,url");
  const seen = new Set((existing ?? []).map((i) => i.ig_code || i.url));
  const folderFor = new Map<string, string | null>();
  const rows: Item[] = [];
  let skipped = 0;
  for (const e of entries) {
    const url = e.url ? cleanUrl(e.url) : null;
    if (!url) { skipped++; continue; }
    const ig = instagramCode(url);
    const key = ig?.code ?? url;
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key);
    let folderId: string | null = null;
    const col = (e.collection ?? "").trim();
    const preset = e.folder ? findFolder(folders, e.folder) ?? await ensureFolderPath(folders, e.folder) : null; // creates e.g. Travel & Places › Japan
    if (preset) folderId = preset.id;
    else if (col) {
      if (!folderFor.has(col)) folderFor.set(col, (folderForCollection(folders, col) ?? await ensureFolderPath(folders, col))?.id ?? null);
      folderId = folderFor.get(col) ?? null;
    }
    // Newer exports carry the caption and the owner, so the analysis works even if Instagram won't show the post.
    const caption = typeof e.caption === "string" && e.caption.trim() ? e.caption.trim().slice(0, 20000) : null;
    const author = typeof e.author === "string" && /^[\w.]{1,30}$/.test(e.author.trim()) ? e.author.trim() : null;
    const row: Item = { url, source: ig ? "instagram" : "web", ig_code: ig?.code ?? null, folder_id: folderId, auto_filed: !folderId, status: "pending", caption, author };
    const saved = str(e.saved_at, 40);
    // Always set: in a batch insert a missing column becomes null, not the table's default.
    row.created_at = saved && !Number.isNaN(Date.parse(saved)) ? new Date(saved).toISOString() : new Date().toISOString();
    // Already analysed: keep it; fetching the picture later marks it ready without the AI.
    const prepared = str(e.summary, 600) ? normalize({ title: e.title, summary: e.summary, content_type: e.content_type, tags: e.tags, tips: e.tips, places: e.places, recipe: e.recipe, chef: e.chef }) : null;
    // Recipes count as analysed only with ingredients and steps (those without go to the AI).
    if (prepared && (prepared.content_type !== "recipe" || (prepared.recipe?.ingredients.length && prepared.recipe.steps.length))) {
      Object.assign(row, { title: prepared.title, summary: prepared.summary, content_type: prepared.content_type, tags: prepared.tags, tips: prepared.tips, places: prepared.places,
        ...(prepared.recipe ? { recipe: prepared.recipe, chef: prepared.chef } : {}) });
    }
    rows.push(row);
  }
  for (let i = 0; i < rows.length; i += 100) {
    const { error } = await db.from("items").insert(rows.slice(i, i + 100));
    if (error) throw error;
  }
  return { imported: rows.length, skipped, folders_created: folders.length };
}

/** Fetch captions + covers for a few imported posts. Free; the app calls this in a loop. */
async function queueScrape() {
  const { data } = await db.from("items").select("id").eq("status", "pending").order("created_at").limit(5);
  for (const it of data ?? []) await gather(it.id, null);
  const { count } = await db.from("items").select("id", { count: "exact", head: true }).eq("status", "pending");
  return { done: (data ?? []).length, remaining: count ?? 0 };
}

// ---------------------------------------------------------------------------
// Gathering (free): caption, author, cover picture
// ---------------------------------------------------------------------------
function cleanUrl(u: string) {
  try {
    const url = new URL(u.replace(/[).,]+$/, ""));
    ["igsh", "igshid", "utm_source", "utm_medium", "utm_campaign", "img_index"].forEach((p) => url.searchParams.delete(p));
    return url.toString();
  } catch {
    return u;
  }
}

function instagramCode(u: string) {
  const m = u.match(/instagram\.com\/(?:[\w.]+\/)?(p|reel|reels|tv)\/([\w-]+)/i);
  return m ? { kind: m[1].toLowerCase().startsWith("reel") ? "reel" : "p", code: m[2] } : null;
}

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

async function fetchText(u: string) {
  const r = await fetch(u, { headers: { "user-agent": UA, "accept-language": "en,de;q=0.8,es;q=0.6" }, redirect: "follow" });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${u}`);
  return await r.text();
}

function decodeEntities(s: string) {
  return s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .trim();
}

function meta(html: string, prop: string) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, "i");
  const tag = html.match(re)?.[0];
  const content = tag?.match(/content=["']([^"']*)["']/i)?.[1];
  return content ? decodeEntities(content) : null;
}

type Scraped = { title: string | null; author: string | null; caption: string | null; image: string | null; jsonLdRecipe: unknown };

async function scrapeInstagram(code: string): Promise<Scraped> {
  const out: Scraped = { title: null, author: null, caption: null, image: null, jsonLdRecipe: null };
  // 1) Public embed page: contains the full caption and the cover image without login.
  try {
    const html = await fetchText(`https://www.instagram.com/p/${code}/embed/captioned/`);
    const capBlock = html.match(/<div class="Caption"[^>]*>([\s\S]*?)<div class="CaptionComments"/i)?.[1];
    if (capBlock) {
      out.author = decodeEntities(capBlock.match(/class="CaptionUsername"[^>]*>([\s\S]*?)<\/a>/i)?.[1] ?? "") || null;
      out.caption = decodeEntities(capBlock.replace(/<a class="CaptionUsername"[\s\S]*?<\/a>/i, "")) || null;
    }
    const img = html.match(/<img[^>]+class="[^"]*EmbeddedMediaImage[^"]*"[^>]*>/i)?.[0];
    out.image = img?.match(/src="([^"]+)"/i)?.[1]?.replace(/&amp;/g, "&") ?? null;
    if (!out.caption) {
      // Newer embed pages ship the data as escaped JSON.
      const t = html.match(/\\"edge_media_to_caption\\":\{\\"edges\\":\[\{\\"node\\":\{\\"text\\":\\"((?:[^"\\]|\\\\.)*?)\\"/);
      if (t) out.caption = JSON.parse(`"${t[1].replace(/\\\\/g, "\\")}"`);
    }
    if (!out.image) {
      const d = html.match(/\\"display_url\\":\\"(.*?)\\"/);
      if (d) out.image = JSON.parse(`"${d[1].replace(/\\\\/g, "\\")}"`);
    }
    if (!out.author) out.author = html.match(/\\"username\\":\\"([\w.]+)\\"/)?.[1] ?? null;
  } catch (e) {
    console.warn("embed fetch failed", e);
  }
  // 2) Fallback: OpenGraph tags of the post page (caption may be shortened).
  if (!out.caption || !out.image) {
    try {
      const html = await fetchText(`https://www.instagram.com/p/${code}/`);
      out.image ??= meta(html, "og:image");
      out.caption ??= meta(html, "og:description");
      out.title ??= meta(html, "og:title");
    } catch (e) {
      console.warn("post page fetch failed", e);
    }
  }
  return out;
}

async function scrapeWeb(url: string): Promise<Scraped> {
  const html = await fetchText(url);
  let jsonLdRecipe: unknown = null;
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const found = findRecipe(JSON.parse(m[1]));
      if (found) { jsonLdRecipe = found; break; }
    } catch { /* ignore broken JSON-LD */ }
  }
  const text = decodeEntities(
    html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<nav[\s\S]*?<\/nav>|<footer[\s\S]*?<\/footer>/gi, " "),
  ).replace(/\s+\n/g, "\n").replace(/[ \t]{2,}/g, " ").slice(0, 12000);
  return {
    title: meta(html, "og:title") ?? (decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "") || null),
    author: meta(html, "og:site_name"),
    caption: meta(html, "og:description") ? `${meta(html, "og:description")}\n\n${text}` : text,
    image: meta(html, "og:image"),
    jsonLdRecipe,
  };
}

// deno-lint-ignore no-explicit-any
function findRecipe(node: any): unknown {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) { for (const n of node) { const r = findRecipe(n); if (r) return r; } return null; }
  const t = node["@type"];
  if (t === "Recipe" || (Array.isArray(t) && t.includes("Recipe"))) return node;
  return findRecipe(node["@graph"]);
}

async function storeCover(itemId: string, imageUrl: string | null) {
  if (!imageUrl) return null;
  try {
    const r = await fetch(imageUrl, { headers: { "user-agent": UA } });
    if (!r.ok) throw new Error(`cover HTTP ${r.status}`);
    const type = (r.headers.get("content-type") ?? "image/jpeg").split(";")[0];
    if (!type.startsWith("image/")) throw new Error("cover is not an image");
    const bytes = new Uint8Array(await r.arrayBuffer());
    const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : "jpg";
    const path = `${itemId}-${crypto.randomUUID()}.${ext}`;
    const up = await db.storage.from(BUCKET).upload(path, bytes, { contentType: type, upsert: true });
    if (up.error) throw up.error;
    return path;
  } catch (e) {
    console.warn("cover store failed", e);
    return null;
  }
}

/** Fetch caption, author and cover. Returns true when there is text to analyse. */
async function gather(id: string, pastedCaption: string | null): Promise<boolean> {
  const { data: item, error } = await db.from("items").select("*").eq("id", id).single();
  if (error) throw error;
  await db.from("items").update({ status: "gathering" }).eq("id", id);
  try {
    const scraped: Scraped = item.source === "instagram"
      ? await scrapeInstagram(item.ig_code)
      : await scrapeWeb(item.url).catch(() => ({ title: null, author: null, caption: null, image: null, jsonLdRecipe: null }));
    // Caption read by the Instagram Focus script (logged in) beats the public page; the tile's alt text is the last resort.
    // The official API gives the full caption of professional accounts – used when it is longer (Focus sometimes only sees the start).
    const api = item.source === "instagram" && item.author ? await igPostByCode(String(item.author).replace(/^@/, ""), item.ig_code).catch((e) => { console.warn("ig caption", e instanceof Error ? e.message : e); return null; }) : null;
    // Without a pasted caption the longest one wins: Focus sometimes only sees the start ("… more").
    const longest = [item.caption, scraped.caption, api?.caption].filter((c): c is string => !!c && !!c.trim()).sort((x, y) => y.length - x.length)[0];
    const caption = pastedCaption ?? longest ?? item.extra?.fallback_text ?? null;
    if (item.source === "instagram") console.log("caption lengths", { focus: item.caption?.length ?? 0, embed: scraped.caption?.length ?? 0, api: api?.caption?.length ?? 0 });
    let cover_path = item.cover_path;
    const fresh = await storeCover(id, scraped.image ?? item.extra?.image_url ?? api?.image ?? null);
    if (fresh) {
      if (cover_path) await db.storage.from(BUCKET).remove([cover_path]);
      cover_path = fresh;
    }
    // What is said in the video (speech-to-text), once per post – many recipes are only spoken.
    let extra = scraped.jsonLdRecipe ? { ...(item.extra ?? {}), jsonld_recipe: scraped.jsonLdRecipe } : item.extra ?? null;
    if (api?.video && !item.extra?.transcript && Deno.env.get("OPENAI_API_KEY")) {
      const said = await transcribe(api.video).catch((e) => { console.warn("transcript", e instanceof Error ? e.message : e); return null; });
      if (said) extra = { ...(extra ?? {}), transcript: said };
    }
    // An Instagram post is analysed even without words: Claude also sees the picture.
    const hasText = !!caption || !!scraped.jsonLdRecipe || !!extra?.transcript || (item.source === "instagram" && !!cover_path);
    // Already analysed elsewhere (e.g. a prepared import): only the picture was missing.
    const done = !!item.content_type && !!item.summary;
    await db.from("items").update({
      caption,
      author: scraped.author ?? item.author,
      cover_path,
      title: item.title ?? scraped.title ?? null,
      extra,
      status: done ? "ready" : hasText ? "waiting_ai" : "needs_caption",
      error: done ? item.error ?? null : hasText ? null : "Couldn't read the caption automatically. Paste it in to extract the recipe or tips.",
    }).eq("id", id);
    return hasText && !done;
  } catch (e) {
    const done = !!item.content_type && !!item.summary;
    await db.from("items").update(done ? { status: "ready" } : { status: "error", error: e instanceof Error ? e.message : String(e) }).eq("id", id);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Analysis: shared instructions and saving results
// ---------------------------------------------------------------------------
const today = () => new Date().toLocaleDateString("de-AT", { timeZone: "Europe/Vienna", day: "numeric", month: "long", year: "numeric" });

const RULES = `Regeln:
- Arbeite nur mit dem gegebenen Text. Erfinde keine Orte oder Fakten; Zutaten, Mengen und Schritte ergänzt du nur nach der Rezept-Regel unten und kennzeichnest das.
- Schreibe Titel, Zusammenfassung, Rezept, Tipps und Tags auf Deutsch. Rechne Mengen in metrische Einheiten um (g, ml, EL, TL, °C). Fehlt eine Menge, setze quantity auf null.
- Ist das Rezept nur angedeutet ("Rezept in der Bio", nur im Video gesprochen), übernimm was da ist und setze complete auf false. Ein Rezept hat aber immer eine Zutatenliste mit Mengen und nummerierbare Schritte: Fehlen sie im Text, ergänzt du sie als erfahrener Koch passend zum Gericht (realistische Mengen für die genannte oder 2 Portionen) und schreibst in notes klar: „Zutaten und Schritte stehen nicht im Beitrag – vom Küchenchef ergänzt.“ Was im Text, in der Abschrift des Videos oder auf den Standbildern steht, hat immer Vorrang – nimm dann in notes auf, woher das Rezept stammt (z. B. „aus dem Video“).
- Wähle für folder den passendsten Ordner aus der Liste (den genauesten Unterordner) und schreib den Pfad exakt wie in der Liste. Passt keiner, leer lassen.
- Bei Rezepten füllst du "chef" als persönlicher Küchenchef des Paares: ein Restaurantkoch, dessen Ideen in einer normalen Haushaltsküche machbar bleiben. Standards: raffiniert, nichts Langweiliges; lokale und saisonale Produkte, gern etwas premium; möglichst viel vorbereitbar. Zuhause kocht das Paar in ${CHEF_LOCATION}, es ist aber oft auf Reisen: nenne regionale Produkte von dort, außer der Beitrag oder die Notiz nennt einen anderen Ort – dann passend zu diesem. Sag ehrlich, wenn etwas zu aufwendig, nicht saisonal oder riskant ist, immer mit Alternative. Das Originalrezept bleibt unverändert, Ideen kommen nur in "chef". Schreib "chef" knapp wie ein Koch am Pass: verdict ein Satz (höchstens 20 Wörter); upgrades, local_seasonal, prep_ahead je höchstens 3 Punkte mit höchstens 12 Wörtern; warnings nur echte Risiken, höchstens 2 kurze; storage_safety und leftovers je höchstens 2; season_note ein kurzer Satz; pairing höchstens 10 Wörter. Keine Füllwörter, keine Wiederholungen.
- Bei Orten (places) gibst du immer das Land an (country, auf Englisch wie die Länder-Ordner, z. B. „Japan“, „Austria“, „Spain“), wenn es aus dem Text oder der Stadt eindeutig hervorgeht.
- Ohne Rezept: recipe und chef sind null, und du hältst dich kurz: summary höchstens 2 Sätze, tips nur das Wichtigste (höchstens 5 kurze Punkte), höchstens 6 tags. Bei Rezepten dagegen vollständig und gründlich.
- Kündigt der Beitrag eine Veranstaltung an (Party, Club, Konzert, Live-Musik, Food-Pop-up, Markt, Festival, Ausstellung …), ist content_type "event" und du füllst "event": name; kind (club|party|concert|live_music|food|market|festival|culture|other); starts und ends als Ortszeit im Format JJJJ-MM-TTTHH:MM, ohne Uhrzeit nur JJJJ-MM-TT – das Jahr leitest du vom heutigen Datum ab (nächstes Vorkommen); date_text so wie im Beitrag; venue, address, city; price; url (Tickets oder Infos, nur wenn genannt); recurring (z. B. „jeden Samstag“); summary (ein Satz). Nennt der Beitrag mehrere Termine, nimm den nächsten und liste die anderen unter tips. Ordner: Events, falls vorhanden. Sonst ist event null.`;

function postText(item: Item, folders: Folder[], maxCaption: number) {
  const jsonld = item.extra?.jsonld_recipe ? `Strukturierte Rezeptdaten der Seite:\n${JSON.stringify(item.extra.jsonld_recipe).slice(0, maxCaption)}` : "";
  return [
    `Quelle: ${item.source === "instagram" ? "Instagram-Beitrag" : "Webseite"} – ${item.url}`,
    item.author ? `Autor: ${item.author}` : "",
    item.note ? `Notiz des Paares: ${item.note}` : "",
    jsonld,
    `Text des Beitrags:\n${String(item.caption ?? "").slice(0, maxCaption)}`,
    item.extra?.transcript ? `Im Video gesprochen (automatische Abschrift):\n${String(item.extra.transcript).slice(0, maxCaption)}` : "",
  ].filter(Boolean).join("\n");
}

function folderList(folders: Folder[]) {
  return folders.map((f) => "- " + folderPath(folders, f.id)).sort().join("\n");
}

const str = (v: unknown, max = 2000) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const arr = (v: unknown) => (Array.isArray(v) ? v : []);
const strs = (v: unknown, n = 12) => arr(v).map((x) => str(x, 600)).filter((x): x is string => !!x).slice(0, n);
const oneOf = <T extends string>(v: unknown, opts: readonly T[], d: T | null = null) => (opts as readonly string[]).includes(v as string) ? v as T : d;

const COURSES = ["Vorspeise", "Suppe", "Zwischengang", "Hauptgang", "Beilage", "Dessert", "Snack", "Frühstück", "Getränk"] as const;

/** Bring Claude's answer (connector or API) into the stored shape. */
function normalize(x: Item) {
  const r = x.recipe && typeof x.recipe === "object" ? x.recipe : null;
  const recipe = r ? {
    servings: str(r.servings, 40), total_time: str(r.total_time, 40), notes: str(r.notes),
    complete: r.complete !== false,
    ingredients: arr(r.ingredients).map((i: Item) => typeof i === "string"
      ? { quantity: null, item: i, group: null }
      : { quantity: str(i?.quantity, 60), item: str(i?.item, 300) ?? "", group: str(i?.group, 80) }).filter((i) => i.item).slice(0, 80),
    steps: strs(r.steps, 60),
  } : null;
  const c = recipe && x.chef && typeof x.chef === "object" ? x.chef : null;
  const chef = c ? {
    verdict: str(c.verdict) ?? "",
    refinement: oneOf(c.refinement, ["raffiniert", "solide", "eher langweilig"] as const, "solide"),
    difficulty: oneOf(c.difficulty, ["einfach", "mittel", "aufwendig"] as const, "mittel"),
    active_time: str(c.active_time, 40),
    course: oneOf(c.course, COURSES, "Hauptgang"),
    upgrades: strs(c.upgrades, 5),
    local_seasonal: arr(c.local_seasonal).map((l: Item) => ({ ingredient: str(l?.ingredient, 120) ?? "", suggestion: str(l?.suggestion, 400) ?? "" })).filter((l) => l.ingredient && l.suggestion).slice(0, 5),
    in_season_now: c.in_season_now !== false,
    season_note: str(c.season_note, 400) ?? "",
    prep_ahead: arr(c.prep_ahead).map((p: Item) => ({ what: str(p?.what, 300) ?? "", when: str(p?.when, 80) ?? "", how: str(p?.how, 200) })).filter((p) => p.what).slice(0, 6),
    storage_safety: strs(c.storage_safety, 5), leftovers: strs(c.leftovers, 5), warnings: strs(c.warnings, 5),
    pairing: str(c.pairing, 300),
  } : null;
  return {
    title: str(x.title, 140),
    summary: str(x.summary, 600),
    content_type: oneOf(x.content_type, ["recipe", "places", "tips", "event", "other"] as const, recipe ? "recipe" : x.event ? "event" : "other"),
    folder: str(x.folder ?? x.folder_path, 200),
    tags: strs(x.tags, 8).map((t) => t.toLowerCase()),
    recipe,
    places: arr(x.places).map((p: Item) => ({ name: str(p?.name, 120) ?? "", city: str(p?.city, 80), country: str(p?.country, 60), area: str(p?.area, 120), kind: str(p?.kind, 60), note: str(p?.note, 400) })).filter((p) => p.name).slice(0, 30),
    tips: strs(x.tips, 15),
    chef,
    event: normEvent(x.event),
  };
}

const EVENT_KINDS = ["club", "party", "concert", "live_music", "food", "market", "festival", "culture", "other"] as const;
const LOCAL_DT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;
type EventData = ReturnType<typeof normEvent>;

function normEvent(e: unknown) {
  if (!e || typeof e !== "object") return null;
  const x = e as Item;
  const when = (v: unknown) => { const t = str(v, 16); return t && LOCAL_DT.test(t) ? t : null; };
  const link = (v: unknown) => { const t = str(v, 2000); return t && /^https?:\/\/\S+$/.test(t) ? t : null; };
  const ev = {
    name: str(x.name, 160), kind: oneOf(x.kind, EVENT_KINDS, "other"),
    starts: when(x.starts), ends: when(x.ends), date_text: str(x.date_text, 120),
    venue: str(x.venue, 160), address: str(x.address, 200), city: str(x.city, 80),
    price: str(x.price, 80), url: link(x.url ?? x.ticket_url), recurring: str(x.recurring, 120), summary: str(x.summary, 400),
  };
  return ev.name || ev.starts || ev.date_text ? ev : null;
}

async function applyAnalysis(id: string, raw: Item, opts: { forceFolder?: boolean } = {}) {
  const { data: item, error } = await db.from("items").select("*").eq("id", id).single();
  if (error) throw error;
  const x = normalize(raw);
  const folders = await allFolders();
  let folder = x.folder ? findFolder(folders, x.folder) : null;
  if (!folder && x.content_type === "event") { const id = await eventsFolder(); folder = (await allFolders()).find((f) => f.id === id) ?? null; }
  const tags = x.chef ? Array.from(new Set([...x.tags, (x.chef.course ?? "hauptgang").toLowerCase()])) : x.tags;
  const patch: Item = {
    title: x.title ?? item.title,
    summary: x.summary,
    content_type: x.content_type,
    recipe: x.recipe,
    places: x.places,
    tips: x.tips,
    tags,
    chef: x.chef,
    event: x.event,
    status: "ready",
    error: x.recipe && !x.recipe.complete ? "The recipe seems incomplete in the caption (maybe spoken in the video). You can add the missing parts by editing." : null,
  };
  if (folder && (opts.forceFolder || (item.auto_filed && !item.folder_id))) { patch.folder_id = folder.id; patch.auto_filed = !opts.forceFolder; }
  const { data, error: e2 } = await db.from("items").update(patch).eq("id", id).select().single();
  if (e2) throw e2;
  return { item: data, folder: folder ? folderPath(await allFolders(), folder.id) : null };
}

// --- Server-side analysis with the Claude API ------------------------------------
// The API allows at most 16 nullable fields per schema, so text fields that may be unknown are plain strings
// ("" = unknown; str() turns that into null). Only the big optional blocks stay nullable.
const opt = () => z.string().describe("Leerer String, wenn unbekannt");
const Extraction = z.object({
  title: z.string(),
  summary: z.string(),
  content_type: z.enum(["recipe", "places", "tips", "event", "other"]),
  folder: opt(),
  tags: z.array(z.string()),
  recipe: z.object({
    servings: opt(), total_time: opt(), notes: opt(), complete: z.boolean(),
    ingredients: z.array(z.object({ quantity: opt(), item: z.string(), group: opt() })),
    steps: z.array(z.string()),
  }).nullable(),
  places: z.array(z.object({ name: z.string(), city: opt(), country: opt(), area: opt(), kind: opt(), note: opt() })),
  tips: z.array(z.string()),
  chef: z.object({
    verdict: z.string(), refinement: z.enum(["raffiniert", "solide", "eher langweilig"]), difficulty: z.enum(["einfach", "mittel", "aufwendig"]),
    active_time: opt(), course: z.enum(COURSES), upgrades: z.array(z.string()),
    local_seasonal: z.array(z.object({ ingredient: z.string(), suggestion: z.string() })),
    in_season_now: z.boolean(), season_note: z.string(),
    prep_ahead: z.array(z.object({ what: z.string(), when: z.string(), how: opt() })),
    storage_safety: z.array(z.string()), leftovers: z.array(z.string()), warnings: z.array(z.string()), pairing: opt(),
  }).nullable(),
  event: z.lazy(() => EventShapeFlat).nullable(),
});

let extractionSchema = "";
const EXTRACTION_SCHEMA_GET = () => extractionSchema || (extractionSchema = JSON.stringify(z.toJSONSchema(Extraction)));
/** Claude sometimes answers in the schema's own shape ({ properties: {...} }) – take the values out. */
function unwrapAnswer(x: Item | null): Item | null {
  if (!x) return null;
  if (!x.title && !x.summary && x.properties && typeof x.properties === "object") return x.properties as Item;
  return x;
}
/** The first JSON object in a text (also inside a ```json block). */
function readJson(t: string): Item | null {
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { const v = JSON.parse(t.slice(a, b + 1)); return v && typeof v === "object" ? v as Item : null; } catch (_) { return null; }
}

function b64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function analyseWithClaudeApi(id: string, frames: string[] = []) {
  if (!anthropic) return;
  try {
    await checkBudget();
    await db.from("items").update({ status: "processing" }).eq("id", id);
    const { data: item } = await db.from("items").select("*").eq("id", id).single();
    const folders = await allFolders();
    // Without stills from the video, Claude at least sees the cover picture.
    if (!frames.length && item?.cover_path) {
      const { data: pic } = await db.storage.from(BUCKET).download(item.cover_path);
      if (pic && pic.size < 4_000_000 && /jpe?g/i.test(pic.type || item.cover_path)) frames = [b64(new Uint8Array(await pic.arrayBuffer()))];
    }
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: `Du ordnest gespeicherte Instagram-Beiträge und Webseiten für die private Library eines Paares.\n${RULES}`,
      // The schema is too large for constrained output (the API refuses its grammar), so it is described
      // in the prompt and the answer is read leniently (normalize() accepts missing or extra fields).
      output_config: { effort: "medium" },
      messages: [{ role: "user", content: [
        // Stills from the video, in order: on-screen text, ingredients, steps.
        ...frames.map((data) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data } })),
        { type: "text" as const, text: (frames.length === 1 ? "Oben: das Titelbild des Beitrags.\n\n" : frames.length ? `Oben: ${frames.length} Standbilder aus dem Video, in zeitlicher Reihenfolge. Lies eingeblendete Texte (Zutaten, Mengen, Temperaturen) und erkenne die Arbeitsschritte daraus.\n\n` : "")
          + `Antworte ausschließlich mit einem JSON-Objekt mit deinen Werten (nicht mit dem Schema selbst, ohne Markdown-Codeblock). Es muss diesem JSON-Schema entsprechen; title und summary sind immer gefüllt:\n${EXTRACTION_SCHEMA_GET()}\n\nHeute: ${today()}\n\nOrdner:\n${folderList(folders) || "(noch keine)"}\n\nBeitrag:\n${postText(item!, folders, 15000)}` },
      ] }],
    });
    await track("analyse", response);
    if (response.stop_reason === "refusal") throw new Error("The AI declined to process this post.");
    if (response.stop_reason === "max_tokens") throw new Error("The post was too long to process.");
    const text = response.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
    const parsed = unwrapAnswer(readJson(text));
    if (!parsed || (!str(parsed.title) && !str(parsed.summary))) { console.warn("analysis answer", text.slice(0, 600)); throw new Error("Could not read the AI's answer."); }
    await applyAnalysis(id, parsed);
  } catch (e) {
    let msg = e instanceof Error ? e.message : String(e);
    if (e instanceof Anthropic.AuthenticationError) msg = "Claude API key is invalid.";
    else if (e instanceof Anthropic.RateLimitError) msg = "Claude API is busy – try again in a minute.";
    else if (e instanceof Anthropic.APIError) msg = `Claude API error: ${e.message}`;
    await db.from("items").update({ status: "waiting_ai", error: msg }).eq("id", id);
  }
}

/** Analyse a few waiting posts (used after an import; new saves are analysed automatically). */
async function queueAnalyse() {
  if (!anthropic) throw new Error("No Claude API key on the server (secret ANTHROPIC_API_KEY).");
  const { data } = await db.from("items").select("id,status").in("status", ["waiting_ai", "pending"]).order("created_at").limit(3);
  await Promise.all((data ?? []).map(async (it) => {
    const ok = it.status === "pending" ? await gather(it.id, null) : true;
    if (ok) await analyseWithClaudeApi(it.id);
  }));
  const { count } = await db.from("items").select("id", { count: "exact", head: true }).in("status", ["waiting_ai", "pending"]);
  return { done: (data ?? []).length, remaining: count ?? 0 };
}

// ---------------------------------------------------------------------------
// In-app assistant: answer a question from the saved posts
// ---------------------------------------------------------------------------
const ASK_SYSTEM = `Du bist der Assistent der gemeinsamen Library eines Paares: gespeicherte Instagram-Beiträge und Webseiten zu Kochen, Reisen, AI, Interior, Mode, Sport und mehr.
Bei Kochfragen denkst du wie ihr persönlicher Küchenchef: raffiniert, nichts Langweiliges, lokal und saisonal (zuhause sind sie in ${CHEF_LOCATION}, oft aber auf Reisen – nennt die Frage einen Ort, gilt der), möglichst viel vorbereitbar, ehrlich bei Aufwand, Saison und Risiken – immer mit Alternative.
Antworte in der Sprache der Frage, kurz und konkret. Stütze dich auf die Einträge aus der Library und nenne die Titel, die du verwendest. Steht etwas nicht in den Einträgen, sag das offen; allgemeines Kochwissen darfst du ergänzen, aber kennzeichne es als solches.
Format: kurze Absätze, Aufzählungen mit "- ", Wichtiges mit **fett**. Keine Überschriften, keine Tabellen.`;

async function ask(b: { question?: string; item_id?: string }) {
  const question = str(b.question, 800);
  if (!question) throw new Error("Please type a question.");
  if (!anthropic) throw new Error("The assistant needs the Claude API key on the server (secret ANTHROPIC_API_KEY).");
  const [{ data: items }, folders] = await Promise.all([db.from("items").select("*").eq("status", "ready"), allFolders()]);
  const all = items ?? [];
  const focus = b.item_id ? all.find((i) => i.id === b.item_id) : null;
  let hits = rank(all, folders, question, 8).filter((i) => i !== focus);
  if (!hits.length && !focus) {
    const recent = [...all].sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)));
    hits = recent.slice(0, 8);
  }
  const sources = [...(focus ? [focus] : []), ...hits].slice(0, 8);
  const context = sources.map((i, n) => `[${n + 1}] ${condensed(i, folders, i === focus ? 4000 : 1200)}`).join("\n\n");
  const taste = tasteSummary(await getTaste().catch(() => null));
  await checkBudget();
  try {
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 4000,
      system: ASK_SYSTEM,
      output_config: { effort: "low" },
      messages: [{
        role: "user",
        content: `Heute ist der ${today()}.\n${focus ? `Die Frage bezieht sich auf Eintrag [1].\n` : ""}\nEinträge aus der Library:\n${context || "(Die Library ist noch leer.)"}\n\nOrdner der Library:\n${folderList(folders)}\n${taste ? `\nWas die beiden mögen (aus ihrem Instagram-Verlauf; nutze es für Empfehlungen und neue Inspiration, nenne passende Creator mit @):\n${taste}\n` : ""}\nFrage: ${question}`,
      }],
    });
    await track("ask", response);
    if (response.stop_reason === "refusal") throw new Error("The assistant declined to answer this question.");
    const answer = response.content.flatMap((blk) => (blk.type === "text" ? [blk.text] : [])).join("\n").trim();
    if (!answer) throw new Error("The assistant gave no answer – please try again.");
    const { data, error } = await db.from("asks").insert({
      question, answer, item_id: focus?.id ?? null, sources: sources.map((i) => ({ id: i.id, title: i.title })),
    }).select().single();
    if (error) throw error;
    return data;
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error("Claude API key is invalid.");
    if (e instanceof Anthropic.RateLimitError) throw new Error("The assistant is busy – try again in a minute.");
    if (e instanceof Anthropic.APIError) throw new Error(`Claude API error: ${e.message}`);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Instagram Focus: which search results are worth seeing
// ---------------------------------------------------------------------------
const FilterResult = z.object({ keep: z.array(z.string()) });

async function filterTiles(b: { query?: string; interests?: string; tiles?: { code?: string; text?: string }[] }) {
  const tiles = (b.tiles ?? [])
    .map((t) => ({ code: String(t.code ?? "").replace(/[^\w-]/g, "").slice(0, 40), text: String(t.text ?? "").replace(/\s+/g, " ").slice(0, 400) }))
    .filter((t) => t.code).slice(0, 40);
  if (!tiles.length) return { keep: [], saved: [] };
  const [{ data: known }, taste] = await Promise.all([
    db.from("items").select("ig_code").in("ig_code", tiles.map((t) => t.code)),
    getTaste().catch(() => null),
  ]);
  const saved = (known ?? []).map((k) => k.ig_code);
  // Posts by your favourite creators always stay. Instagram's image text usually reads "Photo by <name> …".
  const favNames = (taste?.creators ?? []).filter((c) => !c.hidden && (c.pinned || c.score >= 6)).slice(0, 200).map((c) => c.u.toLowerCase());
  const fav = tiles.filter((t) => {
    const low = t.text.toLowerCase();
    return favNames.some((u) => new RegExp(`(^|[^\\w.])@?${u.replace(/\./g, "\\.")}(?![\\w]|\\.[\\w])`).test(low));
  }).map((t) => t.code);
  if (!anthropic) return { keep: tiles.map((t) => t.code), saved, fav, filtered: false };
  try { await checkBudget(); } catch { return { keep: tiles.map((t) => t.code), saved, fav, filtered: false, limit: true }; }
  const query = str(b.query, 200);
  const learned = taste?.topics.length ? taste.topics.slice(0, 12).map((t) => t.name).join(", ") : "";
  const interests = [str(b.interests, 600), learned].filter(Boolean).join("; ") || "Kochen und Rezepte, Reisen, praktische AI-Tipps, Interior, Sport";
  try {
    const response = await anthropic.messages.parse({
      model: MODEL,
      max_tokens: 2000,
      output_config: { effort: "low", format: zodOutputFormat(FilterResult) },
      system: "Du filterst Instagram-Suchergebnisse für jemanden, der Instagram nur gezielt nutzen will: Inhalte, die weiterbilden, Rezepte, Reiseideen, praktische Tipps. Aussortieren: Memes, Clickbait, Werbung, Gewinnspiele, Drama, Promi-Klatsch und alles, was nicht zur Suche passt. Im Zweifel behalten.",
      messages: [{
        role: "user",
        content: `${query ? `Gesucht wird: ${query}\n` : `Keine Suche, Interessen: ${interests}\n`}Gib in "keep" die Codes der Beiträge zurück, die passen.\n\n${tiles.map((t) => `${t.code}: ${t.text || "(kein Text)"}`).join("\n")}`,
      }],
    });
    await track("filter", response);
    if (response.stop_reason === "refusal" || !response.parsed_output) return { keep: tiles.map((t) => t.code), saved, fav, filtered: false };
    const valid = new Set(tiles.map((t) => t.code));
    const keep = new Set(response.parsed_output.keep.filter((c) => valid.has(c)));
    fav.forEach((c) => keep.add(c));
    return { keep: [...keep], saved, fav, filtered: true };
  } catch (e) {
    console.warn("filter failed", e);
    return { keep: tiles.map((t) => t.code), saved, fav, filtered: false };
  }
}

// ---------------------------------------------------------------------------
// Taste: which creators and topics you like
// ---------------------------------------------------------------------------
type Signal = { u: string; saved: number; liked: number; commented: number; searched: number; following: number; last: number | null; cols: Record<string, number> };
type CityLists = { sources: string[]; hashtags: string[]; sites?: string[] };
type Feed = { topic: string; city?: string | null; users: string[] };
// sources/hashtags belong to the current city; every city keeps its own lists in "cities" (home and trips).
type EventPrefs = { city?: string; likes?: string; sources?: string[]; hashtags?: string[]; cities?: Record<string, CityLists & { name: string }> };
type TasteRow = { creators: Signal[]; topics: string[]; searches: string[]; prefs: { pinned?: string[]; hidden?: string[]; events?: EventPrefs; feeds?: Feed[]; limits?: { daily_usd?: number } }; imported_at: string | null };
const USER_RE = /^[a-z0-9._]{1,30}$/;
const num = (v: unknown, max = 100000) => (typeof v === "number" && isFinite(v) && v > 0 ? Math.min(Math.round(v), max) : 0);

// Points per signal. Saving and commenting say more than a quick like.
const WEIGHTS = { saved: 4, library: 4, commented: 3, searched: 2, liked: 1.5, following: 1 };
// Likes come by the thousand and mostly from scrolling, so each further like counts less:
// 1 like ≈ 1.5, 10 ≈ 10, 1000 ≈ 30 – a handful of saved posts still beats a meme page you liked all day.
const likeScore = (n: number) => (n > 0 ? WEIGHTS.liked * 2 * Math.log2(1 + n) : 0);

async function tasteRow(): Promise<TasteRow> {
  const { data } = await db.from("taste").select("*").eq("id", currentSpace()).maybeSingle();
  return {
    creators: arr(data?.creators) as Signal[], topics: strs(data?.topics, 200), searches: strs(data?.searches, 200),
    prefs: (data?.prefs ?? {}) as TasteRow["prefs"], imported_at: data?.imported_at ?? null,
  };
}

async function getTaste() {
  const [row, { data: libItems }, folders, { data: interestRows }] = await Promise.all([
    tasteRow(), db.from("items").select("author, folder_id, created_at").not("author", "is", null), allFolders(),
    db.from("interests").select("*").order("created_at", { ascending: false }),
  ]);
  const interests = interestRows ?? [];
  const byId = new Map(folders.map((f) => [f.id, f]));
  const rootName = (id: string | null) => {
    let f = id ? byId.get(id) : undefined, guard = 0;
    while (f?.parent_id && guard++ < 20) f = byId.get(f.parent_id);
    return f?.name ?? null;
  };
  const pinned = new Set(row.prefs.pinned ?? []), hidden = new Set(row.prefs.hidden ?? []);
  type C = Signal & { library: number; areas: Record<string, number> };
  const all = new Map<string, C>();
  const get = (u: string) => {
    let c = all.get(u);
    if (!c) all.set(u, c = { u, saved: 0, liked: 0, commented: 0, searched: 0, following: 0, last: null, cols: {}, library: 0, areas: {} });
    return c;
  };
  for (const s of row.creators) {
    const c = get(s.u);
    Object.assign(c, s, { library: 0, areas: {} });
    // Collection names → your top-level folders ("Recipes — Asian" → Recipes).
    for (const [col, n] of Object.entries(s.cols ?? {})) {
      const area = rootName(findFolder(folders, col)?.id ?? null) ?? col;
      c.areas[area] = (c.areas[area] ?? 0) + n;
    }
  }
  for (const i of libItems ?? []) {
    const u = String(i.author).toLowerCase().replace(/^@/, "");
    if (!USER_RE.test(u)) continue;
    const c = get(u);
    c.library++;
    const t = Date.parse(i.created_at) / 1000;
    if (!c.last || t > c.last) c.last = t;
    const area = rootName(i.folder_id);
    if (area) c.areas[area] = (c.areas[area] ?? 0) + 1;
  }
  const now = Date.now() / 1000;
  const creators = [...all.values()].map((c) => {
    const raw = WEIGHTS.saved * c.saved + WEIGHTS.library * c.library + WEIGHTS.commented * c.commented +
      WEIGHTS.searched * c.searched + likeScore(c.liked) + WEIGHTS.following * c.following;
    // Recent interest counts more: halves every two years, never below 40 %.
    const years = c.last ? Math.max(0, (now - c.last) / (365 * 86400)) : 0;
    const score = Math.round(raw * Math.max(0.4, Math.pow(0.5, years / 2)) * 10) / 10;
    const area = Object.entries(c.areas).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return {
      u: c.u, score, area, saved: c.saved, liked: c.liked, commented: c.commented, searched: c.searched,
      following: c.following > 0, library: c.library, last: c.last, pinned: pinned.has(c.u), hidden: hidden.has(c.u),
    };
  }).filter((c) => c.score > 0 || c.pinned)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.score - a.score)
    .slice(0, 1500);

  // Topics: your folders by how much you saved there, then what Instagram had inferred.
  const areaCount = new Map<string, number>();
  for (const c of creators) if (c.area && !c.hidden) areaCount.set(c.area, (areaCount.get(c.area) ?? 0) + c.score);
  const topics = [
    ...interests.filter((i) => i.status === "active").map((i) => ({ name: i.name, weight: 0, source: "interest" })),
    ...[...areaCount.entries()].sort((a, b) => b[1] - a[1]).map(([name, w]) => ({ name, weight: Math.round(w), source: "saved" })),
    ...row.topics.map((name) => ({ name, weight: 0, source: "instagram" })),
  ];
  return { creators, topics, searches: row.searches.slice(0, 60), interests, events: eventPrefsOut(row.prefs.events), feeds: feedsOut(row.prefs), imported_at: row.imported_at };
}

function tasteSummary(t: Awaited<ReturnType<typeof getTaste>> | null) {
  if (!t || (!t.creators.length && !t.topics.length && !(t.interests ?? []).length)) return "";
  const top = t.creators.filter((c) => !c.hidden).slice(0, 40).map((c) => `@${c.u}${c.area ? ` (${c.area})` : ""}`).join(", ");
  const active = (t.interests ?? []).filter((i) => i.status === "active");
  const lines = [
    active.length && `Aktuelle (neue) Interessen – haben gerade Vorrang: ${active.map((i) => `${i.name}${i.goal ? ` („${String(i.goal).slice(0, 160)}“)` : ""}`).join("; ")}`,
    top && `Lieblings-Creator: ${top}`,
    t.topics.length && `Themen: ${t.topics.slice(0, 25).map((x) => x.name).join(", ")}`,
    t.searches.length && `Frühere Suchen: ${t.searches.slice(0, 20).join(", ")}`,
  ].filter(Boolean);
  return lines.join("\n").slice(0, 3500);
}

async function importTaste(b: { creators?: unknown[]; topics?: unknown[]; searches?: unknown[] }) {
  const creators: Signal[] = [];
  const seen = new Set<string>();
  for (const raw of arr(b.creators).slice(0, 20000)) {
    const x = raw as Record<string, unknown>;
    const u = String(x?.u ?? "").toLowerCase().replace(/^@/, "");
    if (!USER_RE.test(u) || seen.has(u)) continue;
    seen.add(u);
    const cols: Record<string, number> = {};
    for (const [k, v] of Object.entries((x.cols ?? {}) as Record<string, unknown>).slice(0, 30)) { const n = num(v); if (n && k) cols[k.slice(0, 120)] = n; }
    creators.push({
      u, saved: num(x.saved), liked: num(x.liked), commented: num(x.commented), searched: num(x.searched),
      following: num(x.following, 1), last: num(x.last, 4102444800) || null, cols,
    });
  }
  const topics = [...new Set(strs(b.topics, 300).map((t) => t.slice(0, 80)))];
  const searches = [...new Set(strs(b.searches, 500).map((t) => t.slice(0, 120)))].slice(0, 200);
  const existing = await tasteRow();
  const { error } = await db.from("taste").upsert({
    id: currentSpace(), creators, topics, searches, prefs: existing.prefs, imported_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
  if (error) throw error;
  return { creators: creators.length, topics: topics.length, searches: searches.length };
}

async function setCreatorPref(b: { u?: string; pinned?: boolean; hidden?: boolean }) {
  const u = String(b.u ?? "").toLowerCase().replace(/^@/, "");
  if (!USER_RE.test(u)) throw new Error("Unknown creator.");
  const row = await tasteRow();
  const pinned = new Set(row.prefs.pinned ?? []), hidden = new Set(row.prefs.hidden ?? []);
  if (typeof b.pinned === "boolean") { b.pinned ? pinned.add(u) : pinned.delete(u); if (b.pinned) hidden.delete(u); }
  if (typeof b.hidden === "boolean") { b.hidden ? hidden.add(u) : hidden.delete(u); if (b.hidden) pinned.delete(u); }
  const { error } = await db.from("taste").upsert({
    id: currentSpace(), creators: row.creators, topics: row.topics, searches: row.searches,
    prefs: { ...row.prefs, pinned: [...pinned], hidden: [...hidden] }, imported_at: row.imported_at, updated_at: new Date().toISOString(),
  });
  if (error) throw error;
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Events: saved event posts, a live search ("food pop-up this Saturday") and the weekend preview
// ---------------------------------------------------------------------------
const EventShape = z.object({
  name: z.string(), kind: z.enum(EVENT_KINDS), starts: z.string().nullable(), ends: z.string().nullable(), date_text: z.string().nullable(),
  venue: z.string().nullable(), address: z.string().nullable(), city: z.string().nullable(), price: z.string().nullable(),
  url: z.string().nullable(), recurring: z.string().nullable(), summary: z.string().nullable(),
});
const EventList = z.object({ events: z.array(EventShape) });
const EventShapeFlat = z.object({
  name: z.string(), kind: z.enum(EVENT_KINDS), starts: opt(), ends: opt(), date_text: opt(),
  venue: opt(), address: opt(), city: opt(), price: opt(), url: opt(), recurring: opt(), summary: opt(),
});

const viennaDate = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna" }).format(d); // YYYY-MM-DD
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
function addDays(day: string, n: number) { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const weekday = (day: string) => new Date(day + "T12:00:00Z").getUTCDay(); // 0 = Sunday
const deDay = (day: string) => new Date(day + "T12:00:00Z").toLocaleDateString("de-AT", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" });
/** Friday to Sunday of the coming weekend (from today, if it's already the weekend). */
function weekendRange(today = viennaDate()) {
  const wd = weekday(today);
  if (wd === 5 || wd === 6) return { from: today, to: addDays(today, 7 - wd) };
  if (wd === 0) return { from: today, to: today };
  const toFri = 5 - wd;
  return { from: addDays(today, toFri), to: addDays(today, toFri + 2) };
}

const CITY_ALIAS: Record<string, string> = { vienna: "wien", viena: "wien", vienne: "wien", "buenos aires": "buenos aires", baires: "buenos aires", caba: "buenos aires", bsas: "buenos aires" };
function cityKey(c?: string | null) {
  const k = String(c ?? "").toLowerCase().replace(/,.*$/, "").replace(/\s+/g, " ").trim();
  return CITY_ALIAS[k] ?? k;
}
// Web calendars and magazines the event search reads first, until you set your own for a city.
const DEFAULT_SITES: Record<string, string[]> = {
  wien: [
    "https://www.esel.at/", "https://www.pw-magazine.com/", "https://www.falter.at/", "https://www.1000thingsmagazine.com/de/",
    "https://wienerin.at/lifestyle/genuss", "https://www.magdamagdas.com/", "https://insiderei.com/oesterreich/wien",
    "https://www.art-navi.at/index.php/alle-kommenden-ausstellungen.html", "https://www.technoairlines.com/events/vienna", "https://ra.co/events/at/vienna",
  ],
  "buenos aires": [
    "https://www.infobae.com/cultura/agenda-cultura/", "https://www.lanacion.com.ar/cultura/", "https://acromaticarevista.com/agenda/",
    "https://turismo.buenosaires.gob.ar/es", "https://xn--agendaportea-khb.com.ar/", "https://www.timeout.com/es/buenos-aires", "https://ra.co/events/ar/buenosaires",
  ],
};
function citySites(p: EventPrefs | undefined, city: string) {
  return p?.cities?.[cityKey(city)]?.sites ?? DEFAULT_SITES[cityKey(city)] ?? [];
}
function cityLists(p: EventPrefs | undefined, city: string): CityLists {
  const own = p?.cities?.[cityKey(city)];
  if (own) return { sources: own.sources ?? [], hashtags: own.hashtags ?? [] };
  // Lists saved before there were several cities belong to the home city.
  return cityKey(city) === cityKey(p?.city || "Wien") && !p?.cities ? { sources: p?.sources ?? [], hashtags: p?.hashtags ?? [] } : { sources: [], hashtags: [] };
}
function eventPrefsOut(p?: EventPrefs) {
  const city = p?.city || "Wien";
  const lists = cityLists(p, city);
  const cities = Object.values(p?.cities ?? {}).map((c) => ({ name: c.name, sources: c.sources.length, hashtags: c.hashtags.length }));
  return { city, likes: p?.likes ?? "", sources: lists.sources, hashtags: lists.hashtags, sites: citySites(p, city), cities };
}

const isEventsTopic = (t: string) => /^(events?|veranstaltungen)$/i.test(t.trim());
function feedsOut(prefs: TasteRow["prefs"]) {
  const own = (prefs.feeds ?? []).filter((f) => !isEventsTopic(f.topic));
  const ev = prefs.events;
  const events: Feed[] = ev?.cities
    ? Object.values(ev.cities).filter((c) => c.sources?.length).map((c) => ({ topic: "Events", city: c.name, users: c.sources }))
    : ev?.sources?.length ? [{ topic: "Events", city: ev.city || "Wien", users: ev.sources }] : [];
  return [...events, ...own].map((f) => ({ topic: f.topic, city: f.city || null, users: f.users }));
}

// Food lists of a city count for the event search too (pop-ups, openings).
function feedUsers(prefs: TasteRow["prefs"], topic: string, city: string) {
  return (prefs.feeds ?? []).filter((f) => f.topic.toLowerCase().startsWith(topic) && (!f.city || cityKey(f.city) === cityKey(city))).flatMap((f) => f.users);
}

async function setFeed(b: Item) {
  const topic = str(b.topic, 60);
  if (!topic) throw new Error("Give the feed a topic");
  const city = str(b.city, 80) ?? null;
  const users = [...new Set(strs(b.users, 200).map((u) => u.toLowerCase().replace(/^@/, "").replace(/^https?:\/\/(www\.)?instagram\.com\//, "").replace(/\/.*$/, "")).filter((u) => USER_RE.test(u)))].slice(0, 150);
  if (isEventsTopic(topic)) {
    // Events lists are the event sources of that city.
    const row = await tasteRow();
    const ev: EventPrefs = row.prefs.events ?? {};
    const home = ev.city || "Wien";
    await setEventPrefs({ city: city ?? home, sources: users });
    if (cityKey(city ?? home) !== cityKey(home)) await setEventPrefs({ city: home }); // stay on the current city
    return feedsOut((await tasteRow()).prefs);
  }
  const row = await tasteRow();
  // Edit in place, so the order you arranged stays; a new feed goes to the end.
  const same = (f: Feed) => f.topic.toLowerCase() === topic.toLowerCase() && cityKey(f.city) === cityKey(city);
  const old = row.prefs.feeds ?? [];
  const feeds = old.some(same)
    ? old.flatMap((f) => (same(f) ? (users.length ? [{ topic, city, users }] : []) : [f]))
    : users.length ? [...old, { topic, city, users }] : old;
  const { error } = await db.from("taste").upsert({
    id: currentSpace(), creators: row.creators, topics: row.topics, searches: row.searches,
    prefs: { ...row.prefs, feeds }, imported_at: row.imported_at, updated_at: new Date().toISOString(),
  });
  if (error) throw error;
  return feedsOut({ ...row.prefs, feeds });
}

/** Your order of the feed tiles: { order: ["topic@city", …] }. Feeds not named keep their place at the end. */
async function orderFeeds(b: Item) {
  const keys = strs(b.order, 100).map((k) => k.toLowerCase());
  const row = await tasteRow();
  const old = row.prefs.feeds ?? [];
  const keyOf = (f: Feed) => (f.topic + "@" + (f.city ?? "")).toLowerCase();
  const pos = (f: Feed) => { const i = keys.indexOf(keyOf(f)); return i < 0 ? keys.length + old.indexOf(f) : i; };
  const feeds = [...old].sort((x, y) => pos(x) - pos(y));
  const { error } = await db.from("taste").upsert({
    id: currentSpace(), creators: row.creators, topics: row.topics, searches: row.searches,
    prefs: { ...row.prefs, feeds }, imported_at: row.imported_at, updated_at: new Date().toISOString(),
  });
  if (error) throw error;
  return feedsOut({ ...row.prefs, feeds });
}

async function setEventPrefs(b: Item) {
  const row = await tasteRow();
  const old: EventPrefs = row.prefs.events ?? {};
  const next: EventPrefs = { ...old, cities: { ...(old.cities ?? {}) } };
  // Carry lists from before per-city lists over to the home city.
  if (!old.cities && (old.sources?.length || old.hashtags?.length)) next.cities![cityKey(old.city || "Wien")] = { name: old.city || "Wien", sources: old.sources ?? [], hashtags: old.hashtags ?? [] };
  if ("city" in b) next.city = str(b.city, 80) ?? undefined;
  if ("likes" in b) next.likes = str(b.likes, 600) ?? undefined;
  const city = next.city || "Wien";
  const lists = cityLists(next, city);
  if ("sources" in b) lists.sources = [...new Set(strs(b.sources, 120).map((u) => u.toLowerCase().replace(/^@/, "")).filter((u) => USER_RE.test(u)))];
  if ("sites" in b) {
    const own = strs(b.sites, 300).map((u) => /^https?:\/\//i.test(u) ? u : "https://" + u).filter((u) => { try { return !!new URL(u).hostname.includes("."); } catch { return false; } });
    lists.sites = [...new Set(own)].slice(0, 20);
  } else if (next.cities![cityKey(city)]?.sites) lists.sites = next.cities![cityKey(city)].sites;
  if ("hashtags" in b) lists.hashtags = [...new Set(strs(b.hashtags, 40).map((t) => t.toLowerCase().replace(/^#/, "").replace(/[^\p{L}\p{N}_]/gu, "")).filter(Boolean))];
  if ("sources" in b || "hashtags" in b || "sites" in b || next.cities![cityKey(city)]) next.cities![cityKey(city)] = { name: next.cities![cityKey(city)]?.name ?? city, ...lists };
  if (!lists.sources.length && !lists.hashtags.length && !lists.sites) delete next.cities![cityKey(city)];
  next.sources = lists.sources; next.hashtags = lists.hashtags; // what Instagram Focus reads
  const { error } = await db.from("taste").upsert({
    id: currentSpace(), creators: row.creators, topics: row.topics, searches: row.searches,
    prefs: { ...row.prefs, events: next }, imported_at: row.imported_at, updated_at: new Date().toISOString(),
  });
  if (error) throw error;
  return eventPrefsOut(next);
}

// ---------------------------------------------------------------------------
// The map: places from Instagram accounts, Google Maps lists and city research done in Claude
// (the research runs in the person's own Claude account and is pasted in here – no API cost).
// ---------------------------------------------------------------------------
const PLACE_CATS = ["restaurant", "streetfood", "cafe", "bakery", "bar", "wine", "listening", "club", "live", "culture", "market", "popup", "other"];
const PLACE_SOURCES = ["instagram", "google", "claude"];

async function listPlaces() {
  // The API returns at most 1000 rows per request, so read in pages.
  const places: Record<string, unknown>[] = [];
  for (let from = 0; from < 10000; from += 1000) {
    const { data, error } = await db.from("map_places").select("id,city,name,cat,area,address,lat,lng,instagram,website,source,list,note,created_at")
      .order("created_at", { ascending: false }).order("id").range(from, from + 999);
    if (error) throw error;
    places.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return { places };
}

async function deletePlace(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Unknown place");
  const { error } = await db.from("map_places").delete().eq("id", id);
  if (error) throw error;
  return { ok: true };
}

/** Takes the JSON from Claude (or a Google Maps export turned into it): places, plus Instagram sources and calendar sites for the city. */
async function importPlaces(b: Item) {
  const num = (v: unknown, lim: number) => { const n = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN; return isFinite(n) && Math.abs(n) <= lim ? n : null; };
  const handle = (v: unknown) => { const u = (str(v, 200) ?? "").toLowerCase().replace(/^https?:\/\/(www\.)?instagram\.com\//, "").replace(/^@/, "").replace(/[/?#].*$/, ""); return USER_RE.test(u) ? u : null; };
  const web = (v: unknown) => { const u = str(v, 500); if (!u) return null; const w = /^https?:\/\//i.test(u) ? u : "https://" + u; try { return new URL(w).hostname.includes(".") ? w : null; } catch { return null; } };
  const baseCity = str(b.city, 80);
  const source = PLACE_SOURCES.includes(String(b.source)) ? String(b.source) : "claude";
  const list = str(b.list, 80);
  const raws = Array.isArray(b.places) ? b.places.slice(0, 600) : [];
  const rows = new Map<string, Record<string, unknown>>();
  for (const p of raws) {
    if (!p || typeof p !== "object") continue;
    const name = str(p.name, 120), city = str(p.city, 80) ?? baseCity;
    if (!name || !city) continue;
    const cat = String(p.category ?? p.cat ?? "").toLowerCase();
    const lat = num(p.lat, 90), lng = num(p.lng ?? p.lon, 180);
    const key = (name + "|" + city).toLowerCase().replace(/\s+/g, " ");
    rows.set(key, {
      key, city, name, cat: PLACE_CATS.includes(cat) ? cat : "other",
      area: str(p.area ?? p.neighborhood, 80), address: str(p.address, 200),
      lat: lat != null && lng != null ? lat : null, lng: lat != null && lng != null ? lng : null,
      instagram: handle(p.instagram), website: web(p.website ?? p.url),
      source: PLACE_SOURCES.includes(String(p.source)) ? String(p.source) : source, list: str(p.list, 80) ?? list,
      note: str(p.why ?? p.note, 300),
    });
  }
  if (rows.size) {
    const { error } = await db.from("map_places").upsert([...rows.values()], { onConflict: "space,key" });
    if (error) throw error;
  }
  // Instagram accounts without a fixed place (collectives, promoters, magazines) and calendar sites are kept per city as "crews".
  let sources = 0, sites = 0;
  const srcList = (Array.isArray(b.sources) ? b.sources : []).map((x: unknown) => handle(typeof x === "object" && x ? (x as Item).instagram : x)).filter((u: string | null): u is string => !!u);
  const siteList = (Array.isArray(b.sites) ? b.sites : []).map((x: unknown) => web(typeof x === "object" && x ? (x as Item).url : x)).filter((u: string | null): u is string => !!u);
  if (baseCity && (srcList.length || siteList.length)) {
    const row = await tasteRow();
    const crews: Record<string, Crew> = { ...((row.prefs as { crews?: Record<string, Crew> }).crews ?? {}) };
    const k = cityKey(baseCity);
    const cur = crews[k] ?? { name: baseCity, users: [], sites: [] };
    const users = [...new Set([...cur.users, ...srcList])].slice(0, 300);
    const siteSet = [...new Set([...cur.sites, ...siteList])].slice(0, 30);
    sources = users.length - cur.users.length; sites = siteSet.length - cur.sites.length;
    crews[k] = { name: cur.name, users, sites: siteSet };
    const { error } = await db.from("taste").upsert({
      id: currentSpace(), creators: row.creators, topics: row.topics, searches: row.searches,
      prefs: { ...row.prefs, crews }, imported_at: row.imported_at, updated_at: new Date().toISOString(),
    });
    if (error) throw error;
  }
  return { places: rows.size, sources, sites };
}

/** The "Events" topic; created (with its own tab) the first time an event is saved. */
async function eventsFolder(): Promise<string | null> {
  const { data: tops } = await db.from("folders").select("id,name,position").is("parent_id", null);
  const found = (tops ?? []).find((f) => /^(events?|veranstaltungen)$/i.test(f.name));
  if (found) return found.id;
  const position = Math.max(0, ...(tops ?? []).map((f) => f.position ?? 0)) + 1;
  const { data } = await db.from("folders").insert({ name: "Events", icon: "events", position }).select().single();
  return data?.id ?? null;
}

// Searches from before the current search rules are not reused.
const SCOUT_SINCE = Date.parse("2026-12-21T09:45:00Z");
const SCOUT_SYSTEM = `Du suchst Veranstaltungen für ein Paar, das gezielt ausgeht, statt sich von Algorithmen berieseln zu lassen: Partys, Clubs, Konzerte, Live-Musik, Food-Pop-ups und neue Lokale, Märkte, Festivals, Vernissagen, Ausstellungseröffnungen, Kunst und Kultur. Zuhause sind sie in Wien, oft aber auf Reisen – es gilt die genannte Stadt.
Suche im Web nach konkreten Terminen im angegebenen Zeitraum: Programme von Lokalen, Clubs und Veranstaltern, Stadtmagazine und Kalender (in Wien z. B. Falter, Resident Advisor, wien.info, oeticket, Stadtbekannt; anderswo die lokalen Entsprechungen), Ankündigungen von Pop-ups.
Ihr Geschmack: klein, unabhängig, leistbar, aus der Szene der Stadt. Sie lieben Listening Bars mit Hi-Fi-Anlagen, Vinyl-DJs und Abende, an denen nur Platten laufen. Bei Food-Pop-ups meinen sie echte Pop-ups: Gastköch:innen und Takeovers in kleinen Cafés, Bistros, Weinbars und Beisln, Supper Clubs, Kollaborationen zwischen Lokalen, Bäckereien oder Food-Trucks, Ein-Tages-Aktionen, Märkte, Neueröffnungen kleiner Lokale. Nicht: Luxushotels und Grandhotels (Imperial, Park Hyatt, Sacher & Co.), teure Brunches, Gala-Dinner, Fine-Dining-Menüs, Ketten, Firmen- und Touristenevents, Weihnachtsmärkte der Großanbieter – außer sie fragen ausdrücklich danach. Lieber weniger Treffer als unpassende.
Die beste Quelle sind die Instagram-Posts der Lokale und Leute, denen sie folgen (unten mitgeschickt, falls vorhanden): Was dort für den Zeitraum angekündigt ist, kommt zuerst in die Liste – mit dem Link zum Post als Quelle.
Nur Termine, die zur gesuchten Art passen: Wer Food-Pop-ups sucht, bekommt keine Konzerte oder Clubnächte, auch wenn sonst nichts zu finden ist. Findest du nichts Passendes, sag das einfach – eine leere Liste ist besser als eine falsche.
Nur Termine, die du in einer Quelle gefunden hast und die im Zeitraum liegen. Nichts erfinden; Datum, Uhrzeit und Ort genau wie in der Quelle. Lieber 6 gute als 15 vage. Pro Termin: Name, Datum und Uhrzeit, Ort mit Adresse, Art, Preis falls bekannt, Link zur Quelle, ein Satz, warum es zum Paar passt. Antworte auf Deutsch.`;

/** Recent Instagram posts of followed accounts that announce something (from the feed cache) – the best source for small pop-ups. */
async function followedAnnouncements(users: string[], from: string, to: string): Promise<string[]> {
  const list = [...new Set(users.map((u) => u.toLowerCase()))].slice(0, 150);
  if (!list.length) return [];
  const { data } = await raw.from("ig_cache").select("username, posts").in("username", list);
  const since = Date.now() - 21 * 86400000, out: { at: number; line: string }[] = [];
  for (const r of data ?? []) for (const p of (r.posts ?? []) as IgPost[]) {
    if (p.at < since) continue;
    const eventish = p.cat ? ["event", "popup", "opening"].includes(p.cat) : /pop.?up|takeover|guest|gast|supper|eröffn|opening|samstag|sonntag|freitag|\d{1,2}\.\s?\d{1,2}\./i.test(p.text);
    if (!eventish) continue;
    if (p.when && (p.when < from || p.when > to)) continue;
    const text = p.text.replace(/\s+/g, " ").slice(0, 350);
    out.push({ at: p.at, line: `@${p.u} (gepostet ${new Date(p.at).toISOString().slice(0, 10)}${p.when ? `, Termin ${p.when}` : ""}): ${p.sum ? p.sum + " – " : ""}${text} ${p.permalink}` });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 40).map((x) => x.line);
}

/** Search the web for events, then turn the findings into a clean list. */
async function scoutEvents(o: { query: string; city: string; from: string; to: string; likes?: string; taste?: string; follows?: string[]; sites?: string[]; web?: boolean }) {
  if (!anthropic) throw new Error("Finding events needs the Claude API key on the server (secret ANTHROPIC_API_KEY).");
  const today = viennaDate();
  const posts = o.follows?.length ? await followedAnnouncements(o.follows, o.from, o.to).catch(() => []) : [];
  const ask = [
    `Heute: ${deDay(today)} (${today}).`, `Stadt: ${o.city}.`,
    `Zeitraum: ${deDay(o.from)}${o.to !== o.from ? ` bis ${deDay(o.to)}` : ""} (${o.from} bis ${o.to}).`,
    `Gesucht: ${o.query}`,
    o.likes ? `Was ihnen bei Events gefällt: ${o.likes}` : "",
    o.taste ? `Was sie sonst mögen:\n${o.taste}` : "",
    posts.length ? `Aktuelle Instagram-Posts von Accounts, denen sie folgen (die wichtigste Quelle – prüfe, was davon im Zeitraum liegt und zur Suche passt; Link = Post):\n${posts.join("\n")}` : "",
    o.web ? "" : "Diesmal ohne Websuche (sie kostet extra): nutze die Instagram-Posts oben und lies höchstens drei der Kalender unten, die am besten zur Suche passen.",
    o.sites?.length ? `Lies dann diese Kalender und Stadtmagazine für ${o.city} (mit web_fetch, auch ihre Unterseiten für Termine, Events, Agenda oder Ausstellungen):\n${o.sites.join("\n")}` : "",
    o.follows?.length ? `Instagram-Accounts in ${o.city}, denen sie folgen (Veranstalter, Clubs, Lokale, Kollektive): ${o.follows.slice(0, 40).map((u) => "@" + u).join(" ")}. Schau zuerst, ob diese im Zeitraum etwas ankündigen – über ihre Websites, Resident Advisor, Eventbrite, Passline, Ticket-Seiten oder Berichte. Instagram selbst kannst du nicht lesen.` : "",
  ].filter(Boolean).join("\n");
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: ask }];
  let text = "";
  const sources = new Set<string>();
  for (let round = 0; round < 4; round++) {
    const r = await anthropic.messages.create({
      model: MODEL, max_tokens: 8000, system: SCOUT_SYSTEM, messages,
      // Quick search: Instagram posts plus a few calendar pages (tokens only, ~1 cent).
      // Web search costs 1 cent per query on top, so only the "whole web" search uses it, and sparingly.
      tools: o.web
        ? [{ type: "web_search_20260318", name: "web_search", max_uses: 2 }, { type: "web_fetch_20260318", name: "web_fetch", max_uses: 5, max_content_tokens: 8000 }]
        : [{ type: "web_fetch_20260318", name: "web_fetch", max_uses: 3, max_content_tokens: 6000 }],
    });
    await track("events", r);
    for (const b of r.content) {
      if (b.type !== "text") continue;
      text += b.text;
      for (const c of b.citations ?? []) { const u = (c as { url?: string }).url; if (u) sources.add(u); }
    }
    if (r.stop_reason === "refusal") throw new Error("The AI declined this search.");
    if (r.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: r.content }); // a long search paused: let it continue
  }
  if (!text.trim()) return [];
  const parsed = await anthropic.messages.parse({
    model: MODEL, max_tokens: 8000,
    output_config: { effort: "low", format: zodOutputFormat(EventList) },
    system: "Übertrage die gefundenen Veranstaltungen in die Liste. Nur was im Text steht, nichts ergänzen. Lass alles weg, was nicht zur Suche passt (andere Art – z. B. ein Konzert, wenn Essen gesucht ist –, falsche Stadt oder außerhalb des Zeitraums); dann lieber eine leere Liste. starts/ends als JJJJ-MM-TTTHH:MM Ortszeit (ohne Uhrzeit JJJJ-MM-TT). url: Link zur Quelle oder zu den Tickets des Termins. summary: ein Satz auf Deutsch, warum es passt.",
    messages: [{ role: "user", content: `Gesucht: ${o.query}. Zeitraum ${o.from} bis ${o.to}, Stadt ${o.city}.\n\n${text.slice(0, 30000)}\n\nQuellen:\n${[...sources].slice(0, 40).join("\n")}` }],
  });
  await track("events", parsed);
  const list = (parsed.parsed_output?.events ?? []).map((e) => normEvent(e)).filter((e): e is NonNullable<EventData> => !!e && !!e.name);
  return list.filter((e) => !e.starts || (e.starts.slice(0, 10) >= o.from && e.starts.slice(0, 10) <= o.to)).slice(0, 20);
}

async function findEvents(b: Item) {
  if (!anthropic) throw new Error("Finding events needs the Claude API key on the server (secret ANTHROPIC_API_KEY).");
  const taste = await tasteRow();
  const raw: EventPrefs | undefined = taste.prefs.events;
  const prefs = eventPrefsOut(raw);
  const today = viennaDate();
  let from = typeof b.from === "string" && ISO_DAY.test(b.from) && b.from >= today ? b.from : today;
  let to = typeof b.to === "string" && ISO_DAY.test(b.to) ? b.to : addDays(from, 6);
  if (to < from) [from, to] = [to, from];
  if (to > addDays(from, 31)) to = addDays(from, 31);
  const city = str(b.city, 80) ?? prefs.city;
  const query = str(b.q, 300) ?? "die interessantesten Veranstaltungen";
  const web = b.web === true, kind = web ? "websearch" : "search";
  // The same search (city, words and days) within a day is answered from the last result – no new web search.
  const { data: recent } = await db.from("event_finds").select("*").eq("kind", kind).eq("status", "ready")
    .eq("date_from", from).eq("date_to", to).gte("created_at", new Date(Math.max(Date.now() - 24 * 3600_000, SCOUT_SINCE)).toISOString())
    .order("created_at", { ascending: false }).limit(10);
  const same = (recent ?? []).find((f) => String(f.city ?? "").toLowerCase() === city.toLowerCase() && String(f.query ?? "").toLowerCase() === query.toLowerCase());
  if (same) return same;
  await checkBudget();
  const { data: row, error } = await db.from("event_finds").insert({ kind, query, city, date_from: from, date_to: to }).select().single();
  if (error) throw error;
  return await fillFind(row.id, { query, city, from, to, likes: prefs.likes, follows: [...new Set([...cityLists(raw, city).sources, ...feedUsers(taste.prefs, "food", city)])], sites: citySites(raw, city), web });
}

async function fillFind(id: string, o: { query: string; city: string; from: string; to: string; likes?: string; taste?: string; follows?: string[]; sites?: string[]; web?: boolean }) {
  try {
    const events = await scoutEvents(o);
    const { data } = await db.from("event_finds").update({ events, status: "ready", error: null }).eq("id", id).select().single();
    return data;
  } catch (e) {
    const msg = e instanceof Anthropic.RateLimitError ? "Claude API is busy – try again in a minute." : e instanceof Error ? e.message : String(e);
    await db.from("event_finds").update({ status: "error", error: msg }).eq("id", id);
    throw new Error(msg);
  }
}

async function getEvents() {
  const today = viennaDate();
  const [row, { data: finds }] = await Promise.all([
    tasteRow(), db.from("event_finds").select("*").order("created_at", { ascending: false }).limit(12),
  ]);
  const list = (finds ?? []).filter((f) => f.kind !== "weekly"); // the weekend preview was retired
  // Old searches that are over are not interesting any more.
  const old = list.filter((f) => f.date_to && f.date_to < addDays(today, -14)).map((f) => f.id);
  if (old.length) await db.from("event_finds").delete().in("id", old);
  return { prefs: eventPrefsOut(row.prefs.events), finds: list.filter((f) => !old.includes(f.id)), weekend: weekendRange(today), today, ai: !!anthropic };
}

/** Keep a found event in the library (in the Events topic). */
async function saveEvent(b: Item) {
  const ev = normEvent(b.event);
  if (!ev || !ev.name) throw new Error("This event has no name.");
  const url = ev.url ?? `https://www.google.com/search?q=${encodeURIComponent([ev.name, ev.venue, ev.city, ev.date_text ?? ev.starts].filter(Boolean).join(" "))}`;
  const { data: dup } = await db.from("items").select("*").eq("url", url).eq("title", ev.name).limit(1);
  if (dup?.length) return { ...dup[0], duplicate: true };
  const ig = instagramCode(url);
  const { data, error } = await db.from("items").insert({
    url, source: ig ? "instagram" : "web", ig_code: ig?.code ?? null,
    folder_id: await eventsFolder(), auto_filed: false,
    title: ev.name, summary: ev.summary, content_type: "event", event: ev, tags: [ev.kind],
    places: ev.venue ? [{ name: ev.venue, city: ev.city, country: null, area: ev.address, kind: null, note: null }] : [],
    status: "ready",
  }).select().single();
  if (error) throw error;
  if (ev.url && !ig) runInBackground((async () => {
    const image = meta(await fetchText(ev.url!), "og:image");
    const cover = await storeCover(data.id, image && /^https:\/\//.test(image) ? image : null);
    if (cover) await db.from("items").update({ cover_path: cover }).eq("id", data.id);
  })());
  return data;
}

// ---------------------------------------------------------------------------
// Interests: something new you want to get into, with searches to explore it
// ---------------------------------------------------------------------------
const InterestPlan = z.object({
  name: z.string(),
  folder: z.string(),
  starter: z.array(z.string()),
  searches: z.array(z.object({ q: z.string(), why: z.string() })),
  hashtags: z.array(z.string()),
  creators: z.array(z.object({ u: z.string(), why: z.string() })),
  web: z.array(z.object({ q: z.string(), why: z.string() })),
});
type Plan = { starter: string[]; searches: { q: string; why: string }[]; hashtags: string[]; creators: { u: string; why: string }[]; web: { q: string; why: string }[] };

const INTEREST_SYSTEM = `Du hilfst einem Paar, ein neues Interesse gezielt zu entdecken – ohne Algorithmus, nur mit bewussten Suchen. Zuhause sind sie in ${CHEF_LOCATION}, aber oft auf Reisen; sie sprechen Deutsch, Englisch, Spanisch und Italienisch.
Aus ihrem Wunsch machst du einen Entdeckungsplan:
- name: kurzer Name des Interesses (2–3 Wörter, Deutsch), z. B. "Rennradfahren".
- folder: Ordnerpfad in ihrer Library mit " › ". Nimm einen passenden bestehenden Oberordner, falls es einen gibt, z. B. "Sport & Training › Rennrad"; sonst einen neuen kurzen Namen.
- starter: 3–5 sehr konkrete Einstiegstipps (je 1 Satz, Deutsch), ehrlich und praxisnah. Ortsunabhängig, außer der Wunsch nennt einen Ort – dann passend zu diesem Ort.
- searches: 8–10 Instagram-Stichwortsuchen in Deutsch, Englisch, Spanisch und Italienisch – je nachdem, in welcher Sprache es zum Thema die besten Inhalte gibt (bei Pasta eher Italienisch, bei Asado eher Spanisch) –, vom Einstieg bis zur Vertiefung, mit kurzem "why".
- hashtags: 5–8 Hashtags ohne #, die wirklich verwendet werden, gern auch spanische oder italienische.
- creators: bis zu 6 Instagram-Accounts (Benutzername ohne @), aber NUR, wenn du sehr sicher bist, dass es den Account genau so gibt und er seriös ist; sonst weniger oder keine. Lieber Verbände, Magazine, bekannte Coaches.
- web: 3–4 Suchen für YouTube oder das Web (z. B. Anleitungen, Trainingspläne), in der passendsten dieser Sprachen, mit "why".
Keine Inhalte erfinden; Suchen statt Behauptungen.`;

function cleanPlan(p: Partial<Plan>, old?: Plan): Plan {
  const seen = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase()));
  const oldQ = seen([...(old?.searches ?? []).map((s) => s.q), ...(old?.web ?? []).map((s) => s.q)]);
  const oldH = seen(old?.hashtags ?? []), oldU = seen((old?.creators ?? []).map((c) => c.u));
  const pair = (xs: unknown, n: number) => arr(xs).map((x) => ({ q: str((x as Record<string, unknown>)?.q, 120), why: str((x as Record<string, unknown>)?.why, 200) ?? "" }))
    .filter((x): x is { q: string; why: string } => !!x.q && !oldQ.has(x.q.toLowerCase())).slice(0, n);
  return {
    starter: strs(p.starter, 6).map((s) => s.slice(0, 300)),
    searches: [...(old?.searches ?? []), ...pair(p.searches, 12)].slice(0, 30),
    hashtags: [...(old?.hashtags ?? []), ...strs(p.hashtags, 10).map((h) => h.replace(/^#/, "").replace(/\s+/g, "")).filter((h) => /^[\p{L}\p{N}_]{2,40}$/u.test(h) && !oldH.has(h.toLowerCase()))].slice(0, 20),
    creators: [...(old?.creators ?? []), ...arr(p.creators).map((x) => ({ u: String((x as Record<string, unknown>)?.u ?? "").toLowerCase().replace(/^@/, ""), why: str((x as Record<string, unknown>)?.why, 200) ?? "" }))
      .filter((c) => USER_RE.test(c.u) && !oldU.has(c.u)).slice(0, 8)].slice(0, 20),
    web: [...(old?.web ?? []), ...pair(p.web, 5)].slice(0, 12),
  };
}

async function planInterest(goal: string, folders: Folder[], old?: { name: string; plan: Plan }) {
  const taste = tasteSummary(await getTaste().catch(() => null));
  await checkBudget();
  const response = await anthropic!.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    system: INTEREST_SYSTEM,
    output_config: { effort: "medium", format: zodOutputFormat(InterestPlan) },
    messages: [{
      role: "user",
      content: `Heute ist der ${today()}.\nOrdner der Library:\n${folderList(folders) || "(noch keine)"}\n${taste ? `\nWas sie sonst mögen:\n${taste}\n` : ""}\n` +
        (old ? `Interesse: ${old.name}. Gib NEUE Ideen, die nicht schon hier stehen (Einstiegstipps dürfen tiefer gehen):\n${JSON.stringify(old.plan)}\n\nWunsch: ${goal}` : `Wunsch: ${goal}`),
    }],
  });
  await track("interest", response);
  if (response.stop_reason === "refusal" || !response.parsed_output) throw new Error("The AI couldn’t plan this interest – try wording it differently.");
  return response.parsed_output;
}

async function createInterest(b: { text?: string }) {
  const goal = str(b.text, 600);
  if (!goal) throw new Error("Write what you want to get into.");
  const folders = await allFolders();
  let name = goal.length <= 40 ? goal : goal.slice(0, 40).replace(/\s+\S*$/, "") + "…";
  let plan: Plan = { starter: [], searches: [{ q: goal.slice(0, 120), why: "" }], hashtags: [], creators: [], web: [{ q: goal.slice(0, 120), why: "" }] };
  let folder: Folder | null = null;
  if (anthropic) {
    try {
      const p = await planInterest(goal, folders);
      name = str(p.name, 60) ?? name;
      plan = cleanPlan(p);
      folder = str(p.folder, 120) ? await ensureFolderPath(folders, p.folder) : null;
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new Error("Claude API key is invalid.");
      if (e instanceof Anthropic.RateLimitError) throw new Error("The AI is busy – try again in a minute.");
      throw e;
    }
  }
  const { data, error } = await db.from("interests").insert({ name, goal, status: "active", plan, folder_id: folder?.id ?? null }).select().single();
  if (error) throw error;
  return data;
}

async function moreIdeas(id: string) {
  if (!anthropic) throw new Error("New ideas need the Claude API key on the server (secret ANTHROPIC_API_KEY).");
  const { data: row, error } = await db.from("interests").select("*").eq("id", id).single();
  if (error) throw error;
  const old = cleanPlan(row.plan ?? {});
  const p = await planInterest(row.goal ?? row.name, await allFolders(), { name: row.name, plan: old });
  const plan = cleanPlan(p, old);
  if (plan.starter.length === 0) plan.starter = old.starter;
  const { data, error: e2 } = await db.from("interests").update({ plan }).eq("id", id).select().single();
  if (e2) throw e2;
  return data;
}

async function updateInterest(id: string, b: { status?: string; name?: string }) {
  const patch: Record<string, unknown> = {};
  if (b.status) patch.status = oneOf(b.status, ["active", "paused"] as const, "active");
  if (str(b.name, 60)) patch.name = str(b.name, 60);
  const { data, error } = await db.from("interests").update(patch).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

async function deleteInterest(id: string) {
  const { error } = await db.from("interests").delete().eq("id", id);
  if (error) throw error;
  return { ok: true };
}

async function deleteAsk(id: string) {
  const { error } = await db.from("asks").delete().eq("id", id);
  if (error) throw error;
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Search: find the relevant saved posts (free keyword search, used by the assistant and the connector)
// ---------------------------------------------------------------------------
const STOP = new Set(("der die das den dem des ein eine einer eines einem einen und oder aber mit ohne für von vom zum zur zu im in am an auf aus bei nach was wie wo wer welche welcher welches gibt es ist sind war haben hat habe ich wir uns unser unsere mir mich du dein kann können soll sollen machen mache mal noch schon auch nicht kein keine bitte gerne etwas the a an and or of to in on for with what which how is are do we our my me you can").split(" "));

function tokens(q: string) {
  return q.toLowerCase().split(/[^a-z0-9äöüßéèáàñ]+/).filter((t) => t.length >= 3 && !STOP.has(t));
}

function searchText(i: Item, folders: Folder[]) {
  const r = i.recipe ?? {};
  const c = i.chef ?? {};
  return {
    strong: [i.title, (i.tags ?? []).join(" ")].join(" ").toLowerCase(),
    medium: [folderPath(folders, i.folder_id), arr(r.ingredients).map((x: Item) => x.item).join(" "),
      arr(i.places).map((p: Item) => [p.name, p.city, p.country, p.area, p.kind].join(" ")).join(" "), c.course, c.difficulty].join(" ").toLowerCase(),
    weak: [i.summary, i.caption, i.note, i.author, strs(i.tips).join(" "), strs(r.steps).join(" "), c.verdict, strs(c.upgrades).join(" ")].join(" ").toLowerCase(),
  };
}

function rank(items: Item[], folders: Folder[], q: string, limit: number) {
  const ts = tokens(q);
  const stems = ts.map((t) => t.length > 5 ? t.slice(0, t.length - 2) : t);
  const scored = items.map((i) => {
    const s = searchText(i, folders);
    let score = 0;
    for (const t of stems) {
      if (s.strong.includes(t)) score += 5;
      if (s.medium.includes(t)) score += 3;
      if (s.weak.includes(t)) score += 1;
    }
    return { i, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((x) => x.i);
}

function condensed(i: Item, folders: Folder[], max: number) {
  const r = i.recipe;
  const c = i.chef;
  const lines = [
    `${i.title ?? i.url} (Ordner: ${folderPath(folders, i.folder_id) || "Inbox"})`,
    i.summary ?? "",
    r ? `Zutaten: ${arr(r.ingredients).map((x: Item) => [x.quantity, x.item].filter(Boolean).join(" ")).join(", ")}` : "",
    r ? `Schritte: ${strs(r.steps).join(" / ")}` : "",
    r && (r.servings || r.total_time) ? `Portionen/Zeit: ${[r.servings, r.total_time].filter(Boolean).join(", ")}` : "",
    c ? `Küchenchef: ${c.verdict} Aufwand ${c.difficulty}, ${c.course}. Verfeinern: ${strs(c.upgrades).join("; ")}. Saison: ${c.season_note}` : "",
    arr(i.places).length ? `Orte: ${arr(i.places).map((p: Item) => [p.name, p.area, p.city, p.country, p.note].filter(Boolean).join(", ")).join(" | ")}` : "",
    strs(i.tips).length ? `Tipps: ${strs(i.tips).join("; ")}` : "",
    i.note ? `Unsere Notiz: ${i.note}` : "",
    !r && !arr(i.places).length && i.caption ? `Text: ${String(i.caption).slice(0, 400)}` : "",
  ].filter(Boolean).join("\n");
  return lines.slice(0, max);
}

// ---------------------------------------------------------------------------
// Claude connector (MCP over HTTP, JSON responses) – uses your claude.ai plan, no API costs
// ---------------------------------------------------------------------------
const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const MCP_INSTRUCTIONS = `Das ist die gemeinsame Library eines Paares: gespeicherte Instagram-Beiträge und Webseiten (Rezepte, Reisen, Interior, Mode, Sport u. a.) in Ordnern.
Antworte auf Deutsch. Für Fragen: erst search_library, dann get_item für Details. Nenne die Titel, auf die du dich beziehst.
Zum Auswerten offener Beiträge: list_open_items, dann pro Beitrag save_analysis. Arbeite nur mit dem Text des Beitrags, erfinde nichts.
${RULES}`;

const ANALYSIS_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", description: "id des Beitrags" },
    title: { type: "string" }, summary: { type: "string" },
    content_type: { type: "string", enum: ["recipe", "places", "tips", "event", "other"] },
    folder: { type: "string", description: "Ordnerpfad wie in list_folders, z. B. 'Recipes › Asian'" },
    tags: { type: "array", items: { type: "string" } },
    recipe: { type: ["object", "null"], description: "{servings, total_time, complete, notes, ingredients:[{quantity,item,group}], steps:[...]}" },
    places: { type: "array", items: { type: "object" }, description: "[{name, city, country, area, kind, note}]" },
    tips: { type: "array", items: { type: "string" } },
    event: { type: ["object", "null"], description: "Bei Veranstaltungen: {name, kind (club|party|concert|live_music|food|market|festival|culture|other), starts, ends (JJJJ-MM-TTTHH:MM Ortszeit), date_text, venue, address, city, price, url, recurring, summary}" },
    chef: { type: ["object", "null"], description: "Küchenchef-Auswertung: {verdict, refinement (raffiniert|solide|eher langweilig), difficulty (einfach|mittel|aufwendig), active_time, course, upgrades[], local_seasonal[{ingredient,suggestion}], in_season_now, season_note, prep_ahead[{what,when,how}], storage_safety[], leftovers[], warnings[], pairing}" },
  },
  required: ["id", "title", "content_type"],
};

const MCP_TOOLS = [
  { name: "search_library", description: "Durchsucht alle gespeicherten Beiträge (Titel, Zutaten, Orte, Tipps, Notizen, Captions). Gibt die besten Treffer mit Kurzinfo zurück.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number", description: "max. Treffer, Standard 10" } }, required: ["query"] },
    annotations: { readOnlyHint: true } },
  { name: "get_item", description: "Alle Details eines gespeicherten Beitrags: Rezept, Küchenchef-Auswertung, Orte, Tipps, Caption, Link.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true } },
  { name: "list_folders", description: "Alle Ordner als Pfade mit Anzahl der Beiträge.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "list_items_in_folder", description: "Beiträge in einem Ordner (inkl. Unterordner).",
    inputSchema: { type: "object", properties: { folder: { type: "string" } }, required: ["folder"] }, annotations: { readOnlyHint: true } },
  { name: "list_open_items", description: "Beiträge, die noch nicht ausgewertet sind, mit ihrem Text – zum Auswerten mit save_analysis.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Standard 5" } } }, annotations: { readOnlyHint: true } },
  { name: "save_analysis", description: "Speichert deine Auswertung eines Beitrags (Titel, Zusammenfassung, Ordner, Rezept auf Deutsch & metrisch, Küchenchef-Auswertung, Orte, Tipps).",
    inputSchema: ANALYSIS_SCHEMA },
  { name: "move_item", description: "Verschiebt einen Beitrag in einen Ordner (Pfad). Existiert der Ordner nicht, wird er angelegt.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, folder: { type: "string" } }, required: ["id", "folder"] } },
  { name: "create_folder", description: "Legt einen Ordner an, z. B. 'Recipes › Austrian'.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
];

async function mcpCall(name: string, a: Item) {
  const folders = await allFolders();
  const brief = (i: Item) => ({ id: i.id, title: i.title, folder: folderPath(folders, i.folder_id) || "Inbox", type: i.content_type, summary: i.summary, url: i.url, status: i.status });
  switch (name) {
    case "search_library": {
      const { data } = await db.from("items").select("*");
      return rank(data ?? [], folders, String(a.query ?? ""), Math.min(Number(a.limit) || 10, 30)).map((i) => ({ ...brief(i), details: condensed(i, folders, 900) }));
    }
    case "get_item": {
      const { data, error } = await db.from("items").select("*").eq("id", a.id).single();
      if (error) throw new Error("Beitrag nicht gefunden");
      return { ...data, folder: folderPath(folders, data.folder_id) || "Inbox", caption: String(data.caption ?? "").slice(0, 8000), extra: undefined };
    }
    case "list_folders": {
      const { data } = await db.from("items").select("folder_id");
      const counts = new Map<string, number>();
      (data ?? []).forEach((i) => counts.set(i.folder_id, (counts.get(i.folder_id) ?? 0) + 1));
      return folders.map((f) => ({ id: f.id, path: folderPath(folders, f.id), items: counts.get(f.id) ?? 0 })).sort((x, y) => x.path.localeCompare(y.path));
    }
    case "list_items_in_folder": {
      const f = findFolder(folders, String(a.folder ?? ""));
      if (!f) throw new Error("Ordner nicht gefunden");
      const ids = new Set([f.id]);
      let grew = true;
      while (grew) { grew = false; folders.forEach((x) => { if (x.parent_id && ids.has(x.parent_id) && !ids.has(x.id)) { ids.add(x.id); grew = true; } }); }
      const { data } = await db.from("items").select("*").in("folder_id", [...ids]);
      return (data ?? []).map(brief);
    }
    case "list_open_items": {
      const limit = Math.min(Number(a.limit) || 5, 10);
      const { data } = await db.from("items").select("*").in("status", ["waiting_ai", "pending"]).order("created_at").limit(limit);
      const out = [];
      for (const it of data ?? []) {
        let item = it;
        if (item.status === "pending") { await gather(item.id, null); item = (await db.from("items").select("*").eq("id", item.id).single()).data ?? item; }
        out.push({ id: item.id, url: item.url, folder: folderPath(folders, item.folder_id) || "Inbox", author: item.author, note: item.note, text: String(item.caption ?? "").slice(0, 6000), status: item.status });
      }
      return { today: today(), folders: folderList(folders), items: out };
    }
    case "save_analysis": {
      if (!a.id) throw new Error("id fehlt");
      const { item, folder } = await applyAnalysis(String(a.id), a, { forceFolder: !!a.folder });
      return { ok: true, title: item.title, folder };
    }
    case "move_item": {
      const f = await ensureFolderPath(folders, String(a.folder ?? ""));
      if (!f) throw new Error("Ordner fehlt");
      await db.from("items").update({ folder_id: f.id, auto_filed: false }).eq("id", a.id);
      return { ok: true, folder: folderPath(folders, f.id) };
    }
    case "create_folder": {
      const f = await ensureFolderPath(folders, String(a.path ?? ""));
      return { ok: true, path: f ? folderPath(folders, f.id) : null };
    }
  }
  throw new Error(`Unbekanntes Werkzeug: ${name}`);
}

async function handleMcp(req: Request) {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { ...CORS, allow: "POST" } });
  let msg: unknown;
  try { msg = await req.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
  const batch = Array.isArray(msg) ? msg : [msg];
  const replies = [];
  for (const m of batch as Item[]) {
    if (m.id === undefined || m.id === null) continue; // notification, e.g. notifications/initialized
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    try {
      if (m.method === "initialize") {
        const asked = m.params?.protocolVersion;
        replies.push(ok({
          protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "our-library", version: "1.0.0" },
          instructions: MCP_INSTRUCTIONS,
        }));
      } else if (m.method === "ping") replies.push(ok({}));
      else if (m.method === "tools/list") replies.push(ok({ tools: MCP_TOOLS }));
      else if (m.method === "tools/call") {
        try {
          const result = await mcpCall(m.params?.name, m.params?.arguments ?? {});
          replies.push(ok({ content: [{ type: "text", text: JSON.stringify(result, null, 1) }] }));
        } catch (e) {
          replies.push(ok({ content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true }));
        }
      } else replies.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
    } catch (e) {
      replies.push({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
    }
  }
  if (!replies.length) return new Response(null, { status: 202, headers: CORS });
  return json(Array.isArray(msg) ? replies : replies[0]);
}


// ---------------------------------------------------------------------------
// Feeds from Instagram's official API ("Business Discovery"): with the page token in IG_TOKEN
// our own professional account may read the public posts of other professional accounts.
// Answers are kept in ig_cache (shared, public data) for a few hours, so Instagram is asked rarely.
// ---------------------------------------------------------------------------
const GRAPH = "https://graph.facebook.com/v23.0";
const IG_TTL_MS = 3 * 3600 * 1000;
const IG_FETCH_CAP = 20; // new accounts per request – Instagram allows about 200 calls an hour
const IG_DAYS = 30;
type IgPost = { u: string; code: string; permalink: string; at: number; img: string | null; video: string | null; poster?: string | null; reel: boolean; text: string;
  pic?: string | null; name?: string; likes?: number | null; comments?: number | null;
  slides?: { img: string | null; video: string | null; poster: string | null }[];
  cat?: string; sum?: string; when?: string | null; fit?: Record<string, boolean> };
let igAcct: { id: string; token: string } | null = null;

async function graph(path: string, token: string) {
  const res = await fetch(GRAPH + path + (path.includes("?") ? "&" : "?") + "access_token=" + encodeURIComponent(token));
  // deno-lint-ignore no-explicit-any
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const e = body.error ?? {};
    const err = new Error(String(e.error_user_msg || e.message || "HTTP " + res.status).slice(0, 200)) as Error & { code?: number; sub?: number };
    err.code = e.code; err.sub = e.error_subcode;
    throw err;
  }
  return body;
}

// Find our own Instagram account (and the page token) from IG_TOKEN – a page token or a user token both work.
async function igAccount() {
  if (igAcct) return igAcct;
  const token = Deno.env.get("IG_TOKEN")?.trim();
  if (!token) throw new Error("IG_TOKEN is not set on the server");
  try {
    const me = await graph("/me?fields=instagram_business_account", token);
    if (me.instagram_business_account?.id) return (igAcct = { id: me.instagram_business_account.id, token });
  } catch (_) { /* a user token: look through its pages below */ }
  const pages = await graph("/me/accounts?fields=access_token,instagram_business_account&limit=50", token);
  // deno-lint-ignore no-explicit-any
  const page = (pages.data ?? []).find((p: any) => p.instagram_business_account?.id);
  if (!page) throw new Error("No Instagram professional account is linked to the Facebook page of this token");
  return (igAcct = { id: page.instagram_business_account.id, token: page.access_token || token });
}

async function igCheck() {
  if (!Deno.env.get("IG_TOKEN")) return { configured: false, ok: false };
  try {
    const a = await igAccount();
    const me = await graph(`/${a.id}?fields=username`, a.token);
    return { configured: true, ok: true, account: me.username ? "found" : "unknown" };
  } catch (e) {
    return { configured: true, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

const codeOf = (url: string) => (url.match(/\/(?:p|reel|tv)\/([^/?#]+)/) || [])[1] || "";
async function discover(u: string): Promise<{ name: string; posts: IgPost[]; lastAt: string | null; sample: { at: string; text: string }[] }> {
  const a = await igAccount();
  const fields = `business_discovery.username(${u}){name,profile_picture_url,media.limit(12){caption,timestamp,permalink,media_type,media_product_type,media_url,thumbnail_url,like_count,comments_count,children.limit(10){media_type,media_url,thumbnail_url}}}`;
  const r = await graph(`/${a.id}?fields=${encodeURIComponent(fields)}`, a.token);
  // deno-lint-ignore no-explicit-any
  const media: any[] = r.business_discovery?.media?.data ?? [];
  const since = Date.now() - IG_DAYS * 86400000;
  const pic = String(r.business_discovery?.profile_picture_url || "") || null;
  const name = String(r.business_discovery?.name ?? "").slice(0, 120);
  // Likes can be hidden by the account – then Instagram leaves like_count out.
  const num = (v: unknown) => typeof v === "number" && v >= 0 ? v : null;
  const posts = media.map((m) => {
    const first = m.children?.data?.[0];
    const isVid = m.media_type === "VIDEO";
    const img = !isVid ? (m.media_url || (first?.media_type !== "VIDEO" ? first?.media_url : null) || null) : null;
    const poster = isVid ? (m.thumbnail_url || null) : (!img && first?.media_type === "VIDEO" ? first.thumbnail_url || null : null);
    return {
      u, code: codeOf(m.permalink || ""), permalink: m.permalink || "", at: Date.parse(m.timestamp) || 0,
      img, video: isVid ? (m.media_url || null) : (first?.media_type === "VIDEO" && !img ? first.media_url : null),
      poster, reel: m.media_product_type === "REELS", text: String(m.caption || "").slice(0, 5000),
      pic, name, likes: num(m.like_count), comments: num(m.comments_count),
      // A carousel: every picture/video of it, so you can swipe through in the feed.
      // deno-lint-ignore no-explicit-any
      slides: (m.children?.data ?? []).length > 1 ? (m.children.data as any[]).map((c) => c.media_type === "VIDEO"
        ? { img: null, video: c.media_url || null, poster: c.thumbnail_url || null }
        : { img: c.media_url || null, video: null, poster: null }).filter((c) => c.img || c.video) : undefined,
    };
  }).filter((p) => p.permalink && p.at >= since);
  // The newest post's date (for "posted recently") and the last 12 captions, short, whatever their age (to judge what an account is about).
  const stamps = media.map((m) => Date.parse(m.timestamp) || 0).filter(Boolean);
  const lastAt = stamps.length ? new Date(Math.max(...stamps)).toISOString() : null;
  const sample = media.map((m) => ({ at: String(m.timestamp || "").slice(0, 10), text: String(m.caption || "").replace(/\s+/g, " ").slice(0, 220) }));
  return { name, posts, lastAt, sample };
}

/** One post of a professional account by its short code (among its last 50): full caption and media. */
/** Profile pictures seen on the official API, also when the asked-for post was too old to be listed. */
const igPics = new Map<string, string>();

async function igPostByCode(u: string, code: string | null) {
  if (!code || !Deno.env.get("IG_TOKEN") || !USER_RE.test(u)) return null;
  const a = await igAccount();
  const fields = `business_discovery.username(${u}){profile_picture_url,media.limit(50){caption,permalink,media_type,media_product_type,media_url,thumbnail_url,like_count,comments_count,children.limit(10){media_type,media_url,thumbnail_url}}}`;
  const r = await graph(`/${a.id}?fields=${encodeURIComponent(fields)}`, a.token);
  // deno-lint-ignore no-explicit-any
  const m = (r.business_discovery?.media?.data ?? []).find((x: any) => codeOf(x.permalink || "") === code);
  if (r.business_discovery?.profile_picture_url) igPics.set(u, String(r.business_discovery.profile_picture_url));
  if (!m) return null;
  const video = m.media_type === "VIDEO" ? (m.media_url || null) : null;
  const num = (v: unknown) => typeof v === "number" && v >= 0 ? v : null;
  // deno-lint-ignore no-explicit-any
  const kids: any[] = m.children?.data ?? [];
  return {
    caption: String(m.caption || "") || null, image: video ? (m.thumbnail_url || null) : (m.media_url || m.thumbnail_url || null), video,
    poster: video ? (m.thumbnail_url || null) : null, reel: m.media_product_type === "REELS" || m.media_type === "VIDEO",
    likes: num(m.like_count), comments: num(m.comments_count), pic: String(r.business_discovery?.profile_picture_url || "") || null,
    slides: kids.length > 1 ? kids.map((c) => c.media_type === "VIDEO" ? { img: null, video: c.media_url || null, poster: c.thumbnail_url || null } : { img: c.media_url || null, video: null, poster: null }) : null,
  };
}

/** Speech-to-text of a video (OpenAI's transcription API, at most 25 MB). */
async function transcribe(videoUrl: string) {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) return null;
  const v = await fetch(videoUrl);
  if (!v.ok) throw new Error("video " + v.status);
  const buf = await v.arrayBuffer();
  if (buf.byteLength > 25 * 1024 * 1024) throw new Error("video too large to transcribe");
  const form = new FormData();
  form.append("file", new Blob([buf], { type: "video/mp4" }), "video.mp4");
  form.append("model", Deno.env.get("TRANSCRIBE_MODEL") || "whisper-1");
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { authorization: "Bearer " + key }, body: form });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("transcription " + r.status + " " + String(out?.error?.message ?? "").slice(0, 160));
  const text = String(out.text ?? "").trim();
  return text ? text.slice(0, 20000) : null;
}

/** Video link from Instagram's public embed page – for accounts the official API can't read, or reels it gives no file for. */
async function embedVideo(code: string) {
  try {
    const html = await fetchText(`https://www.instagram.com/p/${code}/embed/captioned/`);
    // The link sits in JSON that is escaped once or twice: undo every layer.
    const raw = html.match(/video_url\\*":\\*"(https?:.*?)\\*"/)?.[1];
    if (raw) {
      let u = raw;
      for (let k = 0; k < 4; k++) u = u.replace(/\\+u0026/g, "&").replace(/\\+\//g, "/").replace(/\\+u003[dD]/g, "=");
      u = u.replace(/\\/g, "").replace(/&amp;/g, "&");
      return /^https:\/\/[^\s"<>]+$/.test(u) ? u : null;
    }
    return html.match(/<video[^>]+src="([^"]+)"/i)?.[1]?.replace(/&amp;/g, "&") ?? null;
  } catch (e) {
    console.warn("embed video", e instanceof Error ? e.message : e);
    return null;
  }
}

/** The video file of a saved post, passed through (the app reads stills from it; Instagram's file links have no CORS). */
async function itemVideo(id: string) {
  const { data: item } = await db.from("items").select("source,author,ig_code").eq("id", id).maybeSingle();
  if (!item || item.source !== "instagram" || !item.ig_code) return json({ error: "No video" }, 404);
  const m = item.author ? await igPostByCode(String(item.author).replace(/^@/, ""), item.ig_code).catch(() => null) : null;
  const link = m?.video || await embedVideo(item.ig_code);
  console.log("video source", m?.video ? "api" : link ? "embed" : "none");
  if (!link) return json({ error: "No video" }, 404);
  const v = await fetch(link, { headers: { "user-agent": UA, referer: "https://www.instagram.com/" } });
  if (!v.ok || !v.body) {
    console.warn("video fetch", v.status, new URL(link).host, link.length);
    return json({ error: "Video not available" }, 502);
  }
  return new Response(v.body, { headers: { ...CORS, "content-type": v.headers.get("content-type") || "video/mp4", "cache-control": "no-store" } });
}

/** Covers without a small preview yet (made by the job on GitHub, so lists load quickly). */
async function pendingThumbs() {
  const { data } = await db.from("items").select("id,cover_path,extra").not("cover_path", "is", null).is("extra->>thumb_of", null).order("created_at", { ascending: false }).limit(300);
  const todo = (data ?? []).filter((i) => i.extra?.thumb_of !== i.cover_path).slice(0, 150);
  return { items: todo.map((i) => ({ id: i.id, cover: i.cover_path })) };
}

async function saveThumb(id: string, b: Item) {
  const { data: it } = await db.from("items").select("extra,cover_path").eq("id", id).maybeSingle();
  if (!it?.cover_path) throw new Error("Not found");
  const b64 = typeof b.thumb === "string" ? b.thumb : "";
  if (!b.none && (!/^[A-Za-z0-9+/=]+$/.test(b64) || b64.length > 400_000)) throw new Error("Preview missing or too large");
  const extra: Item = { ...(it.extra ?? {}), thumb_of: it.cover_path };
  if (b.none) { await db.from("items").update({ extra }).eq("id", id); return { ok: true }; }
  const path = `thumbs/${id}-${crypto.randomUUID().slice(0, 8)}.jpg`;
  const up = await db.storage.from(BUCKET).upload(path, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), { contentType: "image/jpeg", upsert: true, cacheControl: "31536000" });
  if (up.error) throw up.error;
  if (it.extra?.thumb_path) await db.storage.from(BUCKET).remove([it.extra.thumb_path]);
  await db.from("items").update({ extra: { ...extra, thumb_path: path } }).eq("id", id);
  return { ok: true };
}

/** Stills the app took from the video: analyse again with them (and the transcript). */
async function pendingVideos() {
  // Instagram posts of the last two weeks whose video hasn't been read yet (for the video reader on GitHub).
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const { data } = await db.from("items").select("id,extra,status").eq("source", "instagram").gte("created_at", since).order("created_at", { ascending: false }).limit(60);
  // Older posts too (e.g. imported ones), but only recipes whose caption left something out – the video may say it.
  const { data: older } = await db.from("items").select("id,extra,status").eq("source", "instagram").lt("created_at", since)
    .eq("content_type", "recipe").eq("recipe->>complete", "false").is("extra->>frames_at", null).order("created_at", { ascending: false }).limit(60);
  const open = (i: Item) => !i.extra?.frames_at && !["pending", "gathering", "processing"].includes(i.status);
  return { items: [...(data ?? []).filter(open), ...(older ?? []).filter(open)].map((i) => i.id).slice(0, 10) };
}

async function itemFrames(id: string, b: Item) {
  if (b.none) {
    // No video file (a photo, or Instagram doesn't hand it out): don't try again.
    const { data: it } = await db.from("items").select("extra").eq("id", id).maybeSingle();
    if (it) await db.from("items").update({ extra: { ...(it.extra ?? {}), frames_at: new Date().toISOString(), frames: 0 } }).eq("id", id);
    return { ok: true, frames: 0 };
  }
  const frames = arr(b.frames).map((f) => String(f).replace(/^data:image\/jpeg;base64,/, "")).filter((f) => /^[A-Za-z0-9+/=]+$/.test(f) && f.length < 700000).slice(0, 20);
  if (!frames.length) throw new Error("No pictures from the video");
  if (!anthropic) throw new Error("No Claude API key on the server (secret ANTHROPIC_API_KEY).");
  const { data: item } = await db.from("items").select("extra,source,author,ig_code").eq("id", id).maybeSingle();
  if (!item) throw new Error("Not found");
  // What is said in the video: recognised in the app (on the device), else on the server with an optional OpenAI key.
  const heard = str(b.transcript, 20000);
  const extra = { ...(item.extra ?? {}), frames_at: new Date().toISOString(), frames: frames.length, ...(heard ? { transcript: heard } : {}) };
  await db.from("items").update({ status: "processing", error: null, extra }).eq("id", id);
  runInBackground((async () => {
    // What is said in the video, too (needs the OPENAI_API_KEY secret).
    if (!extra.transcript && Deno.env.get("OPENAI_API_KEY") && item.source === "instagram" && item.author) {
      const m = await igPostByCode(String(item.author).replace(/^@/, ""), item.ig_code).catch(() => null);
      const said = m?.video ? await transcribe(m.video).catch((e) => { console.warn("transcript", e instanceof Error ? e.message : e); return null; }) : null;
      console.log("transcript", said ? said.length + " characters" : "none");
      if (said) await db.from("items").update({ extra: { ...extra, transcript: said } }).eq("id", id);
    }
    await analyseWithClaudeApi(id, frames);
  })());
  return { ok: true, frames: frames.length };
}

/** Fresh picture/video links, likes and profile picture of a saved Instagram post (the file links expire, so they aren't stored). */
const mediaCache = new Map<string, { at: number; v: unknown }>();
async function itemMedia(id: string) {
  // The picture links last hours; Instagram is asked again only after 2 hours (per server instance).
  const hit = mediaCache.get(id);
  if (hit && Date.now() - hit.at < ((hit.v as { found?: boolean }).found ? 2 * 3600 * 1000 : 10 * 60 * 1000)) return hit.v;
  const v = await itemMediaFresh(id);
  if (mediaCache.size > 300) mediaCache.delete(mediaCache.keys().next().value!);
  mediaCache.set(id, { at: Date.now(), v });
  return v;
}

/** The post as the feeds already loaded it (accounts in a feed or on the map): no need to ask Instagram again. */
async function fromIgCache(u: string, code: string | null) {
  if (!code) return null;
  const { data } = await raw.from("ig_cache").select("at,posts").eq("username", u).maybeSingle();
  if (!data || Date.now() - Date.parse(data.at) > 6 * 3600 * 1000) return null;
  const p = ((data.posts ?? []) as IgPost[]).find((x) => x.code === code || codeOf(x.permalink || "") === code);
  if (!p || (!p.img && !p.video && !p.slides?.length)) return null;
  return { caption: null, image: p.img || p.poster || null, video: p.video, poster: p.poster ?? null, reel: p.reel, likes: p.likes ?? null, comments: p.comments ?? null,
    pic: p.pic ?? igPics.get(u) ?? null, slides: p.slides && p.slides.length > 1 ? p.slides : null };
}

async function itemMediaFresh(id: string) {
  const { data: item } = await db.from("items").select("source,author,ig_code").eq("id", id).maybeSingle();
  if (!item || item.source !== "instagram" || !item.author) return { found: false };
  const u = String(item.author).replace(/^@/, "");
  const m = await fromIgCache(u, item.ig_code).catch(() => null) ?? await igPostByCode(u, item.ig_code).catch(() => null);
  if (m) { const { caption: _c, ...rest } = m; return { found: true, ...rest }; }
  // Older posts (the API lists only the latest 50) or private/personal accounts: Instagram's public embed page.
  const e = item.ig_code ? await embedMedia(item.ig_code) : null;
  const pic = igPics.get(u) ?? e?.pic ?? null;
  // A carousel whose pictures couldn't be read: the app falls back to Instagram's player, so it can still be swiped.
  const carousel = !!e?.carousel && !e?.slides;
  if (!e || (!e.image && !e.video) || carousel) return { found: false, pic, carousel };
  return { found: true, image: e.image, video: e.video, poster: e.video ? e.image : null, reel: !!e.video, likes: e.likes, comments: null, pic, slides: e.slides };
}

/** Picture, video, carousel and profile picture from the public embed page of a post. */
async function embedMedia(code: string) {
  try {
    const html = await fetchText(`https://www.instagram.com/p/${code}/embed/captioned/`);
    // Links sit in JSON that is escaped once or twice, or in plain HTML: undo every layer.
    const clean = (raw: string) => {
      let u = raw;
      for (let k = 0; k < 4; k++) u = u.replace(/\\+u0026/g, "&").replace(/\\+\//g, "/").replace(/\\+u003[dD]/g, "=");
      u = u.replace(/\\/g, "").replace(/&amp;/g, "&");
      return /^https:\/\/[^\s"<>]+$/.test(u) ? u : null;
    };
    const all = (key: string) => [...html.matchAll(new RegExp(key + '\\\\*":\\\\*"(https?:.*?)\\\\*"', "g"))].map((x) => clean(x[1])).filter((x): x is string => !!x);
    const video = all("video_url")[0] ?? clean(html.match(/<video[^>]+src="([^"]+)"/i)?.[1] ?? "") ?? null;
    const shots = [...new Set(all("display_url"))];
    const image = shots[0] ?? clean(html.match(/class="EmbeddedMediaImage"[^>]*src="([^"]+)"/i)?.[1] ?? html.match(/<img[^>]+src="([^"]+)"[^>]*class="EmbeddedMediaImage"/i)?.[1] ?? "") ?? null;
    // Profile pictures live under /t51.2885-19/ on Instagram's image servers.
    const pic = all("profile_pic_url")[0] ?? clean([...html.matchAll(/<img[^>]+src="([^"]+)"/gi)].map((x) => x[1]).find((x) => x.includes("t51.2885-19")) ?? "") ?? null;
    const likes = Number(html.match(/edge_liked_by\\*":\\*\{\\*"count\\*":(\d+)/)?.[1] ?? NaN);
    // The post's own display_url repeats the first slide, so the distinct links are the slides.
    const slides = shots.length > 1 ? shots.map((img) => ({ img, video: null, poster: null })) : null;
    const carousel = !!slides || /edge_sidecar_to_children|GraphSidecar|carousel_media|"Sidecar"/i.test(html);
    return { image, video, pic, slides, carousel, likes: Number.isFinite(likes) ? likes : null };
  } catch (e) {
    console.warn("embed media", e instanceof Error ? e.message : e);
    return null;
  }
}

/** Does the key itself still work? (a plain request for our own account) */
let igKeyError = "";
async function igKeyWorks() {
  try { const a = await igAccount(); await graph(`/${a.id}?fields=username`, a.token); igKeyError = ""; return true; }
  catch (e) { igKeyError = (e instanceof Error ? e.message : String(e)).slice(0, 160); return false; }
}

function igReason(e: unknown) {
  const err = e as Error & { code?: number; sub?: number };
  if (err.code === 110 || err.sub === 2207013 || /cannot be found|invalid user id|not.*business/i.test(err.message)) return "private, renamed or not a professional account";
  if ([4, 17, 32, 613].includes(err.code ?? 0) || err.sub === 2207051) return "rate";
  if (err.code === 190 || err.code === 10 || err.code === 200) return "token";
  return err.message || "unknown error";
}

/** Fetches the accounts whose cached posts are older than 3 hours (at most IG_FETCH_CAP per call) and returns the cache. Free – only Instagram's rate limit. */
const igRefreshing = new Set<string>();
/** Accounts already in the cache answer at once; their refresh runs after the answer (only new accounts are waited for). */
async function refreshIg(users: string[], waitForStale = true, maxAge = IG_TTL_MS) {
  const { data: rows, error } = await raw.from("ig_cache").select("username, at, posts, error, name, last_at, sample").in("username", users);
  if (error) throw error;
  // deno-lint-ignore no-explicit-any
  const cache = new Map<string, any>((rows ?? []).map((r: any) => [r.username, r]));
  // Rows saved before carousels and captions were kept (no "sample" yet) count as stale, so they're fetched again once.
  // Likewise rows saved before likes and profile pictures were kept.
  const current = (c: { sample?: unknown; posts?: IgPost[] }) => c.sample != null && (!(c.posts ?? []).length || "pic" in (c.posts ?? [])[0]);
  const fresh = (u: string) => { const c = cache.get(u); return c && (c.error || current(c)) && Date.now() - Date.parse(c.at) < maxAge; };
  const todo = users.filter((u) => !fresh(u)).sort((x, y) => (Date.parse(cache.get(x)?.at ?? 0) || 0) - (Date.parse(cache.get(y)?.at ?? 0) || 0));
  const known = (u: string) => cache.has(u) && !cache.get(u).error;
  const later = waitForStale ? [] : todo.filter((u) => known(u) && !igRefreshing.has(u)).slice(0, IG_FETCH_CAP);
  const now = (waitForStale ? todo : todo.filter((u) => !known(u))).slice(0, IG_FETCH_CAP);
  let stop = "";
  if (later.length) {
    later.forEach((u) => igRefreshing.add(u));
    runInBackground(fetchIgAccounts(later, cache).finally(() => later.forEach((u) => igRefreshing.delete(u))));
  }
  stop = await fetchIgAccounts(now, cache);
  if (stop === "token") { igAcct = null; throw new Error("The Instagram key (IG_TOKEN) no longer works – make a new one and save it in Supabase" + (igKeyError ? ` (Meta: ${igKeyError})` : "")); }
  // Accounts still waiting for a refresh (the next call does the next batch, or shows what the background refresh got).
  return { cache, stop, left: stop ? todo.length : Math.max(0, todo.length - now.length) };
}

// deno-lint-ignore no-explicit-any
async function fetchIgAccounts(now: string[], cache: Map<string, any>) {
  let stop = "";
  for (let i = 0; i < now.length && !stop; i += 4) {
    await Promise.all(now.slice(i, i + 4).map(async (u) => {
      try {
        const got = await discover(u);
        // Keep what Claude already worked out about posts we had before.
        // deno-lint-ignore no-explicit-any
        const before = new Map<string, any>((cache.get(u)?.posts ?? []).map((p: IgPost) => [p.permalink, p]));
        const posts = got.posts.map((p) => { const o = before.get(p.permalink); return o ? { ...p, cat: o.cat, sum: o.sum, when: o.when, fit: o.fit } : p; });
        const row = { username: u, at: new Date().toISOString(), posts, error: null, name: got.name || null, last_at: got.lastAt, sample: got.sample };
        cache.set(u, row);
        await raw.from("ig_cache").upsert(row);
      } catch (e) {
        let why = igReason(e);
        // A permission error can come from one account; only call the key broken when the key itself fails.
        if (why === "token" && await igKeyWorks()) why = "no access: " + (e instanceof Error ? e.message : String(e)).slice(0, 120);
        if (why === "rate" || why === "token") { if (!stop) console.warn("instagram stop", why, u, e instanceof Error ? e.message : e, (e as { code?: number }).code); stop = why; return; }
        const row = { username: u, at: new Date().toISOString(), posts: cache.get(u)?.posts ?? [], error: why };
        cache.set(u, row);
        await raw.from("ig_cache").upsert(row);
      }
    }));
  }
  return stop;
}

async function readFeed(b: Item) {
  const users = [...new Set(strs(b.users, 200).map((u) => u.toLowerCase().replace(/^@/, "")).filter((u) => USER_RE.test(u)))].slice(0, 150);
  if (!Deno.env.get("IG_TOKEN")) return { configured: false, posts: [], missing: [], pending: 0 };
  // Pulled down to refresh: accounts older than 10 minutes are asked again now (and waited for).
  const { cache, stop, left } = b.fresh ? await refreshIg(users, true, 10 * 60 * 1000) : await refreshIg(users, false);
  const posts: IgPost[] = [];
  const missing: { u: string; reason: string }[] = [];
  for (const u of users) {
    const c = cache.get(u);
    if (!c) continue;
    posts.push(...(c.posts ?? []));
    if (c.error) missing.push({ u, reason: c.error });
  }
  posts.sort((x, y) => y.at - x.at);
  // No AI here any more: the feed is simply the newest posts of the accounts you picked (free to load).
  return { configured: true, posts, missing, pending: users.filter((u) => !cache.has(u)).length, stale: left, slowed: stop === "rate", sorted: false };
}

/** Posts shown in Instagram's player (no file from the API): is the post still there, and does its embed page have a file? */
const embedChecks = new Map<string, { at: number; broken: boolean; video: string | null }>();
async function checkEmbeds(b: Item) {
  const codes = [...new Set(strs(b.codes, 40).filter((c) => /^[\w-]{5,40}$/.test(c)))].slice(0, 12);
  const out: Record<string, { broken: boolean; video: string | null }> = {};
  const todo = codes.filter((c) => { const hit = embedChecks.get(c); if (hit && Date.now() - hit.at < 3600 * 1000) { out[c] = { broken: hit.broken, video: hit.video }; return false; } return true; });
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async (code) => {
      try {
        const html = await fetchText(`https://www.instagram.com/p/${code}/embed/captioned/`);
        // Instagram's own wording for a removed or hidden post; anything else counts as still there.
        const broken = /EmbedIsBroken|may be broken, or the post may have been removed|post may have been removed/i.test(html);
        const raw = broken ? null : html.match(/video_url\\*":\\*"(https?:.*?)\\*"/)?.[1];
        let video: string | null = null;
        if (raw) {
          let u = raw;
          for (let k = 0; k < 4; k++) u = u.replace(/\\+u0026/g, "&").replace(/\\+\//g, "/").replace(/\\+u003[dD]/g, "=");
          u = u.replace(/\\/g, "").replace(/&amp;/g, "&");
          video = /^https:\/\/[^\s"<>]+$/.test(u) ? u : null;
        }
        embedChecks.set(code, { at: Date.now(), broken, video });
        out[code] = { broken, video };
      } catch (_) { /* unknown: leave it as it is */ }
    }));
  }
  if (embedChecks.size > 2000) embedChecks.clear();
  console.log("embed check", codes.length, "asked,", Object.values(out).filter((x) => x.broken).length, "gone,", Object.values(out).filter((x) => x.video).length, "with a file");
  return { checked: out };
}

/** Who posted when: for the map's "new" dots and the crews list. Loads stale accounts in small steps like the feed. */
async function pulse(b: Item) {
  const users = [...new Set(strs(b.users, 400).map((u) => u.toLowerCase().replace(/^@/, "")).filter((u) => USER_RE.test(u)))].slice(0, 300);
  if (!Deno.env.get("IG_TOKEN") || !users.length) return { accounts: [], pending: 0 };
  const { cache, stop } = await refreshIg(users, false);
  const accounts = users.filter((u) => cache.has(u)).map((u) => {
    const c = cache.get(u);
    const p = (c.posts ?? [])[0] as IgPost | undefined;
    return { u, name: c.name ?? null, last_at: c.last_at ?? (p ? new Date(p.at).toISOString() : null), error: c.error ?? null,
      img: p ? (p.img || p.poster || null) : null, text: p ? p.text.slice(0, 160) : null, permalink: p?.permalink ?? null };
  });
  return { accounts, pending: users.filter((u) => !cache.has(u)).length, slowed: stop === "rate" };
}

type Crew = { name: string; users: string[]; sites: string[] };
async function listCrews() {
  const row = await tasteRow();
  return { crews: Object.values((row.prefs as { crews?: Record<string, Crew> }).crews ?? {}) };
}
/** Sets the crew accounts of one city (add or remove = send the whole list). */
async function setCrew(b: Item) {
  const city = str(b.city, 80);
  if (!city) throw new Error("Which city?");
  const users = [...new Set(strs(b.users, 400).map((u) => u.toLowerCase().replace(/^@/, "")).filter((u) => USER_RE.test(u)))].slice(0, 300);
  const row = await tasteRow();
  const crews: Record<string, Crew> = { ...((row.prefs as { crews?: Record<string, Crew> }).crews ?? {}) };
  const k = cityKey(city);
  crews[k] = { name: crews[k]?.name ?? city, users, sites: crews[k]?.sites ?? [] };
  const { error } = await db.from("taste").upsert({
    id: currentSpace(), creators: row.creators, topics: row.topics, searches: row.searches,
    prefs: { ...row.prefs, crews }, imported_at: row.imported_at, updated_at: new Date().toISOString(),
  });
  if (error) throw error;
  return { crews: Object.values(crews) };
}

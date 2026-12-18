// Our Library – backend (Supabase Edge Function, Deno)
//
// One function serves the whole API. Every request must carry the shared
// "space code" in the `x-space-code` header; there are no user accounts.
//
// Routes (all under /functions/v1/api):
//   GET    /library                 -> { folders, items }
//   POST   /items                   { url | text, folder_id?, note? } -> item (extraction runs in background)
//   PATCH  /items/:id               { folder_id?, title?, note?, caption?, recipe?, places?, tips? }
//   POST   /items/:id/reprocess     { caption? }  -> re-run extraction (optionally with pasted caption)
//   DELETE /items/:id
//   POST   /folders                 { name, parent_id? }
//   PATCH  /folders/:id             { name?, parent_id? }
//   DELETE /folders/:id             (items and sub-folders move to the parent)
//
// Secrets to set in Supabase (Project Settings -> Edge Functions -> Secrets):
//   SPACE_CODE         the shared password you and your partner use
//   ANTHROPIC_API_KEY  Claude API key used for recipe / tips extraction

import { createClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk@1.16.0";
import { zodOutputFormat } from "npm:@anthropic-ai/sdk@1.16.0/helpers/zod";
import { z } from "npm:zod@4.6.7";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);
const SPACE_CODE = Deno.env.get("SPACE_CODE") ?? "";
const anthropic = Deno.env.get("ANTHROPIC_API_KEY") ? new Anthropic() : null;
const MODEL = "claude-haiku-5-5";
const BUCKET = "covers";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-space-code",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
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

// ---------------------------------------------------------------------------
// HTTP entry point
// ---------------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (!SPACE_CODE) return json({ error: "SPACE_CODE secret is not set on the server" }, 500);
  if (!safeEqual(req.headers.get("x-space-code") ?? "", SPACE_CODE)) return json({ error: "Wrong space code" }, 401);

  const path = new URL(req.url).pathname.replace(/^.*\/api/, "").replace(/\/+$/, "") || "/";
  const parts = path.split("/").filter(Boolean);
  const body = ["POST", "PATCH"].includes(req.method) ? await req.json().catch(() => ({})) : {};

  try {
    if (req.method === "GET" && path === "/library") return json(await getLibrary());

    if (parts[0] === "items") {
      if (req.method === "POST" && parts.length === 1) return json(await createItem(body), 201);
      const id = parts[1];
      if (req.method === "POST" && parts[2] === "reprocess") return json(await reprocess(id, body));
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
    return json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
});

// ---------------------------------------------------------------------------
// Library, folders, items
// ---------------------------------------------------------------------------
async function getLibrary() {
  const [folders, items] = await Promise.all([
    db.from("folders").select("*").order("name"),
    db.from("items").select("*").order("created_at", { ascending: false }),
  ]);
  if (folders.error) throw folders.error;
  if (items.error) throw items.error;
  return { folders: folders.data, items: items.data };
}

async function createFolder(b: { name?: string; parent_id?: string | null }) {
  const name = (b.name ?? "").trim().slice(0, 80);
  if (!name) throw new Error("Folder name is required");
  const { data, error } = await db.from("folders").insert({ name, parent_id: b.parent_id || null }).select().single();
  if (error) throw error;
  return data;
}

async function updateFolder(id: string, b: { name?: string; parent_id?: string | null }) {
  const patch: Record<string, unknown> = {};
  if (typeof b.name === "string" && b.name.trim()) patch.name = b.name.trim().slice(0, 80);
  if ("parent_id" in b) {
    if (b.parent_id && (await isDescendant(b.parent_id, id))) throw new Error("A folder can't be moved into itself");
    patch.parent_id = b.parent_id || null;
  }
  const { data, error } = await db.from("folders").update(patch).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

async function isDescendant(candidate: string, ancestor: string) {
  const { data } = await db.from("folders").select("id,parent_id");
  const parent = new Map((data ?? []).map((f) => [f.id, f.parent_id]));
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

async function createItem(b: { url?: string; text?: string; folder_id?: string | null; note?: string; caption?: string }) {
  const raw = `${b.url ?? ""} ${b.text ?? ""}`;
  const match = raw.match(URL_RE);
  if (!match) throw new Error("No link found");
  const url = cleanUrl(match[0]);
  const ig = instagramCode(url);

  const { data, error } = await db.from("items").insert({
    url,
    source: ig ? "instagram" : "web",
    ig_code: ig?.code ?? null,
    folder_id: b.folder_id || null,
    auto_filed: !b.folder_id,
    note: (b.note ?? "").slice(0, 2000),
    caption: b.caption ?? null,
    status: "processing",
  }).select().single();
  if (error) throw error;

  runInBackground(processItem(data.id, b.caption ?? null));
  return data;
}

async function updateItem(id: string, b: Record<string, unknown>) {
  const allowed = ["folder_id", "title", "note", "caption", "recipe", "places", "tips", "summary", "chef"];
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (k in b) patch[k] = b[k];
  if ("folder_id" in patch) { patch.folder_id = patch.folder_id || null; patch.auto_filed = false; }
  const { data, error } = await db.from("items").update(patch).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

async function deleteItem(id: string) {
  const { data } = await db.from("items").select("cover_path").eq("id", id).single();
  if (data?.cover_path) await db.storage.from(BUCKET).remove([data.cover_path]);
  const { error } = await db.from("items").delete().eq("id", id);
  if (error) throw error;
  return { ok: true };
}

async function reprocess(id: string, b: { caption?: string }) {
  const { data, error } = await db.from("items")
    .update({ status: "processing", error: null, ...(b.caption ? { caption: b.caption } : {}) })
    .eq("id", id).select().single();
  if (error) throw error;
  runInBackground(processItem(id, b.caption ?? null));
  return data;
}

function runInBackground(p: Promise<unknown>) {
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p);
}

// ---------------------------------------------------------------------------
// Extraction pipeline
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
  if (!imageUrl) return { path: null as string | null, bytes: null as Uint8Array | null, type: null as string | null };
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
    return { path, bytes, type };
  } catch (e) {
    console.warn("cover store failed", e);
    return { path: null, bytes: null, type: null };
  }
}

// --- What Claude extracts ---------------------------------------------------
const Extraction = z.object({
  title: z.string().describe("Short, useful title, e.g. 'Crispy chili garlic noodles' or 'Don Julio – parrilla in Palermo'"),
  summary: z.string().describe("One or two sentences on what this post is about"),
  content_type: z.enum(["recipe", "places", "tips", "other"]),
  language: z.string().describe("Language of the original caption, e.g. 'en', 'de', 'es'"),
  recipe: z.object({
    servings: z.string().nullable(),
    total_time: z.string().nullable(),
    ingredients: z.array(z.object({
      quantity: z.string().nullable().describe("Amount in metric units, e.g. '200 g', '2 EL', '250 ml' (convert cups/oz/°F)"),
      item: z.string(),
      group: z.string().nullable().describe("Sub-heading such as 'Sauce', if the recipe has sections"),
    })),
    steps: z.array(z.string()),
    notes: z.string().nullable(),
    complete: z.boolean().describe("False if the caption only hints at the recipe (e.g. 'recipe in bio', spoken in the video)"),
  }).nullable().describe("Only when the post contains an actual recipe"),
  places: z.array(z.object({
    name: z.string(),
    city: z.string().nullable(),
    area: z.string().nullable().describe("Neighbourhood or address if given"),
    kind: z.string().nullable().describe("e.g. restaurant, café, bar, hotel, sight"),
    note: z.string().nullable().describe("What to order / why it is recommended"),
  })).describe("Restaurants, shops, hotels or sights recommended in the post; empty if none"),
  tips: z.array(z.string()).describe("Key practical tips (travel, design, fashion…); empty if none"),
  tags: z.array(z.string()).describe("3-6 lowercase search keywords in German, e.g. 'pasta', 'vegetarisch', 'buenos aires'"),
  suggested_folder_id: z.string().nullable().describe("id of the best matching existing folder, or null if none fits"),
  chef: z.object({
    verdict: z.string().describe("2-3 ehrliche Sätze als Küchenchef: Was taugt das Rezept, was ist das Besondere, wo hakt es?"),
    refinement: z.enum(["raffiniert", "solide", "eher langweilig"]),
    difficulty: z.enum(["einfach", "mittel", "aufwendig"]),
    active_time: z.string().nullable().describe("Aktive Arbeitszeit, z. B. '25 Min.'"),
    course: z.enum(["Vorspeise", "Suppe", "Zwischengang", "Hauptgang", "Beilage", "Dessert", "Snack", "Frühstück", "Getränk"]),
    upgrades: z.array(z.string()).describe("2-4 konkrete Verfeinerungen auf Restaurant-Niveau, machbar in einer Haushaltsküche, gern premium"),
    local_seasonal: z.array(z.object({
      ingredient: z.string(),
      suggestion: z.string().describe("Regionale/saisonale Alternative oder Bezugsquelle in der Region, z. B. 'Lavanttaler Saibling statt Zuchtlachs'"),
    })).describe("Regionale und saisonale Alternativen für die Region des Nutzers; leer wenn nicht sinnvoll"),
    in_season_now: z.boolean().describe("Passen die Hauptzutaten zur aktuellen Saison in der Region?"),
    season_note: z.string().describe("Wann das Gericht am besten passt, z. B. 'Ideal Mai bis Juli, wenn es Spargel aus der Region gibt'"),
    prep_ahead: z.array(z.object({
      what: z.string(),
      when: z.string().describe("z. B. 'bis 2 Tage vorher', 'am Morgen'"),
      how: z.string().nullable().describe("Lagerung bis dahin"),
    })).describe("Was sich vorbereiten lässt"),
    storage_safety: z.array(z.string()).describe("Lagerung und Lebensmittelsicherheit, z. B. Fisch für Rohverzehr vorher einfrieren; leer wenn nichts Relevantes"),
    leftovers: z.array(z.string()).describe("Verwertung von Resten, z. B. übriges Eiweiß"),
    warnings: z.array(z.string()).describe("Ehrliche Warnungen: zu aufwendig, nicht saisonal, riskant – jeweils mit Alternative; leer wenn keine"),
    pairing: z.string().nullable().describe("Getränkebegleitung, bevorzugt österreichisch, z. B. 'Grüner Veltliner Smaragd aus der Wachau'"),
  }).nullable().describe("Nur wenn recipe nicht null ist: Auswertung durch den Küchenchef"),
});

const CHEF_LOCATION = Deno.env.get("CHEF_LOCATION") ?? "Wolfsberg, Kärnten (Österreich)";

const SYSTEM = `You turn saved social-media posts and web pages into clean, structured notes for a private personal library of a German-speaking couple.
Work only from the provided caption/page text and image. Never invent ingredients, amounts, steps or places that are not there.
Write title, summary, recipe, tips and tags in German. Convert recipe amounts to metric units (g, ml, EL, TL, °C) and keep the meaning exact; if amounts are missing, leave quantity null.
If the recipe is only hinted at (e.g. "recipe in bio", "full recipe in the video"), extract whatever is present and set complete=false.
For suggested_folder_id choose from the provided folder list (use the most specific matching folder); return null if nothing fits well.

When the post contains a recipe, also fill "chef" as the couple's personal Küchenchef: a restaurant chef who keeps the effort doable in a normal home kitchen.
The Küchenchef's standards: refined, nothing boring; local and seasonal products, happily a bit premium; as much as possible prepared ahead.
The couple usually cooks in ${CHEF_LOCATION}: suggest regional products and sources from there (e.g. Lavanttal, Kärnten, Austria).
Be honest when something is too elaborate, out of season or risky, and always give an alternative. Keep the chef's suggestions clearly separate from the original recipe: the recipe stays as published, ideas go into "chef".
Write "chef" in German, compact and concrete. For posts without a recipe, set chef to null.`;

async function processItem(id: string, pastedCaption: string | null) {
  try {
    const { data: item, error } = await db.from("items").select("*").eq("id", id).single();
    if (error) throw error;

    const scraped: Scraped = item.source === "instagram"
      ? await scrapeInstagram(item.ig_code)
      : await scrapeWeb(item.url).catch(() => ({ title: null, author: null, caption: null, image: null, jsonLdRecipe: null }));

    const caption = pastedCaption ?? item.caption ?? scraped.caption;

    let cover_path = item.cover_path;
    let coverBytes: Uint8Array | null = null;
    let coverType: string | null = null;
    if (!cover_path || scraped.image) {
      const c = await storeCover(id, scraped.image);
      if (c.path) {
        if (cover_path) await db.storage.from(BUCKET).remove([cover_path]);
        cover_path = c.path; coverBytes = c.bytes; coverType = c.type;
      }
    }

    const base: Record<string, unknown> = {
      caption,
      author: scraped.author ?? item.author,
      cover_path,
      title: item.title ?? scraped.title ?? null,
    };

    if (!caption && !scraped.jsonLdRecipe) {
      await db.from("items").update({
        ...base,
        status: "needs_caption",
        error: "Couldn't read the caption automatically. Paste it in to extract the recipe or tips.",
      }).eq("id", id);
      return;
    }

    if (!anthropic) {
      await db.from("items").update({ ...base, status: "ready", error: "ANTHROPIC_API_KEY not set – saved without extraction." }).eq("id", id);
      return;
    }

    const { data: folders } = await db.from("folders").select("id,name,parent_id");
    const folderList = describeFolders(folders ?? []);

    const content: Anthropic.ContentBlockParam[] = [];
    if (coverBytes && coverType && /image\/(jpeg|png|webp|gif)/.test(coverType) && coverBytes.length < 4_500_000) {
      content.push({
        type: "image",
        source: { type: "base64", media_type: coverType as "image/jpeg", data: toBase64(coverBytes) },
      });
    }
    content.push({
      type: "text",
      text: [
        `Source: ${item.source === "instagram" ? "Instagram post" : "Web page"} – ${item.url}`,
        scraped.author ? `Author: ${scraped.author}` : "",
        item.note ? `Note from the person who saved it: ${item.note}` : "",
        `Today: ${new Date().toLocaleDateString("de-AT", { timeZone: "Europe/Vienna", day: "numeric", month: "long", year: "numeric" })}`,
        `Existing folders (id: path):\n${folderList || "(none yet)"}`,
        scraped.jsonLdRecipe ? `Structured recipe data from the page (schema.org):\n${JSON.stringify(scraped.jsonLdRecipe).slice(0, 15000)}` : "",
        `Caption / page text:\n${(caption ?? "").slice(0, 15000)}`,
      ].filter(Boolean).join("\n\n"),
    });

    const response = await anthropic.messages.parse({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM,
      // "medium" leaves room for the Küchenchef's judgement (seasonality, upgrades) at about the same price.
      output_config: { effort: "medium", format: zodOutputFormat(Extraction) },
      messages: [{ role: "user", content }],
    });

    if (response.stop_reason === "refusal") throw new Error("The AI declined to process this post.");
    if (response.stop_reason === "max_tokens") throw new Error("The post was too long to process.");
    const x = response.parsed_output;
    if (!x) throw new Error("Could not read the AI's answer.");

    const validFolder = x.suggested_folder_id && (folders ?? []).some((f) => f.id === x.suggested_folder_id)
      ? x.suggested_folder_id : null;

    await db.from("items").update({
      ...base,
      title: item.title ?? x.title,
      summary: x.summary,
      content_type: x.content_type,
      recipe: x.recipe,
      places: x.places,
      tips: x.tips,
      tags: x.recipe && x.chef ? Array.from(new Set([...x.tags, x.chef.course.toLowerCase()])) : x.tags,
      chef: x.recipe ? x.chef : null,
      ...(item.auto_filed && !item.folder_id && validFolder ? { folder_id: validFolder } : {}),
      status: "ready",
      error: x.recipe && !x.recipe.complete ? "The recipe seems incomplete in the caption (maybe spoken in the video). You can add the missing parts by editing." : null,
    }).eq("id", id);
  } catch (e) {
    console.error("process failed", e);
    let msg = e instanceof Error ? e.message : String(e);
    if (e instanceof Anthropic.AuthenticationError) msg = "Claude API key is invalid.";
    else if (e instanceof Anthropic.RateLimitError) msg = "Claude API is busy – try again in a minute.";
    else if (e instanceof Anthropic.APIError) msg = `Claude API error: ${e.message}`;
    await db.from("items").update({ status: "error", error: msg }).eq("id", id);
  }
}

function describeFolders(folders: { id: string; name: string; parent_id: string | null }[]) {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const pathOf = (f: { name: string; parent_id: string | null }): string => {
    const parent = f.parent_id ? byId.get(f.parent_id) : null;
    return parent ? `${pathOf(parent)} › ${f.name}` : f.name;
  };
  return folders.map((f) => `${f.id}: ${pathOf(f)}`).sort((a, b) => a.split(": ")[1].localeCompare(b.split(": ")[1])).join("\n");
}

function toBase64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Fallback source adapter for anime1.in: resolves series/episodes by Bangumi/catalogue title
// and proxies standard-port HTTPS HLS playlists and segments through the Worker.
// No upstream scripts execute, no third-party URLs leak to clients, and no secrets are required.
import { CATALOG_SEED } from './catalog-data.js';
import { foldChinese } from './zh-fold.js';
import { chooseTitle, titleQueries, titleSimilarity, matchTitleKey, itemYears, matcherConfigured } from './title-match.js';
import { PlaybackError, plainText, upstream, boundedText, tvAppRequest, episodeHandle, episodeParts } from './adapter.js';

export const ANIME1_IN_ORIGIN = "https://anime1.in";
const ANIME1_IN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const ANIME1_IN_BGM_UA = "SamsungAnime1/1.1 (https://github.com/owen800q/Samsung-anime1)";
const ANIME1_IN_SEASONS = { winter: "冬", spring: "春", summer: "夏", autumn: "秋" };

const anime1InPageCache = new Map();
const anime1InBgmCache = new Map();
const anime1InMatchCache = new Map();
const anime1InSeriesCache = new Map();
const anime1InEpisodeCache = new Map();
const anime1InEpisodePending = new Map();
let anime1InSeedMap = null;

function anime1InSetCache(map, key, value, ttlMs, max = 48) {
    map.delete(key);
    while (map.size >= max) map.delete(map.keys().next().value);
    map.set(key, { value, expires: Date.now() + ttlMs });
}
function anime1InGetCache(map, key) {
    const entry = map.get(key);
    return entry && entry.expires > Date.now() ? entry.value : undefined;
}

// Look up a series from the bundled catalogue seed without calling janime.cc.
export function anime1InSeedItem(seriesId) {
    if (!anime1InSeedMap) {
        anime1InSeedMap = new Map();
        for (const row of CATALOG_SEED.rows) {
            if (!Array.isArray(row) || !Number.isSafeInteger(row[0])) continue;
            const title = plainText(String(row[1] || ""));
            if (!title) continue;
            const simplified = typeof row[2] === "string" ? plainText(row[2]) : "";
            const date = /^\d{4}-\d{2}-\d{2}$/.test(row[4] || "") ? row[4] : "";
            const year = /^\d{4}$/.test(String(row[3] ?? "")) ? String(row[3]) : date.slice(0, 4);
            anime1InSeedMap.set(row[0], {
                id: row[0],
                title,
                year,
                season: ANIME1_IN_SEASONS[row[6]] || "",
                date,
                bgmId: row[0],
                aliases: [...new Set([title, simplified].filter(Boolean))],
            });
        }
    }
    return anime1InSeedMap.get(Number(seriesId)) || null;
}

// Strict SSRF-safe validation for upstream HLS playlist, key and segment URLs.
// Cloudflare Workers only connects reliably on standard HTTPS port 443 (empty u.port).
export function anime1InSafeStreamUrl(input, base) {
    const raw = String(input || "").trim();
    if (!raw || /(?:^|\/)\.\.(?:\/|$)/.test(raw)) return null;
    let u;
    try {
        u = base ? new URL(raw, base) : new URL(raw);
    } catch {
        return null;
    }
    if (u.protocol !== "https:" || u.port || u.username || u.password || u.hash) return null;
    const host = u.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".invalid")) return null;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":")) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host)) return null;
    if (u.pathname.includes("..")) return null;
    return u.href;
}

function anime1InSafeSlug(path) {
    const m = String(path || "").trim().match(/^\/([a-z0-9][a-z0-9._-]{1,160})\/?$/i);
    return m && !m[1].includes("..") ? m[1] : null;
}

function anime1InSafeEpPath(path) {
    const m = String(path || "").trim().match(/^\/([a-z0-9][a-z0-9._-]{1,200})$/i);
    return m && !m[1].includes("..") ? "/" + m[1] : null;
}

async function anime1InFetchText(url, { timeout = 12000, max = 2000000, signal, headers = {} } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const combined = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
    try {
        let current = url;
        for (let hop = 0; hop < 3; hop++) {
            const response = await fetch(current, {
                redirect: "manual",
                signal: combined,
                headers: { "User-Agent": ANIME1_IN_UA, ...headers },
            });
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                const loc = response.headers.get("location");
                void response.body?.cancel();
                const next = loc ? anime1InSafeStreamUrl(loc, current) : null;
                if (!next) throw new PlaybackError("備用片源轉址無效。");
                current = next;
                continue;
            }
            if (!response.ok) {
                void response.body?.cancel();
                throw new PlaybackError("備用片源回應失敗（" + response.status + "）。");
            }
            return { text: await boundedText(response, max, combined), url: current };
        }
        throw new PlaybackError("備用片源轉址次數過多。");
    } catch (e) {
        if (e instanceof PlaybackError) throw e;
        throw new PlaybackError("備用片源連線逾時或失敗。", 504);
    } finally {
        clearTimeout(timer);
    }
}

async function anime1InFetchCachedHtml(path, ttlMs, signal) {
    const cached = anime1InGetCache(anime1InPageCache, path);
    if (cached !== undefined) return cached;
    const { text } = await anime1InFetchText(ANIME1_IN_ORIGIN + path, { signal, headers: { Referer: ANIME1_IN_ORIGIN + "/" } });
    anime1InSetCache(anime1InPageCache, path, text, ttlMs, 64);
    return text;
}

// Fetch Bangumi subject aliases (e.g. infobox 别名 has alternative Chinese translations like
// "被流放的开挂魔术师讴歌随心所欲第二人生" for subject 625799). Optional: never throws.
async function anime1InBangumiAliases(seriesId, signal) {
    const key = String(seriesId);
    const cached = anime1InGetCache(anime1InBgmCache, key);
    if (cached !== undefined) return cached;
    const cache = globalThis.caches?.default;
    const cacheReq = new Request("https://samsung-anime1-cache.invalid/anime1in-bgm/v1/" + key);
    try {
        const edge = await cache?.match(cacheReq).catch(() => null);
        if (edge) {
            const data = await edge.json();
            anime1InSetCache(anime1InBgmCache, key, data, 6 * 3600 * 1000, 128);
            return data;
        }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const combined = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
        let subject;
        try {
            const response = await fetch("https://api.bgm.tv/v0/subjects/" + key, {
                redirect: "manual",
                signal: combined,
                headers: { "User-Agent": ANIME1_IN_BGM_UA, Accept: "application/json" },
            });
            if (!response.ok) { void response.body?.cancel(); return null; }
            subject = JSON.parse(await boundedText(response, 500000, combined));
        } finally {
            clearTimeout(timer);
        }
        if (subject?.type !== 2) return null;
        const aliases = [];
        if (typeof subject.name_cn === "string" && subject.name_cn.trim()) aliases.push(plainText(subject.name_cn));
        if (typeof subject.name === "string" && subject.name.trim()) aliases.push(plainText(subject.name));
        for (const entry of Array.isArray(subject.infobox) ? subject.infobox : []) {
            if (!entry || !["中文名", "别名"].includes(entry.key)) continue;
            if (typeof entry.value === "string" && entry.value.trim()) aliases.push(plainText(entry.value));
            else if (Array.isArray(entry.value)) {
                for (const item of entry.value) {
                    if (typeof item?.v === "string" && item.v.trim()) aliases.push(plainText(item.v));
                }
            }
        }
        const date = typeof subject.date === "string" ? subject.date : "";
        const data = { aliases: [...new Set(aliases.filter(Boolean))], date, year: date.slice(0, 4) };
        anime1InSetCache(anime1InBgmCache, key, data, 6 * 3600 * 1000, 128);
        await cache?.put(cacheReq, Response.json(data, { headers: { "Cache-Control": "public, max-age=86400" } })).catch(() => {});
        return data;
    } catch {
        return null;
    }
}

export function parseAnime1InHome(html) {
    const bySlug = new Map();
    for (const row of html.matchAll(/<tr\b[^>]*class=["'][^"']*row-\d+[^"']*["'][^>]*>([\s\S]*?)<\/tr>/gi)) {
        const block = row[1];
        const col1 = block.match(/<td\b[^>]*class=["'][^"']*column-1[^"']*["'][^>]*>\s*<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
        if (!col1) continue;
        const slug = anime1InSafeSlug(plainText(col1[1]));
        const title = plainText(col1[2]);
        if (!slug || !title) continue;
        const col3 = block.match(/<td\b[^>]*class=["'][^"']*column-3[^"']*["'][^>]*>([\s\S]*?)<\/td>/i);
        const col6 = block.match(/<td\b[^>]*class=["'][^"']*column-6[^"']*["'][^>]*>([\s\S]*?)<\/td>/i);
        const yearMatch = (col3 ? plainText(col3[1]) : "").match(/\b(20\d{2}|19\d{2})\b/) || slug.match(/^(\d{4})-/);
        const year = yearMatch ? yearMatch[1] : "";
        // column-6 holds Simplified title + ASCII pinyin tokens; keep the non-pinyin prefix as alias.
        const col6Text = col6 ? plainText(col6[1]).replace(/\s+[a-z0-9:：_-]{4,}\s*$/i, "").trim() : "";
        const existing = bySlug.get(slug);
        if (existing) {
            if (title && !existing.aliases.includes(title)) existing.aliases.push(title);
            if (col6Text && !existing.aliases.includes(col6Text)) existing.aliases.push(col6Text);
        } else {
            bySlug.set(slug, { id: slug, slug, title, aliases: [...new Set([title, col6Text].filter(Boolean))], year });
        }
    }
    return [...bySlug.values()];
}

export function parseAnime1InSearch(html) {
    const bySlug = new Map();
    for (const art of html.matchAll(/<article\b([^>]*)>([\s\S]*?)<\/article>/gi)) {
        const attrs = art[1], body = art[2];
        const titleMatch = body.match(/<h[12]\b[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>\s*<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
        if (!titleMatch) continue;
        const epHref = plainText(titleMatch[1]);
        const rawTitle = plainText(titleMatch[2]);
        const seriesTitle = rawTitle.replace(/\s*[\[［][^\]］]+[\]］]\s*$/, "").trim();
        const postedHref = body.match(/<span\b[^>]*class=["'][^"']*posted-on[^"']*["'][^>]*>\s*<a\b[^>]*href=["']([^"']+)["']/i)?.[1];
        const postId = attrs.match(/\bid=["']post-([^"']+)["']/i)?.[1];
        const slug = anime1InSafeSlug(postedHref ? plainText(postedHref) : "") ||
            anime1InSafeSlug(postId ? "/" + postId + "/" : "") ||
            anime1InSafeSlug(epHref.replace(/-1\d{7}$/, "") + "/");
        if (!slug || !seriesTitle) continue;
        const year = slug.match(/^(\d{4})-/)?.[1] || "";
        const existing = bySlug.get(slug);
        if (existing) {
            if (!existing.aliases.includes(seriesTitle)) existing.aliases.push(seriesTitle);
        } else {
            bySlug.set(slug, { id: slug, slug, title: seriesTitle, aliases: [seriesTitle], year });
        }
    }
    return [...bySlug.values()];
}

export function parseAnime1InYearPage(html, fallbackYear = "") {
    const bySlug = new Map();
    for (const a of html.matchAll(/<a\b[^>]*href=["'](\/\d{4}-[a-z0-9-]+\/)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        const slug = anime1InSafeSlug(a[1]);
        const title = plainText(a[2]);
        if (!slug || !title) continue;
        const year = slug.match(/^(\d{4})-/)?.[1] || fallbackYear;
        const existing = bySlug.get(slug);
        if (existing) {
            if (!existing.aliases.includes(title)) existing.aliases.push(title);
        } else {
            bySlug.set(slug, { id: slug, slug, title, aliases: [title], year });
        }
    }
    return [...bySlug.values()];
}

const ANIME1_IN_ZH_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function anime1InSeasonNumber(title) {
    const s = foldChinese(String(title || "").normalize("NFKC")).toLowerCase();
    const m = s.match(/(?:第\s*([一二三四五六七八九十\d]+)\s*[季期部]|(?:season|part|s)\s*(\d+)|\b(\d+)(?:st|nd|rd|th)\s*season)/i);
    if (m) {
        const raw = m[1] || m[2] || m[3];
        return ANIME1_IN_ZH_NUM[raw] || Number(raw) || 1;
    }
    const tail = s.match(/\s([2-9])$/);
    return tail ? Number(tail[1]) : 1;
}

function anime1InLooseKey(title) {
    const normalized = foldChinese(String(title || "").normalize("NFKC"))
        .replace(/第\s*([一二三四五六七八九十])\s*([季期部])/g, (_, n, u) => "第" + (ANIME1_IN_ZH_NUM[n] || n) + u)
        .replace(/(?:season|s)\s*(\d+)/gi, "第$1季");
    return matchTitleKey(normalized);
}

export async function matchAnime1InSeries(item, candidates, env = {}) {
    if (!candidates.length) return null;
    const chosen = await chooseTitle(item, candidates, env, { scope: "bangumi", seriesId: item.id }).catch(() => null);
    if (chosen) return chosen;

    const years = itemYears(item);
    const sameYear = years.length ? candidates.filter(c => years.includes(c.year)) : candidates;
    if (!sameYear.length) return null;

    const names = [item.title, ...(item.aliases || [])].filter(Boolean);
    const looseKeys = new Set(names.map(anime1InLooseKey).filter(Boolean));
    const looseExact = sameYear.filter(c => [c.title, ...(c.aliases || [])].some(n => looseKeys.has(anime1InLooseKey(n))));
    if (looseExact.length === 1) return looseExact[0];

    // Without an LLM matcher, accept an unambiguous same-year, same-season high-similarity match.
    if (!matcherConfigured(env)) {
        const itemSeason = anime1InSeasonNumber(item.title);
        const scored = sameYear
            .filter(c => anime1InSeasonNumber(c.title) === itemSeason)
            .map(c => ({
                c,
                score: Math.max(...[c.title, ...(c.aliases || [])].flatMap(n => names.map(m => titleSimilarity(n, m)))),
            }))
            .sort((a, b) => b.score - a.score);
        if (scored.length && scored[0].score >= 0.72) {
            const second = scored[1]?.score ?? 0;
            if (scored[0].score - second >= 0.15) return scored[0].c;
        }
    }
    return null;
}

function anime1InSearchQueries(item) {
    const names = [item.title, ...(item.aliases || [])].filter(Boolean);
    const cjkNames = names.filter(n => /[\u3400-\u9fff]/.test(n));
    const ordered = [];
    const seen = new Set();
    const add = q => {
        const trimmed = String(q || "").trim().slice(0, 60);
        const k = matchTitleKey(trimmed);
        if (k.length < 2 || seen.has(k)) return;
        seen.add(k);
        ordered.push(trimmed);
    };
    for (const n of cjkNames) add(n);
    for (const n of cjkNames.slice(0, 2)) {
        for (const q of titleQueries(n)) add(q);
    }
    if (!ordered.length) {
        for (const q of titleQueries(item.title)) add(q);
    }
    return ordered.slice(0, 4);
}

export async function findAnime1InSeries(item, env = {}, signal) {
    if (!item || !item.title) return null;
    const cacheKey = String(item.id) + ":" + matchTitleKey(item.title) + ":" + (item.year || "");
    const mem = anime1InGetCache(anime1InMatchCache, cacheKey);
    if (mem !== undefined) return mem;

    const cache = globalThis.caches?.default;
    const edgeReq = new Request("https://samsung-anime1-cache.invalid/anime1in-match/v1/" + encodeURIComponent(cacheKey));
    const edge = await cache?.match(edgeReq).catch(() => null);
    if (edge) {
        const data = await edge.json();
        anime1InSetCache(anime1InMatchCache, cacheKey, data, data ? 6 * 3600 * 1000 : 10 * 60 * 1000, 128);
        return data;
    }

    // Enrich with Bangumi aliases (crucial when anime1.in uses an alternate Chinese translation).
    const bgm = await anime1InBangumiAliases(item.id, signal);
    const enriched = {
        ...item,
        year: item.year || bgm?.year || "",
        aliases: [...new Set([item.title, ...(item.aliases || []), ...(bgm?.aliases || [])].filter(Boolean))],
    };

    const candidates = new Map();
    const merge = list => {
        for (const c of list) {
            const prev = candidates.get(c.slug);
            if (prev) prev.aliases = [...new Set([...prev.aliases, ...c.aliases])];
            else candidates.set(c.slug, { ...c, aliases: [...c.aliases] });
        }
    };

    // 1. Check cached homepage list first (covers currently airing & recently updated anime).
    try {
        const homeHtml = await anime1InFetchCachedHtml("/", 15 * 60 * 1000, signal);
        merge(parseAnime1InHome(homeHtml));
        const direct = await matchAnime1InSeries(enriched, [...candidates.values()], {});
        if (direct) {
            const hit = { slug: direct.slug, title: direct.title, year: direct.year };
            anime1InSetCache(anime1InMatchCache, cacheKey, hit, 6 * 3600 * 1000, 128);
            await cache?.put(edgeReq, Response.json(hit, { headers: { "Cache-Control": "public, max-age=21600" } })).catch(() => {});
            return hit;
        }
    } catch { /* Continue to search even if homepage fails. */ }

    // 2. Search anime1.in using title + Bangumi aliases.
    const names = [enriched.title, ...enriched.aliases];
    const keys = new Set(names.map(matchTitleKey));
    const years = itemYears(enriched);
    for (const q of anime1InSearchQueries(enriched)) {
        try {
            const html = await anime1InFetchCachedHtml("/?s=" + encodeURIComponent(q), 10 * 60 * 1000, signal);
            merge(parseAnime1InSearch(html));
            const exactFound = [...candidates.values()].some(c =>
                (!years.length || years.includes(c.year)) && [c.title, ...c.aliases].some(n => keys.has(matchTitleKey(n)))
            );
            if (exactFound) break;
        } catch { /* Try next query. */ }
    }

    let matched = await matchAnime1InSeries(enriched, [...candidates.values()], env);

    // 3. Fallback to year index page (/y-YYYY) if still unmatched.
    if (!matched && /^\d{4}$/.test(enriched.year || "")) {
        try {
            const yearHtml = await anime1InFetchCachedHtml("/y-" + enriched.year, 15 * 60 * 1000, signal);
            merge(parseAnime1InYearPage(yearHtml, enriched.year));
            matched = await matchAnime1InSeries(enriched, [...candidates.values()], env);
        } catch { /* Ignore year page errors. */ }
    }

    const result = matched ? { slug: matched.slug, title: matched.title, year: matched.year } : null;
    const ttl = result ? 6 * 3600 : 600;
    anime1InSetCache(anime1InMatchCache, cacheKey, result, ttl * 1000, 128);
    await cache?.put(edgeReq, Response.json(result, { headers: { "Cache-Control": "public, max-age=" + ttl } })).catch(() => {});
    return result;
}

export function parseAnime1InSeriesPage(html, seriesSlug) {
    const episodes = [];
    for (const art of html.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)) {
        const body = art[1];
        const head = body.match(/<h[12]\b[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>\s*<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
        if (!head) continue;
        const epPath = anime1InSafeEpPath(plainText(head[1]));
        if (!epPath) continue;
        const rawTitle = plainText(head[2]);
        const inlinePlayer = body.match(/<iframe\b[^>]*class=["'][^"']*vframe[^"']*["'][^>]*src=["'](\/_player_[xy]_\/\d+)["']/i)?.[1] || null;
        const tagMatch = rawTitle.match(/[\[［]([^\]］]+)[\]］]\s*$/);
        const bracket = tagMatch ? tagMatch[1].trim() : "";
        const numFromHref = epPath.match(/-1(\d{4})000$/)?.[1];
        let epNum = null;
        if (/^\d{1,3}$/.test(bracket) && Number(bracket) < 900) epNum = Number(bracket);
        else if (!bracket && numFromHref && Number(numFromHref) < 900) epNum = Number(numFromHref);
        const tag = epNum != null ? String(epNum).padStart(2, "0") : (bracket || epPath.slice(1));
        episodes.push({ epPath, rawTitle, epNum, tag, inlinePlayer });
    }
    const nextMatch = html.match(new RegExp(`href=["']/${seriesSlug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/page/(\\d+)/?["']`, "i"));
    const pageNums = [...html.matchAll(new RegExp(`href=["']/${seriesSlug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/page/(\\d+)/?["']`, "gi"))].map(m => Number(m[1]));
    return { episodes, pageNums, hasNext: Boolean(nextMatch) };
}

export async function loadAnime1InSeries(seriesId, { item, env = {}, refresh = false, signal } = {}) {
    const id = Number(seriesId);
    const cacheKey = String(id);
    if (!refresh) {
        const cached = anime1InGetCache(anime1InSeriesCache, cacheKey);
        if (cached) return cached;
    }
    const catalogueEntry = item || anime1InSeedItem(id);
    if (!catalogueEntry) throw new PlaybackError("備用片源找不到這套動畫。", 404);
    const found = await findAnime1InSeries(catalogueEntry, env, signal);
    if (!found) throw new PlaybackError("備用片源暫未收錄這套動畫。", 404);

    const collected = [];
    const seenPaths = new Set();
    let maxPages = 1;
    for (let page = 1; page <= Math.min(maxPages, 15); page++) {
        const path = "/" + found.slug + (page > 1 ? "/page/" + page : "/");
        const { text } = await anime1InFetchText(ANIME1_IN_ORIGIN + path, { signal, headers: { Referer: ANIME1_IN_ORIGIN + "/" } });
        const parsed = parseAnime1InSeriesPage(text, found.slug);
        for (const ep of parsed.episodes) {
            if (seenPaths.has(ep.epPath)) continue;
            seenPaths.add(ep.epPath);
            collected.push(ep);
        }
        for (const p of parsed.pageNums) if (p > maxPages && p <= 15) maxPages = p;
        if (!parsed.episodes.length) break;
    }
    if (!collected.length) throw new PlaybackError("備用片源暫時未有這套動畫的集數。", 422);

    // Order ascending: numbered episodes first, then specials.
    collected.reverse();
    const taken = new Set();
    let other = 900;
    const baseTitle = catalogueEntry.title || found.title;
    const episodes = [];
    for (const ep of collected) {
        const key = ep.epNum != null ? ep.epNum : (other < 1000 ? other++ : -1);
        if (key < 0 || taken.has(key)) continue;
        taken.add(key);
        const isNumeric = ep.epNum != null || /^\d+(?:\.\d+)?$/.test(ep.tag);
        const label = isNumeric ? "第 " + Number(ep.epNum ?? ep.tag) + " 集" : ep.tag;
        episodes.push({
            key,
            slug: ep.epNum != null ? String(ep.epNum) : ep.tag,
            label,
            url: episodeHandle(id, key),
            title: baseTitle + " [" + ep.tag + "]",
            epPath: ep.epPath,
            inlinePlayer: ep.inlinePlayer,
            sourceUrl: ANIME1_IN_ORIGIN + ep.epPath,
        });
    }
    episodes.sort((a, b) => a.key - b.key);
    const data = { id, title: baseTitle, episodes, airing: true, source: "anime1.in", seriesSlug: found.slug, seriesUrl: ANIME1_IN_ORIGIN + "/" + found.slug + "/" };
    anime1InSetCache(anime1InSeriesCache, cacheKey, data, 5 * 60 * 1000, 32);
    return data;
}

export function parseAnime1InEpisodePlayers(html, fallbackPlayer = null) {
    const out = [];
    const seen = new Set();
    const add = p => {
        if (!p || !/^\/_player_[xy]_\/\d{1,12}$/.test(p) || seen.has(p)) return;
        seen.add(p);
        out.push(p);
    };
    const def = html.match(/<iframe\b[^>]*class=["'][^"']*vframe[^"']*["'][^>]*src=["'](\/_player_[xy]_\/\d{1,12})["']/i)?.[1];
    add(def);
    for (const m of html.matchAll(/\burl=["'](\/_player_[xy]_\/\d{1,12})["']/gi)) add(m[1]);
    add(fallbackPlayer);
    return out.slice(0, 8);
}

export function parseHlsMasterVariants(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    const variants = [];
    let bandwidth = 0;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith("#EXT-X-STREAM-INF:")) {
            const bw = line.match(/BANDWIDTH=(\d+)/i);
            bandwidth = bw ? Number(bw[1]) : 0;
            continue;
        }
        if (line.startsWith("#")) continue;
        const url = anime1InSafeStreamUrl(line, baseUrl);
        if (url) variants.push({ url, bandwidth });
        bandwidth = 0;
    }
    return variants.sort((a, b) => b.bandwidth - a.bandwidth);
}

export function parseHlsMediaPlaylist(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    if (!lines[0]?.trim().startsWith("#EXTM3U")) return null;
    const segments = [];
    const keys = [];
    const rewrittenTemplate = [];
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith("#EXT-X-KEY:")) {
            const uriMatch = line.match(/\bURI="([^"]+)"/i);
            if (uriMatch) {
                const keyUrl = anime1InSafeStreamUrl(uriMatch[1], baseUrl);
                if (!keyUrl) return null;
                let keyIdx = keys.indexOf(keyUrl);
                if (keyIdx < 0) {
                    if (keys.length >= 100) return null;
                    keyIdx = keys.length;
                    keys.push(keyUrl);
                }
                rewrittenTemplate.push({ type: "key", line, keyIdx });
            } else {
                rewrittenTemplate.push({ type: "raw", line });
            }
            continue;
        }
        if (line.startsWith("#EXT-X-MAP:")) {
            const uriMatch = line.match(/\bURI="([^"]+)"/i);
            if (uriMatch) {
                const segUrl = anime1InSafeStreamUrl(uriMatch[1], baseUrl);
                if (!segUrl) return null;
                if (segments.length >= 5000) return null;
                const segIdx = segments.length;
                segments.push(segUrl);
                rewrittenTemplate.push({ type: "map", line, segIdx });
            } else {
                rewrittenTemplate.push({ type: "raw", line });
            }
            continue;
        }
        if (line.startsWith("#")) {
            rewrittenTemplate.push({ type: "raw", line });
            continue;
        }
        const segUrl = anime1InSafeStreamUrl(line, baseUrl);
        if (!segUrl) return null;
        if (segments.length >= 5000) return null;
        const segIdx = segments.length;
        segments.push(segUrl);
        rewrittenTemplate.push({ type: "seg", segIdx });
    }
    if (!segments.length) return null;
    return { segments, keys, template: rewrittenTemplate };
}

export function renderHlsPlaylist(parsed, id, mirrorIndex) {
    const base = "/api/media?id=" + id + "&src=anime1in&m=" + mirrorIndex;
    return parsed.template.map(item => {
        if (item.type === "seg") return base + "&seg=" + item.segIdx;
        if (item.type === "key") return item.line.replace(/\bURI="[^"]+"/i, 'URI="' + base + '&key=' + item.keyIdx + '"');
        if (item.type === "map") return item.line.replace(/\bURI="[^"]+"/i, 'URI="' + base + '&seg=' + item.segIdx + '"');
        return item.line;
    }).join("\n") + "\n";
}

async function probeAnime1InMirror(playerPath, epUrl, order, signal) {
    const { text: playerHtml } = await anime1InFetchText(ANIME1_IN_ORIGIN + playerPath, { timeout: 6000, max: 100000, signal, headers: { Referer: epUrl } });
    const srcMatch = playerHtml.match(/<source\b[^>]*src=["']([^"']+)["']/i);
    const streamUrl = srcMatch ? anime1InSafeStreamUrl(plainText(srcMatch[1])) : null;
    if (!streamUrl) return null;
    const { text: firstText, url: firstUrl } = await anime1InFetchText(streamUrl, { timeout: 6000, max: 512000, signal });
    if (!firstText.trimStart().startsWith("#EXTM3U")) return null;
    let mediaText = firstText;
    let mediaUrl = firstUrl;
    let bandwidth = 0;
    if (firstText.includes("#EXT-X-STREAM-INF:")) {
        const variants = parseHlsMasterVariants(firstText, firstUrl);
        if (!variants.length) return null;
        const chosen = variants[0];
        bandwidth = chosen.bandwidth;
        const res = await anime1InFetchText(chosen.url, { timeout: 6000, max: 512000, signal });
        mediaText = res.text;
        mediaUrl = res.url;
    }
    const parsed = parseHlsMediaPlaylist(mediaText, mediaUrl);
    if (!parsed) return null;
    return {
        order,
        bandwidth,
        encrypted: parsed.keys.length > 0,
        segments: parsed.segments,
        keys: parsed.keys,
        template: parsed.template,
    };
}

async function loadAnime1InEpisodeMirrors(seriesId, key, { item, env = {}, refresh = false, signal } = {}) {
    const epId = String(Number(seriesId) * 1000 + Number(key));
    if (!refresh) {
        const cached = anime1InGetCache(anime1InEpisodeCache, epId);
        if (cached) return cached;
    }
    const cache = globalThis.caches?.default;
    const edgeReq = new Request("https://samsung-anime1-cache.invalid/anime1in-ep/v1/" + epId);
    if (!refresh) {
        const edge = await cache?.match(edgeReq).catch(() => null);
        if (edge) {
            const data = await edge.json();
            anime1InSetCache(anime1InEpisodeCache, epId, data, 15 * 60 * 1000, 32);
            return data;
        }
    }
    if (anime1InEpisodePending.has(epId)) return anime1InEpisodePending.get(epId);

    const task = (async () => {
        const seriesData = await loadAnime1InSeries(seriesId, { item, env, refresh, signal });
        const at = seriesData.episodes.findIndex(e => e.key === key);
        if (at < 0) throw new PlaybackError("備用片源暫時沒有這一集。", 404);
        const episode = seriesData.episodes[at];
        const { text: epHtml } = await anime1InFetchText(episode.sourceUrl, { signal, headers: { Referer: seriesData.seriesUrl } });
        const players = parseAnime1InEpisodePlayers(epHtml, episode.inlinePlayer);
        if (!players.length) throw new PlaybackError("備用片源這一集未提供播放連結。", 422);

        const probeCtrl = new AbortController();
        const probeSignal = signal ? AbortSignal.any([probeCtrl.signal, signal]) : probeCtrl.signal;
        let graceTimer = null;
        const armGrace = () => {
            if (!graceTimer) graceTimer = setTimeout(() => probeCtrl.abort(), 1800);
        };
        let settled;
        try {
            settled = await Promise.allSettled(players.map((p, idx) =>
                probeAnime1InMirror(p, episode.sourceUrl, idx, probeSignal).then(res => {
                    if (res) armGrace();
                    return res;
                })
            ));
        } finally {
            clearTimeout(graceTimer);
        }
        const mirrors = settled
            .filter(r => r.status === "fulfilled" && r.value)
            .map(r => r.value)
            .sort((a, b) => Number(a.encrypted) - Number(b.encrypted) || b.bandwidth - a.bandwidth || a.order - b.order);
        if (!mirrors.length) throw new PlaybackError("備用片源目前所有分流都無法連線，請稍後重試。", 502);

        const near = e => e ? { title: e.title, url: e.url } : null;
        const result = {
            url: episode.url,
            title: episode.title,
            seriesId: String(seriesId),
            sourceUrl: episode.sourceUrl,
            previous: near(seriesData.episodes[at - 1]),
            next: near(seriesData.episodes[at + 1]),
            mirrors,
        };
        anime1InSetCache(anime1InEpisodeCache, epId, result, 15 * 60 * 1000, 32);
        await cache?.put(edgeReq, Response.json(result, { headers: { "Cache-Control": "public, max-age=900" } })).catch(() => {});
        return result;
    })().finally(() => anime1InEpisodePending.delete(epId));

    anime1InEpisodePending.set(epId, task);
    return task;
}

export async function resolveAnime1InEpisode(url, { item, env = {}, refresh = false, mirror = 0, signal } = {}) {
    const { series, key } = episodeParts(url);
    const data = await loadAnime1InEpisodeMirrors(series, key, { item, env, refresh, signal });
    const m = Number.isInteger(mirror) && mirror >= 0 && mirror < data.mirrors.length ? mirror : 0;
    const id = new URL(data.url).pathname.slice(1);
    return {
        url: data.url,
        title: data.title,
        seriesId: data.seriesId,
        media: "/api/media?id=" + id + "&src=anime1in&m=" + m,
        mediaType: "hls",
        source: "anime1.in",
        sourceUrl: data.sourceUrl,
        mirror: m,
        mirrors: data.mirrors.length,
        previous: data.previous,
        next: data.next,
    };
}

export async function listAnime1InSeriesEpisodes(seriesId, title, page = 1, { item, env = {} } = {}) {
    if (!/^\d{1,10}$/.test(String(seriesId)) || !Number.isInteger(page) || page < 1 || page > 100) throw new PlaybackError("動畫編號或頁碼無效。", 400);
    if (page > 1) throw new PlaybackError("沒有更多集數。", 404);
    const data = await loadAnime1InSeries(Number(seriesId), { item, env });
    return {
        title: title || data.title,
        episodes: data.episodes.map(e => ({ url: e.url, title: e.title, label: e.label })),
        nextPage: null,
        airing: data.airing,
        source: "anime1.in",
    };
}

async function fetchSafeUpstreamMedia(targetUrl, { method = "GET", range } = {}) {
    let current = targetUrl;
    const headers = new Headers({ "User-Agent": ANIME1_IN_UA });
    if (range) headers.set("Range", range);
    for (let hops = 0; hops < 3; hops++) {
        const response = await upstream(current, { method, headers });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const loc = response.headers.get("Location");
            void response.body?.cancel();
            const next = loc ? anime1InSafeStreamUrl(loc, current) : null;
            if (!next) throw new PlaybackError("備用片源轉址無效。");
            current = next;
            continue;
        }
        return response;
    }
    throw new PlaybackError("備用片源轉址次數過多。");
}

export async function streamAnime1InMedia(request, env = {}, item = null) {
    const u = new URL(request.url);
    const id = u.searchParams.get("id") || "";
    if (!/^\d{1,10}$/.test(id)) throw new PlaybackError("影片編號無效。", 400);
    const mRaw = u.searchParams.get("m") ?? "0";
    if (!/^\d{1,2}$/.test(mRaw)) throw new PlaybackError("分流編號無效。", 400);
    const m = Number(mRaw);
    const segRaw = u.searchParams.get("seg");
    const keyRaw = u.searchParams.get("key");
    if (segRaw != null && keyRaw != null) throw new PlaybackError("影片參數無效。", 400);
    if (segRaw != null && !/^\d{1,4}$/.test(segRaw)) throw new PlaybackError("影片分段編號無效。", 400);
    if (keyRaw != null && !/^\d{1,2}$/.test(keyRaw)) throw new PlaybackError("影片金鑰編號無效。", 400);

    const { series, key } = episodeParts("https://anime1.me/" + id);
    const data = await loadAnime1InEpisodeMirrors(series, key, { item, env });
    const mirror = data.mirrors[m];
    if (!mirror) throw new PlaybackError("找不到指定的備用分流。", 404);

    const baseHeaders = {
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": tvAppRequest(request) ? "cross-origin" : "same-origin",
    };

    if (segRaw == null && keyRaw == null) {
        const playlist = renderHlsPlaylist(mirror, id, m);
        return new Response(request.method === "HEAD" ? null : playlist, {
            status: 200,
            headers: {
                ...baseHeaders,
                "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
                "Cache-Control": "private, no-store",
            },
        });
    }

    if (keyRaw != null) {
        const keyUrl = mirror.keys[Number(keyRaw)];
        if (!keyUrl) throw new PlaybackError("找不到影片解密金鑰。", 404);
        const response = await fetchSafeUpstreamMedia(keyUrl, { method: request.method === "HEAD" ? "HEAD" : "GET" });
        if (!response.ok) {
            void response.body?.cancel();
            throw new PlaybackError("載入影片金鑰失敗（" + response.status + "）。");
        }
        if (request.method === "HEAD") return new Response(null, { status: 200, headers: { ...baseHeaders, "Content-Type": "application/octet-stream", "Cache-Control": "private, max-age=300" } });
        const buf = await response.arrayBuffer();
        if (buf.byteLength === 0 || buf.byteLength > 1024) throw new PlaybackError("影片金鑰格式無效。");
        return new Response(buf, { status: 200, headers: { ...baseHeaders, "Content-Type": "application/octet-stream", "Cache-Control": "private, max-age=300" } });
    }

    const segUrl = mirror.segments[Number(segRaw)];
    if (!segUrl) throw new PlaybackError("找不到影片分段。", 404);
    const range = request.headers.get("Range");
    if (range && (!/^bytes=(?:\d+-\d*|-\d+)$/.test(range) || range.length > 80))
        throw new PlaybackError("不支援此影片範圍請求。", 416);

    const response = await fetchSafeUpstreamMedia(segUrl, { method: request.method === "HEAD" ? "HEAD" : "GET", range });
    const output = new Headers({ ...baseHeaders, "Cache-Control": "private, max-age=300" });
    if (response.status === 416) {
        const cr = response.headers.get("Content-Range");
        if (cr) output.set("Content-Range", cr);
        await response.body?.cancel();
        return new Response(null, { status: 416, headers: output });
    }
    if (!response.ok) {
        void response.body?.cancel();
        throw new PlaybackError("載入影片分段失敗（" + response.status + "）。");
    }
    const ct = (response.headers.get("Content-Type") || "").toLowerCase();
    if (ct.startsWith("text/html") || ct.startsWith("application/json")) {
        await response.body?.cancel();
        throw new PlaybackError("備用片源未回傳影片分段資料。");
    }
    output.set("Content-Type", ct.startsWith("video/") ? ct : "video/mp2t");
    for (const name of ["Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag"]) {
        const value = response.headers.get(name);
        if (value) output.set(name, value);
    }
    return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers: output });
}

export function clearAnime1InCaches() {
    anime1InPageCache.clear();
    anime1InBgmCache.clear();
    anime1InMatchCache.clear();
    anime1InSeriesCache.clear();
    anime1InEpisodeCache.clear();
    anime1InEpisodePending.clear();
}

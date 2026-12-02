import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import {
  anime1InSafeStreamUrl,
  parseAnime1InHome,
  parseAnime1InSearch,
  parseAnime1InSeriesPage,
  parseHlsMediaPlaylist,
  renderHlsPlaylist,
  clearAnime1InCaches,
} from '../src/anime1-in.js';
import { seriesPage } from './helpers/janime.mjs';

const origin = 'https://samsung-anime1.pages.dev';
const env = { ASSETS: { fetch: async () => new Response('player assets') } };
const call = (path, options) => worker.fetch(new Request(origin + path, options), env);
const post = value => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

const SLUG = '2026-bei-liu-fang-de-kai-gua-mo-shu-shi-ou-ge-sui-xin-suo-yu-di-er-ren-sheng';
const EP9 = '/' + SLUG + '-10009000';
const EP8 = '/' + SLUG + '-10008000';

const HOME_HTML = `
<table id="tablepress-1"><tbody>
  <tr class="row-2 even">
    <td class="column-1"><a href="/2026-other-show/">其他動畫</a></td>
    <td class="column-2">連載中(05)</td>
    <td class="column-3">2026</td>
    <td class="column-6">其他动画 qitadonghua </td>
  </tr>
  <tr class="row-3 odd">
    <td class="column-1"><a href="/${SLUG}/">被流放的開掛魔術師謳歌隨心所欲第二人生</a></td>
    <td class="column-2">連載中(09)</td>
    <td class="column-3">2026</td>
    <td class="column-6">被流放的开挂魔术师讴歌随心所欲第二人生 beiliufang </td>
  </tr>
</tbody></table>`;

const SERIES_HTML = `
<article id="post-${SLUG}-10009000">
  <h2 class="entry-title"><a href="${EP9}">被流放的開掛魔術師謳歌隨心所欲第二人生 [09]</a></h2>
  <iframe class="vframe" src="/_player_y_/1344101"></iframe>
</article>
<article id="post-${SLUG}-10008000">
  <h2 class="entry-title"><a href="${EP8}">被流放的開掛魔術師謳歌隨心所欲第二人生 [08]</a></h2>
  <iframe class="vframe" src="/_player_y_/1335162"></iframe>
</article>`;

const EP9_HTML = `
<div class="entry-content">
  <iframe name="vframe" class="vframe" src="/_player_x_/101"></iframe>
  <button class="play-select" url="/_player_x_/101">分流1</button>
  <button class="play-select" url="/_player_x_/102">分流2</button>
  <button class="play-select" url="/_player_x_/103">分流3</button>
  <button class="play-select" url="/_player_x_/104">分流4</button>
</div>`;

const BGM_625799 = {
  id: 625799,
  type: 2,
  name: '追放されたチート付与魔術師は気ままなセカンドライフを謳歌する。',
  name_cn: '被放逐的作弊赋予魔术师享受随心所欲的第二人生。',
  date: '2026-10-06',
  infobox: [
    { key: '中文名', value: '被放逐的作弊赋予魔术师享受随心所欲的第二人生。' },
    { key: '别名', value: [{ v: '被流放的开挂魔术师讴歌随心所欲第二人生' }] },
  ],
};

function mockAnime1InFallback(t, { janimeStatus = 403, janimeBody = 'challenge', janimeMainlandOnly = false } = {}) {
  clearAnime1InCaches();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input);
    requests.push({ url, method: init.method || 'GET', headers: new Headers(init.headers) });
    assert.equal(init.redirect, 'manual');

    if (url === 'https://janime.cc/zh-tw/watch/625799') {
      if (janimeMainlandOnly) {
        return new Response(seriesPage({ id: 625799, title: '被放逐的作弊賦予魔術師享受隨心所欲的第二人生。', episodes: [{ slug: 9, m3u8: true }] }));
      }
      return new Response(janimeBody, { status: janimeStatus });
    }
    if (url === 'https://janime.cc/search-index.zh-tw.min.json') return new Response('challenge', { status: 403 });
    if (url === 'https://api.bgm.tv/v0/subjects/625799') return Response.json(BGM_625799);
    if (url === 'https://anime1.in/') return new Response(HOME_HTML);
    if (url === `https://anime1.in/${SLUG}/`) return new Response(SERIES_HTML);
    if (url === `https://anime1.in${EP9}`) return new Response(EP9_HTML);

    // Mirror 1: segments on non-standard port :65 (incompatible with Workers fetch) -> must be skipped
    if (url === 'https://anime1.in/_player_x_/101') return new Response('<source src="https://bfikuncdn.com/m1/index.m3u8" type="application/x-mpegURL" />');
    if (url === 'https://bfikuncdn.com/m1/index.m3u8') return new Response('#EXTM3U\n#EXTINF:3.0,\nhttps://kkzycdn.com:65/seg0.ts\n');

    // Mirror 2: dead mirror (444) -> must be skipped
    if (url === 'https://anime1.in/_player_x_/102') return new Response('<source src="https://dead.example.com/m2/index.m3u8" type="application/x-mpegURL" />');
    if (url === 'https://dead.example.com/m2/index.m3u8') return new Response('', { status: 444 });

    // Mirror 3: valid port-443 AES-128 encrypted HLS -> ranked after unencrypted
    if (url === 'https://anime1.in/_player_x_/103') return new Response('<source src="https://enc.example.com/m3/index.m3u8" type="application/x-mpegURL" />');
    if (url === 'https://enc.example.com/m3/index.m3u8') {
      return new Response('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-KEY:METHOD=AES-128,URI="enc.key"\n#EXTINF:4.0,\nseg0.ts\n');
    }
    if (url === 'https://enc.example.com/m3/enc.key') return new Response(new Uint8Array(16).fill(7), { headers: { 'Content-Type': 'application/octet-stream' } });
    if (url === 'https://enc.example.com/m3/seg0.ts') return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), { headers: { 'Content-Type': 'video/mp2t', 'Content-Length': '4' } });

    // Mirror 4: valid port-443 unencrypted master -> variant HLS -> preferred as m=0
    if (url === 'https://anime1.in/_player_x_/104') return new Response('<source src="https://cdn.example.com/m4/master.m3u8" type="application/x-mpegURL" />');
    if (url === 'https://cdn.example.com/m4/master.m3u8') {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3375000,RESOLUTION=1920x1080\n/m4/1080p/index.m3u8\n');
    }
    if (url === 'https://cdn.example.com/m4/1080p/index.m3u8') {
      return new Response('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXTINF:3.44,\n/m4/1080p/seg0.ts\n#EXTINF:2.56,\n/m4/1080p/seg1.ts\n#EXT-X-ENDLIST\n');
    }
    if (url === 'https://cdn.example.com/m4/1080p/seg0.ts') {
      return new Response(init.method === 'HEAD' ? null : new Uint8Array([0x47, 0x00, 0x01, 0x02]), {
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4', 'Accept-Ranges': 'bytes' },
      });
    }
    // Backup inline player from series page (also non-standard port)
    if (url === 'https://anime1.in/_player_y_/1344101') return new Response('<source src="https://bfikuncdn.com/m1/index.m3u8" />');

    throw new Error('Unexpected fetch URL: ' + url);
  });
  return requests;
}

test('anime1InSafeStreamUrl enforces standard-port HTTPS and blocks SSRF targets', () => {
  assert.equal(anime1InSafeStreamUrl('https://v.lzv40.com/20261202/a/index.m3u8'), 'https://v.lzv40.com/20261202/a/index.m3u8');
  assert.equal(anime1InSafeStreamUrl('/a/seg0.ts', 'https://v.lzv40.com/x/index.m3u8'), 'https://v.lzv40.com/a/seg0.ts');
  for (const bad of [
    'http://v.lzv40.com/index.m3u8',
    'https://kkzycdn.com:65/seg0.ts',
    'https://c.baisiweiting.com:18443/seg0.ts',
    'https://localhost/seg0.ts',
    'https://127.0.0.1/seg0.ts',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::1]/seg0.ts',
    'https://internal.local/seg0.ts',
    'https://user:pass@v.lzv40.com/seg0.ts',
    'https://v.lzv40.com/a/../secret',
    'https://v.lzv40.com/a.ts#frag',
  ]) {
    assert.equal(anime1InSafeStreamUrl(bad), null, 'must reject ' + bad);
  }
});

test('parsers extract anime1.in homepage, search, series episodes and HLS playlists cleanly', () => {
  const home = parseAnime1InHome(HOME_HTML);
  assert.equal(home.length, 2);
  assert.equal(home[1].slug, SLUG);
  assert.equal(home[1].year, '2026');
  assert.ok(home[1].aliases.includes('被流放的开挂魔术师讴歌随心所欲第二人生'));

  const search = parseAnime1InSearch(`<article id="post-${SLUG}"><h2 class="entry-title"><a href="${EP9}">被流放的開掛魔術師謳歌隨心所欲第二人生 [09]</a></h2><span class="posted-on"><a href="/${SLUG}/">2026-12-02</a></span></article>`);
  assert.equal(search.length, 1);
  assert.equal(search[0].slug, SLUG);
  assert.equal(search[0].title, '被流放的開掛魔術師謳歌隨心所欲第二人生');

  const series = parseAnime1InSeriesPage(SERIES_HTML, SLUG);
  assert.equal(series.episodes.length, 2);
  assert.equal(series.episodes[0].epNum, 9);

  const parsed = parseHlsMediaPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="enc.key"\n#EXTINF:3.0,\nseg0.ts\n', 'https://cdn.example.com/hls/index.m3u8');
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.keys.length, 1);
  const rendered = renderHlsPlaylist(parsed, '625799009', 0);
  assert.match(rendered, /URI="\/api\/media\?id=625799009&src=anime1in&m=0&key=0"/);
  assert.match(rendered, /\n\/api\/media\?id=625799009&src=anime1in&m=0&seg=0\n/);
});

test('when janime.cc returns 403, /api/resolve auto-switches to anime1.in and proxies HLS safely', async t => {
  mockAnime1InFallback(t, { janimeStatus: 403 });
  const res = await call('/api/resolve', post({ url: 'https://anime1.me/625799009' }));
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.source, 'anime1.in');
  assert.equal(payload.mediaType, 'hls');
  assert.equal(payload.media, '/api/media?id=625799009&src=anime1in&m=0');
  assert.equal(payload.mirror, 0);
  assert.equal(payload.mirrors, 2);
  assert.equal(payload.sourceUrl, 'https://anime1.in' + EP9);
  assert.equal(payload.previous.url, 'https://anime1.me/625799008');
  assert.equal(payload.next, null);
  assert.equal(JSON.stringify(payload).includes('cdn.example.com'), false, 'upstream stream host stays on server');

  // Rewritten playlist (mirror 0: unencrypted 1080p)
  const pl = await call(payload.media);
  assert.equal(pl.status, 200);
  assert.match(pl.headers.get('content-type'), /mpegurl/i);
  const plText = await pl.text();
  assert.ok(plText.startsWith('#EXTM3U\n'));
  assert.ok(plText.includes('/api/media?id=625799009&src=anime1in&m=0&seg=0'));
  assert.ok(plText.includes('/api/media?id=625799009&src=anime1in&m=0&seg=1'));
  assert.equal(plText.includes('cdn.example.com'), false);

  // Proxied TS segment (octet-stream normalized to video/mp2t)
  const seg = await call('/api/media?id=625799009&src=anime1in&m=0&seg=0');
  assert.equal(seg.status, 200);
  assert.equal(seg.headers.get('content-type'), 'video/mp2t');
  assert.equal(seg.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal((await seg.arrayBuffer()).byteLength, 4);

  // TV app gets cross-origin CORP + CORS on HLS playlist & segments
  const tvHeaders = { 'User-Agent': 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0)', Origin: 'null', 'Sec-Fetch-Site': 'cross-site' };
  const tvSeg = await call('/api/media?id=625799009&src=anime1in&m=0&seg=0', { headers: tvHeaders });
  assert.equal(tvSeg.status, 200);
  assert.equal(tvSeg.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.equal(tvSeg.headers.get('access-control-allow-origin'), 'null');

  // Mirror 1 (AES-128) proxies key & segment
  const m1Res = await call('/api/resolve', post({ url: 'https://anime1.me/625799009', fallback: true, mirror: 1 }));
  assert.equal(m1Res.status, 200);
  const m1 = await m1Res.json();
  assert.equal(m1.media, '/api/media?id=625799009&src=anime1in&m=1');
  const m1Pl = await (await call(m1.media)).text();
  assert.ok(m1Pl.includes('URI="/api/media?id=625799009&src=anime1in&m=1&key=0"'));
  const keyRes = await call('/api/media?id=625799009&src=anime1in&m=1&key=0');
  assert.equal(keyRes.status, 200);
  assert.equal((await keyRes.arrayBuffer()).byteLength, 16);

  // Invalid params are rejected
  assert.equal((await call('/api/media?id=625799009&src=evil')).status, 400);
  assert.equal((await call('/api/media?id=625799009&src=anime1in&m=99')).status, 404);
  assert.equal((await call('/api/media?id=625799009&src=anime1in&m=0&seg=9999')).status, 404);
  assert.equal((await call('/api/media?id=625799009&src=anime1in&m=0&seg=0&key=0')).status, 400);
});

test('when janime.cc is blocked, /api/series and /api/episodes also auto-switch to anime1.in', async t => {
  mockAnime1InFallback(t, { janimeStatus: 403 });
  const seriesRes = await call('/api/series?id=625799&page=1');
  assert.equal(seriesRes.status, 200);
  const seriesData = await seriesRes.json();
  assert.equal(seriesData.source, 'anime1.in');
  assert.deepEqual(seriesData.episodes.map(e => e.url), ['https://anime1.me/625799008', 'https://anime1.me/625799009']);

  const epRes = await call('/api/episodes?url=' + encodeURIComponent('https://anime1.me/625799009') + '&page=1');
  assert.equal(epRes.status, 200);
  const epData = await epRes.json();
  assert.equal(epData.source, 'anime1.in');
  assert.equal(epData.episodes.length, 2);
});

test('when janime.cc has only a mainland m3u8 route, /api/resolve auto-switches to anime1.in', async t => {
  mockAnime1InFallback(t, { janimeMainlandOnly: true });
  const res = await call('/api/resolve', post({ url: 'https://anime1.me/625799009' }));
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.source, 'anime1.in');
  assert.equal(payload.mediaType, 'hls');
});

test('explicit fallback skips janime.cc even when janime.cc would succeed', async t => {
  const requests = mockAnime1InFallback(t, { janimeStatus: 200 });
  const res = await call('/api/resolve', post({ url: 'https://anime1.me/625799009', fallback: true }));
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.source, 'anime1.in');
  assert.equal(requests.some(r => r.url.includes('janime.cc')), false, 'explicit fallback must not call janime.cc');
});

test('when both janime.cc and anime1.in fail, the primary error and sourceDown flag are preserved', async t => {
  clearAnime1InCaches();
  t.mock.method(globalThis, 'fetch', async url => {
    const s = String(url);
    if (s.includes('janime.cc')) return new Response('down', { status: 521 });
    return new Response('unavailable', { status: 503 });
  });
  const res = await call('/api/resolve', post({ url: 'https://anime1.me/625799009', refresh: true }));
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.sourceDown, true);
  assert.match(body.error, /原站 521/);
});

test('older series not on anime1.in homepage are discovered via search without confusing seasons', async t => {
  clearAnime1InCaches();
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input);
    assert.equal(init.redirect, 'manual');
    if (url === 'https://janime.cc/zh-tw/watch/625799') return new Response('challenge', { status: 403 });
    if (url === 'https://api.bgm.tv/v0/subjects/625799') return Response.json(BGM_625799);
    // Homepage does NOT list this show
    if (url === 'https://anime1.in/') return new Response('<table id="tablepress-1"><tbody></tbody></table>');
    if (url.startsWith('https://anime1.in/?s=')) {
      if (decodeURIComponent(url).includes('被流放')) {
        return new Response(`
          <article id="post-2025-wrong-year"><h2 class="entry-title"><a href="/2025-wrong-year-10001000">被流放的開掛魔術師謳歌隨心所欲第二人生 [01]</a></h2><span class="posted-on"><a href="/2025-wrong-year/">2025</a></span></article>
          <article id="post-${SLUG}"><h2 class="entry-title"><a href="${EP9}">被流放的開掛魔術師謳歌隨心所欲第二人生 [09]</a></h2><span class="posted-on"><a href="/${SLUG}/">2026</a></span></article>
        `);
      }
      return new Response('<html><body>No results</body></html>');
    }
    if (url === `https://anime1.in/${SLUG}/`) return new Response(SERIES_HTML);
    if (url === `https://anime1.in${EP9}`) return new Response('<iframe class="vframe" src="/_player_x_/201"></iframe>');
    if (url === 'https://anime1.in/_player_x_/201') return new Response('<source src="https://cdn.example.com/ok/index.m3u8" />');
    if (url === 'https://cdn.example.com/ok/index.m3u8') return new Response('#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n');
    throw new Error('Unexpected fetch URL: ' + url);
  });
  const res = await call('/api/resolve', post({ url: 'https://anime1.me/625799009', refresh: true }));
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.source, 'anime1.in');
  assert.equal(payload.sourceUrl, 'https://anime1.in' + EP9);
});

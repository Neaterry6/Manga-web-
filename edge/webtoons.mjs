/**
 * WEBTOON scraper.
 *
 * webtoons.com renders its home and genre pages server-side, so the series are
 * in the HTML: each one is an anchor carrying data-title-no and data-rank, with
 * a poster image and the title and genre as text. This reads those anchors
 * instead of guessing at the page's overall structure, which changes often.
 *
 * Only public catalogue pages are read. Episodes themselves stay on WEBTOON.
 */

const BASE = 'https://www.webtoons.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** Decode the handful of entities WEBTOON puts in titles. */
function decode(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

/** Strip tags and collapse whitespace. */
const textOf = (html) => decode(String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());

/**
 * Every series on a page.
 *
 * Titles appear more than once on the home page (the same series is in the
 * trending carousel and a genre row), so the result is deduped by title number
 * and the first, most specific entry wins.
 */
export function parseToonCards(html) {
  const source = String(html || '');
  const byNo = new Map();

  // Each anchor, from its opening tag to its closing one.
  // Read the whole opening tag: data-title-no comes AFTER class in WEBTOON's
  // markup, so a regex anchored on class never saw it.
  const anchorRe = /<a\s+([^>]*)>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = anchorRe.exec(source))) {
    const attrs = m[1];
    const noMatch = attrs.match(/data-title-no="(\d+)"/);
    const hrefMatch = attrs.match(/href="([^"]+)"/);
    if (!noMatch || !hrefMatch) continue;

    const inner = m[2];
    const img = inner.match(/<img[^>]+src="([^"]+)"[^>]*>/);
    const title = inner.match(/<strong class="title">([\s\S]*?)<\/strong>/);
    const genre = inner.match(/<div class="genre">([\s\S]*?)<\/div>/);
    if (!img && !title) continue;

    const rankMatch = attrs.match(/data-rank="(\d+)"/);
    const trending = inner.match(/<em class="trending (up|down|new)">([\s\S]*?)<\/em>/);

    const no = noMatch[1];
    const url = hrefMatch[1];
    const entry = {
      titleNo: no,
      title: title ? textOf(title[1]) : decode((img && img[0].match(/alt="([^"]*)"/) || [])[1] || ''),
      genre: genre ? textOf(genre[1]) : '',
      url,
      thumb: img ? img[1].replace(/&amp;/g, '&') : '',
      rank: rankMatch ? Number(rankMatch[1]) : null,
      trend: trending
        ? { direction: trending[1], amount: textOf(trending[2]).replace(/^(up|down|new)/i, '') || null }
        : null,
    };

    const existing = byNo.get(no);
    if (!existing) byNo.set(no, entry);
    else {
      // Keep whichever copy has the most filled in.
      byNo.set(no, {
        ...existing,
        genre: existing.genre || entry.genre,
        rank: existing.rank ?? entry.rank,
        trend: existing.trend || entry.trend,
        thumb: existing.thumb || entry.thumb,
        title: existing.title || entry.title,
      });
    }
  }

  return [...byNo.values()].filter((e) => e.title && e.thumb);
}

/** Fetch and parse one WEBTOON page. */
async function fetchToons(path) {
  const url = path.startsWith('http') ? path : BASE + path;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`WEBTOON answered ${res.status}`);
  return parseToonCards(await res.text());
}

/**
 * The catalogue, optionally filtered by genre.
 *
 * The home page carries every genre at once, so one fetch fills it; a genre
 * filter is just applied afterwards, case-insensitively.
 */
export async function catalogue({ genre = '' } = {}) {
  const all = await fetchToons('/en/');
  const want = String(genre || '').trim().toLowerCase();
  if (!want) return all;
  return all.filter((t) => String(t.genre || '').toLowerCase().includes(want));
}

/** One series page: its details and episode list. */
export async function series(url) {
  const target = String(url || '').startsWith('http') ? String(url) : BASE + String(url);
  const res = await fetch(target, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`WEBTOON answered ${res.status}`);
  const html = await res.text();

  const pick = (re) => {
    const m = html.match(re);
    return m ? textOf(m[1]) : '';
  };

  // Episodes are anchors with class detail_list_link, each wrapping a
  // thumbnail, a subject line and a date (WEBTOON's own markup).
  const episodes = [];
  const epRe = /<a\s+href="([^"]*episode_no=\d+[^"]*)"\s+class="detail_list_link"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = epRe.exec(html))) {
    const inner = m[2];
    const img = inner.match(/<img[^>]+src="([^"]+)"/);
    episodes.push({
      url: m[1].replace(/&amp;/g, '&'),
      title: textOf((inner.match(/<span class="subj">([\s\S]*?)<\/span>\s*(?:<\/span>|<span class="manage)/) || inner.match(/<span class="subj">([\s\S]*?)<\/span>/) || [])[1] || ''),
      date: textOf((inner.match(/<span class="date">([\s\S]*?)<\/span>/) || [])[1] || ''),
      thumb: img ? img[1].replace(/&amp;/g, '&') : '',
    });
  }

  return {
    title: pick(/<h1 class="subj"[^>]*>([\s\S]*?)<\/h1>/) || pick(/<meta property="og:title" content="([^"]+)"/),
    genre: pick(/<h2 class="genre[^"]*"[^>]*>([\s\S]*?)<\/h2>/),
    // The author cell also holds an "author info" link and social buttons, so
    // keep only the names before them.
    author: (pick(/<a[^>]+class="author"[^>]*>([\s\S]*?)<\/a>/) || pick(/class="author[^"]*"[^>]*>([\s\S]*?)<\/a>/))
      .replace(/author info[\s\S]*$/i, '')
      .trim(),
    summary: pick(/<p class="summary"[^>]*>([\\s\\S]*?)<\/p>/),
    cover: (html.match(/<meta property="og:image" content="([^"]+)"/) || [])[1] || '',
    episodes: episodes.slice(0, 200),
    url: target,
  };
}

/**
 * One episode, ready to read in the app.
 *
 * The viewer page carries every panel as an <img> on the WEBTOON CDN, in order:
 *
 *   .../Something_Episode_7__Final__0001.jpg?type=q90
 *
 * The page also has UI chrome and the "next episode" thumbnails, so those are
 * filtered out (they are the `thumb_` files and the static icons). The panels
 * themselves are what a reader wants, plus the neighbouring episode links so
 * the app can page through without going back to the list.
 */
export async function episode(url) {
  const target = String(url || '').startsWith('http') ? String(url) : BASE + String(url);
  const res = await fetch(target, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html',
      Referer: 'https://www.webtoons.com/',
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`WEBTOON answered ${res.status}`);
  const html = await res.text();

  const seen = new Set();
  const panels = [];
  const imgRe = /<img[^>]+src="(https:\/\/webtoon-phinf\.pstatic\.net[^"]+)"/g;
  let m;
  while ((m = imgRe.exec(html))) {
    const src = m[1].replace(/&amp;/g, '&');
    if (/transparency|\/thumb_|_thumb|logo|icon|btn_/i.test(src)) continue;
    // The CDN repeats some panels; the order matters more than the count.
    const key = src.split('?')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    panels.push(src);
  }

  const pick = (re) => {
    const hit = html.match(re);
    return hit ? hit[1].trim() : '';
  };

  return {
    title: pick(/<h1[^>]*class="subj_episode"[^>]*>([\s\S]*?)<\/h1>/) || pick(/<meta property="og:title" content="([^"]+)"/),
    series: pick(/<h1[^>]*class="subj"[^>]*>([\s\S]*?)<\/h1>/),
    panels,
    prev: pick(/<a[^>]+href="([^"]+)"[^>]*class="[^"]*pg_prev[^"]*"/),
    next: pick(/<a[^>]+href="([^"]+)"[^>]*class="[^"]*pg_next[^"]*"/),
    url: target,
  };
}

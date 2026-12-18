#!/usr/bin/env node
/**
 * Builds the /transcripts section from Markdown sources.
 *
 *   node tools/build-transcripts.js
 *
 * Reads every transcripts/src/*.md, writes transcripts/<slug>/index.html for each,
 * the transcripts/index.html listing, and sitemap.xml at the repo root. Commit the
 * generated files along with the source; GitHub Pages serves them as-is.
 *
 * Source format: the Markdown the Machine Gods transcriber exports (bold speaker
 * labels, one paragraph per turn), with a front-matter block on top:
 *
 *   ---
 *   episode: 1
 *   title: The Singularity Will Be Podcasted
 *   date: 2026-10-21
 *   description: One or two sentences for the listing and link previews.
 *   apple: https://podcasts.apple.com/...      (optional, any of these four)
 *   spotify: https://open.spotify.com/episode/...
 *   youtube: https://www.youtube.com/watch?v=...
 *   npr: https://www.npr.org/...
 *   image: /assets/episodes/ep-01.jpg          (optional; square episode art, ~1400px)
 *   slug: 1                                    (optional; defaults to the episode number)
 *   ---
 *
 * The transcriber's "Note" / "flagged for review" blockquotes and the trailing
 * "Review list" section are dropped automatically. The build refuses to publish a
 * transcript that still contains [[uncertain]] markers: resolve them first.
 */
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'transcripts', 'src');
const OUT = path.join(ROOT, 'transcripts');
const SITE = 'https://machinegods.fm';
// The transcriber's scheduled and manual publishers both fetch and run this build
// from the site's current main branch before writing to GitHub. Unknown or changed
// dialogue must fail closed. Entries 1–16 grandfather the already-live text only.
// Anything new or changed needs a matching entry in transcripts/verified.json. Only the
// transcriber's publisher writes it, in the same commit, after checking automatically that
// the text matches the speech recognition of the final cut on the episode's card (nothing
// cut from the show, nothing missing, the right length for NPR's release) and has exactly
// the words of the NPR text made from the same file. No human sign-off. (After Ep. 16,
// Dec 16 2026, went out with lines from the V1 that were cut from the show.)
const PUBLISHED_BASELINE = Object.freeze({
  "1": "83a779ef887bcb55189726011d4dca9a801d8e72cce6dce6a252b78eef79e425",
  "2": "086669f77615536e2490dc6d3d2256c3a2339368b9a6a4ca8cee9443760351a0",
  "3": "26a7d0fa80b17e5af41d82abaaced830233a39ae1edda0e6b5202a05a74e2cda",
  "4": "5772a0d749d96fb0797c61a332ccf5d2e7ad7713b8d1174ded02a4c99e483238",
  "5": "f1ee2c6a5504b299bb46d8dde8b06b4f76a246de5b3b0ef3329f12a4548e0a78",
  "6": "32abca5f7437fae60fff1295e3bf5f31a329afa9cf31416ac18a8d3055410e4c",
  "7": "b8f4951335fee6cc2b55f94740830f354ba6fc2f391a3cb623a7b1b86b64c2c2",
  "8": "53c2e622039c841b7db2b10f0ec56b94b9cffc590cd6ae7704f920275603576f",
  "9": "b59b828e2853a47737ad4ebe84fa7f12572da79608635ac66688a4b75df34af6",
  "10": "c1471ffbe3b91804b9dc31fd6bafb1d597db86d8647c6870050774dc5492c113",
  "11": "b127d6918741d203c25616462de7e3cc4f15c54dd9afa010448d22c570ce7d11",
  "12": "923ad424fe8564d13129d8ea321f272c668dcd4e00c09ec3d0a8158a15052943",
  "13": "8a3015ec2fa1683f140d13d32e95c2333945a0d1da74a98678999615ceaf7888",
  "14": "4361eac9d49b65e50cee92ad773df29941b20212e3473ca05dee6676811d4eb6",
  "15": "eb85bf8788e24a90563d4168aa19b7198e463745e4b025228780a9f768cfc19b",
  "16": "a0b1ead1e96a713062da4a55192b2c5bbae962e26a7ec3a881133ba948af81b4"
});
const VERIFIED = path.join(OUT, 'verified.json');
const verifiedLedger = () => (fs.existsSync(VERIFIED) ? JSON.parse(fs.readFileSync(VERIFIED, 'utf8')) : {});

const hashBody = body => createHash('sha256').update(body.normalize('NFC')).digest('hex');
const hashSource = raw => createHash('sha256').update(raw.replace(/\r\n/g, '\n').trim().normalize('NFC')).digest('hex');
const HEX = /^[0-9a-f]{64}$/;
function requireApprovedTranscript(meta, body, file, rawBody, ledger) {
  const digest = hashBody(body);
  if (Object.hasOwn(PUBLISHED_BASELINE, meta.slug) && meta.episode === meta.slug &&
      PUBLISHED_BASELINE[meta.slug] === digest) return;
  const approval = Object.hasOwn(ledger, meta.slug) && ledger[meta.slug];
  let nprId;
  try {
    const npr = new URL(meta.npr);
    if (npr.protocol === 'https:' && ['www.npr.org', 'npr.org'].includes(npr.hostname)) {
      nprId = npr.pathname.match(/(?:^|\/)(nx-s1-\d+)(?:\/|$)/)?.[1];
    }
  } catch { /* missing or invalid destination is not approval */ }
  if (!approval || meta.episode !== meta.slug || !nprId || approval.nprId !== nprId ||
      !HEX.test(approval.finalSttSha256 || '') || !HEX.test(approval.nprTextSha256 || '') ||
      approval.bodySha256 !== hashSource(rawBody)) {
    throw new Error(`${file}: publication blocked. This text hasn't passed the transcriber's final-cut check. Publish it from the transcriber (Publish button or the scheduled job), which checks it against the final cut and the NPR text.`);
  }
}

const DEFAULT_DISCLAIMER =
  'This transcript was generated by AI and may contain errors. Machine Gods is made ' +
  'to be heard, so please check the audio before quoting.';

const esc = s => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------------------------------------------------------------- parse
function parseFrontMatter(raw, file) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) throw new Error(`${file}: missing front matter (--- block with episode/title/date)`);
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_]+):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  for (const k of ['episode', 'title', 'date']) {
    if (!meta[k]) throw new Error(`${file}: front matter needs "${k}"`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(meta.date)) throw new Error(`${file}: date must be YYYY-MM-DD`);
  meta.slug = meta.slug || String(meta.episode);
  if (meta.image) {
    if (!meta.image.startsWith('/')) throw new Error(`${file}: image must be a site path like /assets/episodes/ep-01.jpg`);
    if (!fs.existsSync(path.join(ROOT, meta.image))) throw new Error(`${file}: image ${meta.image} not found in the repo`);
  }
  return { meta, body: raw.slice(m[0].length) };
}

/** Drops transcriber-only scaffolding and fails on anything still needing review. */
function cleanBody(body, file) {
  let b = body.replace(/\r\n/g, '\n');
  const review = b.search(/^(?:---\s*\n+)?##\s*Review list/m);
  if (review !== -1) b = b.slice(0, review);
  b = b
    .split(/\n{2,}/)
    .filter(block => !/^# /.test(block.trim()))                                    // title comes from front matter
    .filter(block => !/^>\s*\*\*(Note:|\d+ item\(s\) flagged)/.test(block.trim()))  // transcriber notes
    .join('\n\n')
    .trim();
  const unresolved = [...b.matchAll(/\[\[([^\]]+)\]\]/g)].map(m => m[1]);
  if (unresolved.length) {
    throw new Error(`${file}: ${unresolved.length} unresolved [[uncertain]] marker(s), e.g. ` +
      unresolved.slice(0, 5).map(s => `[[${s}]]`).join(', ') + '. Fix them in the source before publishing.');
  }
  return b;
}

function inline(s) {
  return esc(s)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\s][^_]*)_/g, '$1<em>$2</em>');
}

function markdownToHtml(md) {
  return md.split(/\n{2,}/).map(block => {
    const t = block.trim();
    if (!t) return '';
    if (/^-{3,}$/.test(t)) return '<hr>';
    const h = t.match(/^(#{2,6})\s+(.*)$/);
    if (h) return `<h2>${inline(h[2])}</h2>`;
    if (t.startsWith('>')) return `<blockquote><p>${inline(t.replace(/^>\s?/gm, '')).replace(/\n/g, '<br>')}</p></blockquote>`;
    return `<p>${inline(t).replace(/\n/g, '<br>')}</p>`;
  }).filter(Boolean).join('\n');
}

const fmtDate = iso => new Date(iso + 'T12:00:00Z')
  .toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

// ---------------------------------------------------------------- templates
function page({ title, description, canonical, depth, current, body, image }) {
  const up = '../'.repeat(depth);
  const nav = [['/', 'Listen'], ['/transcripts/', 'Transcripts'], ['/ask/', 'Ask a question']]
    .map(([href, label]) => `<a href="${href}"${label === current ? ' aria-current="page"' : ''}>${label}</a>`)
    .concat('<a href="#newsletter" data-newsletter>Newsletter</a>')
    .join('\n      ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${canonical}">
<meta property="og:type" content="article">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${canonical}">
<meta property="og:image" content="${SITE}${image || '/assets/hosts.jpg'}">
<meta name="twitter:card" content="${image ? 'summary' : 'summary_large_image'}">
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="${up}assets/brand/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="${up}assets/brand/apple-touch-icon.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,100..900&family=IBM+Plex+Mono:wght@400;500;600&family=Inter:wght@400;600&display=swap">
<link rel="stylesheet" href="${up}assets/site.css">
</head>
<body data-newsletter-auto>
<div class="mg-backdrop" aria-hidden="true"></div>
<div class="mg-wrap">
  <header class="mg-header">
    <a class="mg-logo" href="/"><img src="${up}assets/brand/wordmark.svg" alt="Machine Gods" width="148" height="60"></a>
    <nav class="mg-nav" aria-label="Site">
      ${nav}
    </nav>
  </header>
  <div class="mg-divider" aria-hidden="true"></div>

  <main>
${body}
  </main>

  <div class="mg-divider is-bottom" aria-hidden="true"></div>
  <footer class="mg-footer"><span>© 2026 Machine Gods</span><a href="#newsletter" data-newsletter>Newsletter</a><a href="mailto:hey@machinegods.fm">hey@machinegods.fm</a></footer>
</div>
<script src="${up}assets/newsletter.js" defer></script>
</body>
</html>
`;
}

const LINK_LABELS = [['apple', 'Apple Podcasts'], ['spotify', 'Spotify'], ['youtube', 'YouTube'], ['npr', 'NPR']];

function episodePage(ep) {
  const { meta } = ep;
  const links = LINK_LABELS.filter(([k]) => meta[k])
    .map(([k, label]) => `<a class="mg-pill" href="${esc(meta[k])}" target="_blank" rel="noopener">${label}</a>`)
    .join('\n      ');
  const heading = `<p class="mg-kicker">Episode ${esc(meta.episode)} · ${fmtDate(meta.date)} · Transcript</p>
      <h1 class="mg-title mg-ep-heading">${esc(meta.title)}</h1>`;
  const body = (meta.image
    ? `    <div class="mg-ep-hero">
      <img class="mg-ep-art" src="${esc(meta.image)}" alt="Episode ${esc(meta.episode)} artwork" width="1400" height="1400">
      <div>
      ${heading}
      </div>
    </div>
`
    : `    ${heading}
`) +
`${meta.description ? `    <p class="mg-lede">${inline(meta.description)}</p>\n` : ''}${links ? `    <nav class="mg-ep-links" aria-label="Listen to this episode">
      ${links}
    </nav>\n` : ''}    <p class="mg-disclaimer">${inline(meta.disclaimer || DEFAULT_DISCLAIMER)}</p>
    <article class="mg-transcript">
${ep.html}
    </article>
    <p class="mg-fine"><a href="/transcripts/">← All transcripts</a> · Questions for the show? <a href="/ask/">Ask Kevin and Casey</a>.</p>`;
  return page({
    title: `Episode ${meta.episode}: ${meta.title} — Machine Gods transcript`,
    description: meta.description || `Full transcript of Machine Gods episode ${meta.episode}, “${meta.title},” with Kevin Roose and Casey Newton.`,
    canonical: `${SITE}/transcripts/${meta.slug}/`,
    depth: 2,
    current: 'Transcripts',
    body,
    image: meta.image,
  });
}

function indexPage(eps) {
  const list = eps.length
    ? `    <ol class="mg-episodes" reversed>
${eps.map(({ meta }) => `      <li><a href="/transcripts/${esc(meta.slug)}/">
        ${meta.image
          ? `<img class="mg-ep-thumb" src="${esc(meta.image)}" alt="" width="72" height="72" loading="lazy">`
          : `<span class="mg-ep-num">${esc(meta.episode)}</span>`}
        <span class="mg-ep-title">${esc(meta.title)}</span>
        <span class="mg-ep-meta">Episode ${esc(meta.episode)} · ${fmtDate(meta.date)}</span>
      </a></li>`).join('\n')}
    </ol>`
    : `    <p class="mg-empty">The first transcript will be posted here the day Episode 1 comes out.</p>`;
  const body = `    <p class="mg-kicker">Read along</p>
    <h1 class="mg-title">Transcripts</h1>
    <p class="mg-lede">Full transcripts of every episode of Machine Gods, posted the same day each episode comes out.</p>
${list}`;
  return page({
    title: 'Transcripts — Machine Gods',
    description: 'Full transcripts of Machine Gods, the podcast with Kevin Roose and Casey Newton.',
    canonical: `${SITE}/transcripts/`,
    depth: 1,
    current: 'Transcripts',
    body,
  });
}

// ---------------------------------------------------------------- build
try {
  build();
} catch (err) {
  console.error('build-transcripts: ' + err.message);
  process.exit(1);
}

function build() {
  fs.mkdirSync(SRC, { recursive: true });
  const ledger = verifiedLedger();
  const eps = fs.readdirSync(SRC).filter(f => f.endsWith('.md')).sort().map(f => {
    const { meta, body } = parseFrontMatter(fs.readFileSync(path.join(SRC, f), 'utf8'), f);
    const cleaned = cleanBody(body, f);
    requireApprovedTranscript(meta, cleaned, f, body, ledger);
    return { file: f, meta, html: markdownToHtml(cleaned) };
  });
  const seen = new Set();
  for (const ep of eps) {
    if (seen.has(ep.meta.slug)) throw new Error(`Two transcripts share the slug "${ep.meta.slug}"`);
    seen.add(ep.meta.slug);
  }
  eps.sort((a, b) => b.meta.date.localeCompare(a.meta.date) || Number(b.meta.episode) - Number(a.meta.episode));

  // Remove pages whose source is gone, so a deleted transcript doesn't linger online.
  for (const d of fs.readdirSync(OUT, { withFileTypes: true })) {
    if (d.isDirectory() && d.name !== 'src' && !seen.has(d.name) && fs.existsSync(path.join(OUT, d.name, 'index.html'))) {
      fs.rmSync(path.join(OUT, d.name), { recursive: true });
      console.log(`removed transcripts/${d.name}/ (no source)`);
    }
  }

  for (const ep of eps) {
    const dir = path.join(OUT, ep.meta.slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), episodePage(ep));
    console.log(`wrote transcripts/${ep.meta.slug}/  (${ep.file})`);
  }
  fs.writeFileSync(path.join(OUT, 'index.html'), indexPage(eps));
  console.log(`wrote transcripts/index.html  (${eps.length} episode${eps.length === 1 ? '' : 's'})`);

  const urls = ['/', '/ask/', '/transcripts/', ...eps.map(e => `/transcripts/${e.meta.slug}/`)];
  fs.writeFileSync(path.join(ROOT, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map(u => `  <url><loc>${SITE}${u}</loc></url>`).join('\n') + `\n</urlset>\n`);
  console.log('wrote sitemap.xml');
}

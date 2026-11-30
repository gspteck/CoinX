const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");
const express = require("express");
const seo = require("./seo-extras");
const notFoundPage = require("./not-found-page");
const adsense = require("./adsense");

admin.initializeApp();
const db = admin.firestore();
const { bumpIndexEpoch, createEpochReader } = require("./index-epoch");

// === Published content configuration (multi-tenant: one Firebase project, N sites) ===
// Each site is a separate brand/domain with its own Firestore collection and media prefix.
// The webhook can disambiguate which site a publish targets via payload.site
// ("coindrop"|"coinx"|"swappr"|"cointrade"), falling back to request-host detection, then to
// DEFAULT_SITE (coindrop) for backward compat.
const SITES = {
  coindrop: {
    key: "coindrop",
    baseUrl: "https://coindrop.website",
    collection: "coindropPages",
    canonicalHosts: ["coindrop.website"],
    mediaPrefix: "coindrop-media",
    name: "CoinDrop",
    // Hand-written /blog copy (title, H1, meta description, intro shown above the list).
    blog: {
      title: "Crypto Airdrop, Faucet and Free Token Guides | CoinDrop",
      h1: "Crypto airdrop, faucet and free token guides",
      description: "CoinDrop guides to crypto airdrops, faucets and free tokens: how claims work, where real opportunities come from, and checklists for spotting drainer sites, fake checkers and impersonation scams.",
      intro: "Guides to earning crypto from airdrops, faucets and free token offers without handing your wallet to a scammer. They explain how an airdrop moves from announcement to snapshot to claim, how faucets work and what they pay out, and where genuine free tokens tend to come from. Many are safety checklists for the claim step: fake eligibility checkers, wallet-draining approvals, address poisoning, impersonation in Discord and Telegram DMs, and blind signing on hardware wallets. CoinDrop is our own app for earning crypto through daily tasks; if you share its invite code, read our referral rewards tactics first, including where a referral link is allowed and how to disclose it.",
      introLinks: [
        { phrase: "earning crypto from airdrops, faucets and free token offers", url: "https://coindrop.website/ways-to-earn-crypto-guide-hub-2026" },
        { phrase: "safety checklists", url: "https://coindrop.website/airdrop-safety-guide-hub-2026" },
        { phrase: "referral rewards tactics", url: "https://coindrop.website/12-crypto-referral-rewards-tactics-that-actually-convert" },
      ],
    },
    // Default Firebase Hosting hosts for this site's target (serve-side mapping only).
    altHosts: ["coindropapp.web.app", "coindropapp.firebaseapp.com"],
  },
  coinx: {
    key: "coinx",
    baseUrl: "https://coinx.gspteck.com",
    collection: "coinxPages",
    canonicalHosts: ["coinx.gspteck.com"],
    mediaPrefix: "coinx-media",
    name: "CoinX",
    // Hand-written /blog copy (title, H1, meta description, intro shown above the list).
    blog: {
      title: "Crypto Exchange and Wallet Safety Guides | CoinX",
      h1: "Crypto exchange, wallet and app safety guides",
      description: "CoinX guides for retail crypto users: exchange account security, deposits and withdrawals, self-custody wallets, verifying official apps, order books and trading basics. Educational, not financial advice.",
      intro: "Educational guides for people who buy, hold and move crypto through exchanges and mobile apps. The newest ones focus on account safety: 2FA and SIM-swap risk, withdrawal allowlists, phishing and fake APKs, data breach notices and checking that an app on Google Play is the official one. Others explain trading basics such as order books, spreads, liquidity and centralized versus decentralized platforms. Some guides mention CoinDrop and Swappr, the apps we build, and say so when they do; nothing here is financial advice.",
      introLinks: [{ phrase: "trading basics", url: "https://coinx.gspteck.com/crypto-market-basics" }],
    },
    altHosts: ["coinx-c08b6.web.app", "coinx-c08b6.firebaseapp.com"],
  },
  swappr: {
    key: "swappr",
    baseUrl: "https://swappr.website",
    collection: "swapprPages",
    canonicalHosts: ["swappr.website"],
    mediaPrefix: "swappr-media",
    name: "Swappr",
    // Hand-written /blog copy (title, H1, meta description, intro shown above the list).
    blog: {
      title: "Crypto Swap Guides: Networks, Addresses, Rates and KYC | Swappr",
      h1: "Crypto swap guides",
      description: "Swappr guides to instant crypto swaps: picking the right network, pasting the right address type, memos and destination tags, fixed vs float rates, tracking a swap and what can pause one for KYC.",
      intro: "Guides to swapping one cryptocurrency for another without losing funds to a wrong network, a wrong address or a missing memo. They compare instant swap apps with exchanges and DEXs, explain fixed versus floating rates, which USDT network to pick, Bitcoin address types, destination tags, refund addresses and how to track a swap by its TXID, and list the situations that can pause a swap for KYC checks. Swappr is our own swap app, powered by FixedFloat.",
    },
    altHosts: ["swapprapp.web.app", "swapprapp.firebaseapp.com"],
  },
  cointrade: {
    key: "cointrade",
    // Landing that answers even when cointrade.website is not connected.
    baseUrl: "https://cointradeapp.web.app",
    collection: "cointradePages",
    canonicalHosts: [
      "cointradeapp.web.app",
      "cointradeapp.firebaseapp.com",
      "cointrade.website",
      "www.cointrade.website",
    ],
    mediaPrefix: "cointrade-media",
    richAdsSiteId: "",
    name: "CoinTrade",
    altHosts: ["cointradeapp.web.app", "cointradeapp.firebaseapp.com"],
  },
};
const DEFAULT_SITE = SITES.coindrop;

// Editorial-team author pages (static Hosting files under public/author/, coindrop-public/author/,
// swappr-public/author/). Post bylines link here; BlogPosting author uses the byline text.
const AUTHOR_PAGES = {
  coinx: "/author/coinx-editorial",
  coindrop: "/author/coindrop-editorial",
  swappr: "/author/swappr-editorial",
};

// The root path for the "landing" of published content on the dedicated site.
const PUBLISHED_LANDING = "/";

function siteForHost(host) {
  if (!host) return null;
  const normalized = String(host).toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const apex = normalized.replace(/^www\./, "");
  for (const key of Object.keys(SITES)) {
    const hosts = []
      .concat(SITES[key].canonicalHosts || [])
      .concat(SITES[key].altHosts || []);
    if (hosts.includes(normalized) || hosts.includes(apex)) return SITES[key];
  }
  return null;
}

function getRequestHost(req) {
  const values = [
    req.get("x-fh-requested-host"),
    req.get("x-forwarded-host"),
    req.get("host"),
  ];
  const hosts = [];
  for (const value of values) {
    for (const part of String(value || "").split(",")) {
      const host = part.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
      if (host && !hosts.includes(host)) hosts.push(host);
    }
  }
  for (const host of hosts) {
    if (siteForHost(host)) return host;
  }
  return hosts[0] || "";
}

function getSiteForRequest(req) {
  return siteForHost(getRequestHost(req)) || DEFAULT_SITE;
}

/** Resolve the site a webhook payload targets (payload.site: "coindrop"|"coinx"|"swappr"|"cointrade"). */
function siteFromPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const key = payload.site;
  return SITES[key] || null;
}

// Lazily obtain the default storage bucket only when needed (media uploads).
// This avoids errors during plain `require()` / syntax checks outside a real Firebase context.
let _bucket = null;
function getBucket() {
  if (!_bucket) {
    _bucket = admin.storage().bucket();
  }
  return _bucket;
}

// === Secret stored via: firebase functions:secrets:set CONTENTENGINE_SECRET ===
const contentengineSecret = defineSecret("CONTENTENGINE_SECRET");

// === Agent analytics (Scope Journeys-style AI-agent visit log; see agent-analytics.js) ===
// Server-side only: counts every hit in a daily doc, keeps capped 30-day journeys for bots/agents.
// Hashed IPs only, Admin SDK writes only (Firestore rules stay deny-all). No translation, no HTML changes.
const { withAgentAnalytics } = require("./agent-analytics");
const AGENT_ANALYTICS = {
  getDb: () => db,
  admin,
  getSecret: () => contentengineSecret.value(),
  timeoutMs: 2500,
  sites: [{"site": "coinx.gspteck.com", "hosts": ["coinx.gspteck.com", "coinx-c08b6.web.app", "coinx-c08b6.firebaseapp.com"]}, {"site": "coindrop.website", "hosts": ["coindrop.website", "www.coindrop.website", "coindropapp.web.app", "coindropapp.firebaseapp.com"]}, {"site": "swappr.website", "hosts": ["swappr.website", "www.swappr.website", "swapprapp.web.app", "swapprapp.firebaseapp.com"]}, {"site": "cointrade.website", "hosts": ["cointrade.website", "www.cointrade.website", "cointradeapp.web.app", "cointradeapp.firebaseapp.com"]}],
};

// === contentengine contract v3 helpers ===

function getContentEngineHeaders(req) {
  // Header names are case-insensitive via req.get()
  return {
    event: (req.get("X-ContentEngine-Event") || "").trim(),
    timestamp: (req.get("X-ContentEngine-Timestamp") || "").trim(),
    signature: (req.get("X-ContentEngine-Signature") || "").trim(),
  };
}

function isTimestampFresh(tsStr) {
  const ts = parseInt(tsStr, 10);
  if (Number.isNaN(ts)) return false;
  const now = Math.floor(Date.now() / 1000);
  return Math.abs(now - ts) <= 300; // 5 minutes
}

function verifyContentEngineSignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader || !rawBody) return false;

  // Accept "sha256=..." (case-insensitive on the prefix)
  const match = signatureHeader.match(/^sha256=([a-f0-9]+)$/i);
  if (!match) return false;

  const providedHex = match[1].toLowerCase();
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(rawBody) // raw bytes exactly as received
    .digest("hex")
    .toLowerCase();

  // Constant-time comparison of the hash bytes (not the strings)
  if (providedHex.length !== expectedHex.length) return false;

  try {
    return crypto.timingSafeEqual(
      Buffer.from(providedHex, "hex"),
      Buffer.from(expectedHex, "hex")
    );
  } catch {
    return false;
  }
}

async function uploadMediaToStorage(filename, base64Data, contentType, postSlug, mediaPrefix) {
  const b = getBucket();
  const buffer = Buffer.from(base64Data, "base64");
  const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const destPath = `${mediaPrefix || "coindrop-media"}/${postSlug}/${Date.now()}-${safeFilename}`;
  const file = b.file(destPath);

  await file.save(buffer, {
    contentType: contentType || "application/octet-stream",
    resumable: false,
  });

  // Make publicly readable (best effort)
  try {
    await file.makePublic();
  } catch (e) {
    // continue; some environments may use signed URLs instead
  }

  return `https://storage.googleapis.com/${b.name}/${destPath}`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Render contentengine related_articles as an internal-link list for crawl discovery.
 * Keep each title/url exactly; never add nofollow.
 */
function buildRelatedArticlesHtml(relatedArticles) {
  if (!Array.isArray(relatedArticles) || relatedArticles.length === 0) {
    return "";
  }

  const items = relatedArticles
    .filter((a) => a && typeof a.title === "string" && typeof a.url === "string" && a.title && a.url)
    .map(
      (a) =>
        `      <li><a href="${escapeHtml(a.url)}">${escapeHtml(a.title)}</a></li>`
    )
    .join("\n");

  if (!items) return "";

  return `
  <aside class="related-articles" aria-labelledby="related-articles-heading">
    <h2 id="related-articles-heading">Related articles</h2>
    <ul>
${items}
    </ul>
  </aside>`;
}

/** Request host without port (prefers X-Forwarded-Host from Firebase Hosting). */
function isCanonicalPublishedHost(host, site) {
  const s = site || DEFAULT_SITE;
  if (s.canonicalHosts.includes(host)) return true;
  if (s.key === "cointrade" && (s.altHosts || []).includes(host)) return true;
  return false;
}

/** Absolute canonical URL for a clean path (e.g. "/" or "/my-slug"). */
function publishedCanonicalUrl(cleanPath, site) {
  const baseUrl = (site || DEFAULT_SITE).baseUrl;
  const path =
    !cleanPath || cleanPath === "/"
      ? "/"
      : `/${String(cleanPath).replace(/^\/+|\/+$/g, "")}`;
  return path === "/" ? `${baseUrl}/` : `${baseUrl}${path}`;
}

function redirectToPublishedCanonical(res, cleanPath, site) {
  const location = publishedCanonicalUrl(cleanPath, site);
  // CoinTrade must not pin a redirect. A cached 301 previously sent this site to CoinDrop.
  if (site && site.key === "cointrade") {
    res.set("Cache-Control", "no-store");
    res.redirect(302, location);
    return;
  }
  res.set("Cache-Control", "public, max-age=3600");
  res.redirect(301, location);
}

/**
 * Ensure a single <link rel="canonical"> pointing at the preferred URL.
 * Replaces any existing canonical so stored HTML and runtime stay consistent.
 */
function ensureCanonicalLink(html, canonicalHref) {
  if (!html || typeof html !== "string") return html;
  const linkTag = `<link rel="canonical" href="${escapeHtml(canonicalHref)}">`;
  if (/rel\s*=\s*["']canonical["']/i.test(html)) {
    return html.replace(
      /<link\b[^>]*\brel\s*=\s*["']canonical["'][^>]*>/i,
      linkTag
    );
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${linkTag}`);
  }
  return `${linkTag}\n${html}`;
}


/**
 * Remove leftover RichAds pop scripts and richinfo.co tags from stored or
 * assembled post HTML. RichAds has been removed from these sites.
 */
function stripRichAdsFromHtml(html) {
  if (!html || typeof html !== "string") return html;
  return html
    .replace(/<script\b[^>]*\bsrc\s*=\s*["'][^"']*richads-pu-ob\.js[^"']*["'][^>]*>\s*<\/script>/gi, "")
    .replace(/<script\b[^>]*\bsrc\s*=\s*["'][^"']*richinfo\.co[^"']*["'][^>]*>\s*<\/script>/gi, "")
    .replace(/<link\b[^>]*\bhref\s*=\s*["'][^"']*richinfo\.co[^"']*["'][^>]*\/?>/gi, "");
}


function buildPublishedHtml(post, relatedArticles, site) {
  const s = site || DEFAULT_SITE;
  const title = post.title || "Published Page";
  // <title> (and og:title) may use the shorter optional seo_title; the H1 stays post.title.
  const seoTitle = (typeof post.seo_title === "string" && post.seo_title.replace(/\s+/g, " ").trim().length && post.seo_title.length <= 120)
    ? post.seo_title.replace(/\s+/g, " ").trim()
    : title;
  const description = post.meta_description || "";
  const bodyHtml = post.body_html || "";
  const jsonLd = post.json_ld ? JSON.stringify(post.json_ld) : null;
  const relatedHtml = buildRelatedArticlesHtml(relatedArticles);
  const slug = sanitizeSlug(post.slug);
  const canonicalHref = slug
    ? publishedCanonicalUrl(`/${slug}`, s)
    : `${s.baseUrl}/`;

  const trimmed = bodyHtml.trim();
  const looksComplete = /^<!doctype|<html/i.test(trimmed);

  if (looksComplete) {
    // Inject ld+json into head if we have it and a head tag exists
    let html = bodyHtml;
    if (seoTitle !== title && /<title[^>]*>[\s\S]*?<\/title>/i.test(html)) {
      html = html.replace(/<title[^>]*>[\s\S]*?<\/title>/i, `<title>${escapeHtml(seoTitle)}</title>`);
    }
    if (jsonLd) {
      const script = `<script type="application/ld+json">${jsonLd}</script>`;
      if (/<head[^>]*>/i.test(html)) {
        html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${script}`);
      } else {
        html = script + "\n" + html;
      }
    }
    // Append Related articles before </body> so internal links are crawlable
    if (relatedHtml) {
      if (/<\/body>/i.test(html)) {
        html = html.replace(/<\/body>/i, `${relatedHtml}\n</body>`);
      } else {
        html = html + relatedHtml;
      }
    }
    return adsense.withAdSenseOnPostForSite(stripRichAdsFromHtml(ensureCanonicalLink(html, canonicalHref)), s, slug || canonicalHref);
  }

  // Build a clean standalone HTML document
  const ldScript = jsonLd
    ? `<script type="application/ld+json">${jsonLd}</script>`
    : "";

  return adsense.withAdSenseOnPostForSite(stripRichAdsFromHtml(`<!DOCTYPE html>
<html lang="${escapeHtml(post.language || "en")}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(seoTitle)}</title>
  <link rel="canonical" href="${escapeHtml(canonicalHref)}">
  ${description ? `<meta name="description" content="${escapeHtml(description)}">` : ""}
  ${ldScript}
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.7; max-width: 780px; margin: 40px auto; padding: 0 16px; }
    img, figure, video { max-width: 100%; height: auto; display: block; }
    pre, code { background: #f6f8fa; padding: 2px 6px; border-radius: 4px; }
    h1, h2, h3 { line-height: 1.25; }
    .related-articles { margin-top: 2.5rem; padding-top: 1.5rem; border-top: 1px solid #e5e7eb; }
    .related-articles h2 { font-size: 1.15rem; margin: 0 0 0.75rem; }
    .related-articles ul { margin: 0; padding-left: 1.25rem; }
    .related-articles li { margin: 0.35rem 0; }
  </style>
</head>
<body>
  <article>
    <h1>${escapeHtml(title)}</h1>
    ${bodyHtml}
  </article>
  ${relatedHtml}
</body>
</html>`), s, slug || canonicalHref);
}

function sanitizeSlug(raw) {
  if (!raw || typeof raw !== "string") return null;
  let s = raw.trim().replace(/^\/+|\/+$/g, "").replace(/\.html$/i, "");
  s = s.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  if (!s || s.length === 0 || s.length > 64) return null;
  // Reserved paths on the dedicated published site (root-level).
  // Keep generic so the same functions can be reused for future projects.
  const reserved = new Set(["api", "assets", "index", "404", "sitemap", "robots"]);
  if (reserved.has(s)) return null;
  return s;
}

function isValidHtml(str) {
  if (!str || typeof str !== "string") return false;
  const t = str.trim();
  if (t.length < 30) return false;
  return /<!doctype|<html|<head|<body/i.test(t);
}

async function savePublishedPage(slug, html, collection, h1Title, opts = {}) {
  const now = admin.firestore.FieldValue.serverTimestamp();
  const ref = db.collection(collection || DEFAULT_SITE.collection).doc(slug);
  const existing = await ref.get();
  // publishedAt is set on first save only; updates refresh updatedAt alone.
  const firstSave = !existing.exists || !existing.get("publishedAt");
  // link_only update (existing page only): updatedAt (dateModified, sitemap lastmod) stays as stored.
  const keepUpdatedAt = Boolean(opts.linkOnly && existing.exists && existing.get("updatedAt"));
  await ref.set({
    slug,
    html,
    ...(typeof h1Title === "string" && h1Title.trim() ? { title: h1Title.trim() } : {}),
    ...(firstSave ? { publishedAt: now } : {}),
    ...(keepUpdatedAt ? {} : { updatedAt: now }),
  }, { merge: true });
}

async function getPublishedPage(slug, collection) {
  const doc = await db.collection(collection || DEFAULT_SITE.collection).doc(slug).get();
  if (!doc.exists) return null;
  return doc.data();
}

async function listPublishedSlugs(collection) {
  const snap = await db.collection(collection || DEFAULT_SITE.collection).select().get();
  return snap.docs.map((d) => d.id);
}

/**
 * Unpublishing (reversible, no delete): set `unpublished: true` and move `html`
 * to `unpublishedHtml`. servePublishedPage 404s and the homepage/blog index skip
 * docs without `html`; the sitemap skips `unpublished: true`.
 * @returns {Promise<Array<{ slug: string, lastmod: string }>>}
 */
async function listPublishedPagesForSitemap(collection) {
  const snap = await db
    .collection(collection || DEFAULT_SITE.collection)
    .select("updatedAt", "publishedAt", "unpublished")
    .get();
  return snap.docs.filter((d) => (d.data() || {}).unpublished !== true).map((d) => {
    const data = d.data() || {};
    const ts = data.updatedAt || data.publishedAt;
    let lastmod = null;
    if (ts && typeof ts.toDate === "function") {
      lastmod = ts.toDate().toISOString().split("T")[0];
    }
    // Publish date drives the homepage/blog "latest" lists (same order as the article index).
    const pts = data.publishedAt || data.updatedAt;
    const published = pts && typeof pts.toDate === "function" ? pts.toDate().toISOString().split("T")[0] : null;
    return { slug: d.id, lastmod, published };
  });
}

// === Shared sitemap helpers (use PUBLISHED_* constants for reuse) ===
// Sitemap is served live by publishedSitemapXml on each request.
// contentengine post.publish | post.update | post.delete write Firestore; the next
// crawl of /sitemap.xml picks up the new set of slugs automatically.
// robots.txt MUST be a static Hosting file per site (public/ + coindrop-public/).
// The Cloud Functions framework returns empty 404 for path /robots.txt before
// user code runs, so a Hosting rewrite to publishedRobotsTxt can never work.
// Do not ignore or omit static robots.txt on deploy. Keep sitemap.xml ignored
// so the dynamic function rewrite wins.

function toIsoDate(value) {
  if (!value) return new Date().toISOString().split("T")[0];
  if (typeof value.toDate === "function") {
    return value.toDate().toISOString().split("T")[0];
  }
  if (value instanceof Date) return value.toISOString().split("T")[0];
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  return new Date().toISOString().split("T")[0];
}

// Real last-content-change dates for the homepage, /blog and static pages.
// functions/static-lastmod.json is written at deploy time by scripts/update-static-lastmod.cjs
// (firebase.json functions predeploy) from the git history of each page's own files.
// Sitemap lastmod never uses build or request time.
const STATIC_LASTMOD = (() => {
  try {
    return require("./static-lastmod.json").pages || {};
  } catch (e) {
    console.error("[sitemap] static-lastmod.json missing", e);
    return {};
  }
})();

/** Newest of the given YYYY-MM-DD dates (ignores empty values); null when none. */
function newestIsoDate(...dates) {
  const valid = dates.filter((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d));
  return valid.length ? valid.sort().pop() : null;
}

async function getPublishedSitemapEntries(site) {
  const s = site || DEFAULT_SITE;
  let pages;
  try {
    pages = await listPublishedPagesForSitemap(s.collection);
  } catch (e) {
    // Fail loudly: publishedSitemapXml answers 503 instead of a sitemap without posts.
    console.error("[sitemap] failed to list published pages", e);
    throw e;
  }
  // Stable order helps diffs / Search Console
  pages.sort((a, b) => a.slug.localeCompare(b.slug));
  // Homepage and /blog list the latest posts: newest of the page's own last edit and the newest post publish date.
  const newestPost = newestIsoDate(...pages.map((p) => p.published));
  const entries = [
    {
      loc: `${s.baseUrl}/`,
      lastmod: newestIsoDate(STATIC_LASTMOD[`${s.key}/home`], newestPost),
      priority: "0.9",
      changefreq: "monthly",
    },
    {
      loc: `${s.baseUrl}${BLOG_PATH}`,
      lastmod: newestIsoDate(STATIC_LASTMOD[`${s.key}/blog`], newestPost),
      priority: "0.7",
      changefreq: "daily",
    },
  ];
  if (AUTHOR_PAGES[s.key]) {
    entries.push({
      loc: `${s.baseUrl}${AUTHOR_PAGES[s.key]}`,
      lastmod: STATIC_LASTMOD[`${s.key}/author`] || null,
      priority: "0.5",
      changefreq: "monthly",
    });
  }
  // Crawlable HTML sitemap (functions/html-sitemap.js); its list changes whenever a post is published.
  entries.push({
    loc: `${s.baseUrl}${htmlSitemap.HTML_SITEMAP_PATH}`,
    lastmod: newestIsoDate(STATIC_LASTMOD[`${s.key}/sitemap`], newestPost),
    priority: "0.3",
    changefreq: "weekly",
  });
  for (const [hubSlug, hub] of Object.entries(HUB_PAGES[s.key] || {})) {
    entries.push({
      loc: `${s.baseUrl}/${hubSlug}`,
      lastmod: STATIC_LASTMOD[`${s.key}/${hub.lastmodKey}`] || null,
      priority: hub.priority || "0.8",
      changefreq: "monthly",
    });
  }
  for (const p of pages) {
    entries.push({
      loc: `${s.baseUrl}/${p.slug}`,
      lastmod: p.lastmod,
      priority: "0.8",
      changefreq: "monthly",
    });
  }
  return entries;
}

function buildSitemapXml(entries) {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ];
  for (const u of entries) {
    xml.push("  <url>");
    xml.push(`    <loc>${seo.xmlEscape(u.loc)}</loc>`);
    if (u.lastmod) xml.push(`    <lastmod>${u.lastmod}</lastmod>`);
    xml.push(`    <changefreq>${u.changefreq}</changefreq>`);
    xml.push(`    <priority>${u.priority}</priority>`);
    xml.push("  </url>");
  }
  xml.push("</urlset>");
  return xml.join("\n");
}


// === Crawlable internal links (server-rendered, no JS) ===
// Homepage "Latest articles", per-article "Related articles", and a plain /blog archive.
// All are rendered at serve time from Firestore so existing posts get them without
// rewriting stored bodies. Landings (homepage, /blog) never get RichAds.

const fs = require("fs");
const path = require("path");

const BLOG_PATH = "/blog";
// Hand-written hub pages served from functions/templates (listed in the sitemap; lastmod key "<site>/<lastmodKey>").
const HUB_PAGES = {
  coinx: {
    "crypto-market-basics": { file: "coinx-market-basics.html", lastmodKey: "market-basics", priority: "0.8" },
  },
};
// === HTML sitemap (/sitemap) per site + footer "Sitemap" link (added at serve time) ===
// Each site lists only its own sitemap.xml entries (never another site's posts).
const htmlSitemap = require("./html-sitemap");
const HTML_SITEMAP_LABELS = {
  "coinx": {
    "/": "CoinX: GSPTeck's crypto projects hub, home of CoinDrop and Swappr (homepage)",
    "/blog": "Crypto exchange, wallet and app safety guides (all CoinX articles)",
    "/author/coinx-editorial": "CoinX Editorial (GSPTeck): who writes the CoinX guides",
    "/crypto-market-basics": "Crypto market basics: how prices, order books and exchanges work",
  },
  "coindrop": {
    "/": "CoinDrop: earn crypto daily with airdrops and simple tasks (homepage)",
    "/blog": "Crypto airdrop, faucet and free token guides (all CoinDrop articles)",
    "/author/coindrop-editorial": "CoinDrop Editorial (GSPTeck): who writes the CoinDrop guides",
  },
  "swappr": {
    "/": "Swappr: swap crypto coins in one place (homepage)",
    "/blog": "Crypto swap guides (all Swappr articles)",
    "/author/swappr-editorial": "Swappr Editorial (GSPTeck): who writes the Swappr guides",
  },
};
// Where the "Sitemap" link goes in each homepage footer (templates are unchanged on disk).
const HOME_SITEMAP_LINK = {
  "coinx": { marker: "<footer>", anchor: '<a href="https://coinx.gspteck.com/blog">All articles</a>', insert: (href) => `\n        &middot; <a href="${href}">Sitemap</a>` },
  "coindrop": { marker: '<h4 id="credits">', anchor: '<a href="https://coindrop.website/blog">All articles</a>', insert: (href) => ` &middot; <a href="${href}">Sitemap</a>` },
  "swappr": { marker: '<footer class="site">', anchor: '<a href="https://swappr.website/blog">Blog</a>', insert: (href) => `\n          <a href="${href}">Sitemap</a>` },
};
function withSitemapFooterLink(html, kind, site) {
  if (kind === "home") {
    const cfg = HOME_SITEMAP_LINK[site.key];
    return cfg ? htmlSitemap.addSitemapFooterLink(html, { baseUrl: site.baseUrl, ...cfg }) : html;
  }
  if (kind === "blog" || kind === "hub") {
    // Footer already links /sitemap.xml as "Sitemap": point it at the HTML sitemap.
    return htmlSitemap.addSitemapFooterLink(html, { baseUrl: site.baseUrl, marker: "<footer" });
  }
  // Posts: extend the serve-time archive nav (home · All articles · Sitemap).
  return htmlSitemap.addSitemapFooterLink(html, {
    baseUrl: site.baseUrl,
    marker: "data-archive-nav",
    anchor: ">All articles</a>",
    insert: (href) => ` &middot; <a href="${href}">Sitemap</a>`,
    fallback: (href) => `  <nav class="archive-nav" aria-label="Site links"><p><a href="${site.baseUrl}/">${escapeHtml(site.name || "Home")} home</a> &middot; <a href="${site.baseUrl}${BLOG_PATH}">All articles</a> &middot; <a href="${href}">Sitemap</a></p></nav>`,
  });
}

// Serve-time callouts from a post to a free tool (no Firestore write, so updatedAt is unchanged).
const FEE_TOOL_PATH = "/tools/network-fee-estimator";
const TOOL_CALLOUTS = {
  coinx: {
    "crypto-network-fees-gas-explained-swappr-coindrop-2026":
      `<p class="tool-callout"><strong>Free tool:</strong> <a href="${FEE_TOOL_PATH}">Network fee estimator</a>. Enter gas and gwei, or size and sat/vB, to see what a transfer will cost.</p>`,
  },
};
function addToolCallout(html, site, slug) {
  const callout = TOOL_CALLOUTS[site.key] && TOOL_CALLOUTS[site.key][slug];
  if (!callout || !html || html.includes(FEE_TOOL_PATH)) return html;
  const by = /<p class="byline">[\s\S]*?<\/p>/i.exec(html);
  if (by) return html.replace(by[0], `${by[0]}\n${callout}`);
  return html.replace(/<\/h1>/i, (m) => `${m}\n${callout}`);
}
const HOME_LATEST_COUNT = 5;
const RELATED_COUNT = 5;
const INDEX_CACHE_TTL_MS = 5 * 60 * 1000;

// Homepage templates per site; each has <!--LATEST_ARTICLES_ITEMS--> and <!--ARTICLE_COUNT-->.
const HOME_TEMPLATE_FILES = {
  coinx: "coinx-home.html",
  coindrop: "coindrop-home.html",
  swappr: "swappr-home.html",
  cointrade: "cointrade-home.html",
};
const _homeTemplates = {};
function getHomeTemplate(site) {
  const file = HOME_TEMPLATE_FILES[site.key];
  if (!file) return null;
  if (!_homeTemplates[site.key]) {
    _homeTemplates[site.key] = fs.readFileSync(path.join(__dirname, "templates", file), "utf8");
  }
  return _homeTemplates[site.key];
}

/** Serve-side site resolution that also maps the default *.web.app hosts to their site. */
function getServeSiteForRequest(req) {
  const host = getRequestHost(req);
  for (const key of Object.keys(SITES)) {
    if ((SITES[key].altHosts || []).includes(host)) return SITES[key];
  }
  return getSiteForRequest(req);
}

function decodeBasicEntities(str) {
  return String(str || "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function extractTitleFromHtml(html, slug) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || "");
  const t = m ? decodeBasicEntities(m[1]).replace(/\s+/g, " ").trim() : "";
  if (t) return t;
  return String(slug || "")
    .split("-")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

function extractDescriptionFromHtml(html) {
  const m = /<meta\b[^>]*\bname\s*=\s*["']description["'][^>]*>/i.exec(html || "");
  if (!m) return "";
  const c = /\bcontent\s*=\s*"([^"]*)"/i.exec(m[0]) || /\bcontent\s*=\s*'([^']*)'/i.exec(m[0]);
  return c ? decodeBasicEntities(c[1]).trim() : "";
}

function tsToMillis(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (typeof ts.toDate === "function") return ts.toDate().getTime();
  if (ts instanceof Date) return ts.getTime();
  return 0;
}

const RELATED_STOPWORDS = new Set([
  "a", "an", "and", "the", "of", "for", "to", "in", "on", "with", "vs", "your",
  "how", "what", "why", "is", "are", "by", "from", "at", "or", "that", "this",
  "it", "be", "you", "do", "explained", "guide", "2024", "2025", "2026", "2027",
]);

function slugTokens(slug) {
  return new Set(
    String(slug || "")
      .split("-")
      .filter((t) => t && t.length > 1 && !RELATED_STOPWORDS.has(t) && !/^\d+$/.test(t))
  );
}

const _articleIndexCache = {};
const _epochReaders = {};

/**
 * Lightweight index of every published page for a site (newest first).
 * Cached per instance for a few minutes; new publishes show up within the TTL.
 * @returns {Promise<Array<{slug:string,title:string,description:string,ms:number,url:string,tokens:Set<string>}>>}
 */
async function getArticleIndex(site) {
  const s = site || DEFAULT_SITE;
  // contentenginePublish bumps meta/articleIndexEpoch (per site key); rebuild as soon as it changes (TTL = fallback).
  if (!_epochReaders[s.key]) _epochReaders[s.key] = createEpochReader(db, s.key);
  const epoch = await _epochReaders[s.key].read();
  const cached = _articleIndexCache[s.key];
  if (cached && Date.now() - cached.at < INDEX_CACHE_TTL_MS && cached.epoch === epoch) return cached.items;
  const builtAtEpoch = await _epochReaders[s.key].read(true); // read before listing: a mid-build publish forces another rebuild
  const snap = await db.collection(s.collection).get();
  const items = [];
  for (const d of snap.docs) {
    const slug = sanitizeSlug(d.id);
    if (!slug || slug !== d.id) continue;
    const data = d.data() || {};
    if (!data.html) continue;
    items.push({
      slug,
      // Listings show the H1 (stored as data.title); <title> may be a shorter seo_title.
      title: (typeof data.title === "string" && data.title.trim()) ? data.title.trim() : extractTitleFromHtml(data.html, slug),
      description: extractDescriptionFromHtml(data.html),
      ms: tsToMillis(data.publishedAt) || tsToMillis(data.updatedAt),
      url: `${s.baseUrl}/${slug}`,
      tokens: slugTokens(slug),
    });
  }
  items.sort((a, b) => b.ms - a.ms || a.slug.localeCompare(b.slug));
  _articleIndexCache[s.key] = { at: Date.now(), items, epoch: builtAtEpoch };
  return items;
}

/** 3-5 related articles: keyword overlap on slug tokens, ties and fill by recency. */
function pickRelatedArticles(index, slug, count) {
  const n = count || RELATED_COUNT;
  const self = index.find((a) => a.slug === slug);
  const selfTokens = self ? self.tokens : slugTokens(slug);
  const scored = index
    .filter((a) => a.slug !== slug)
    .map((a, i) => {
      let score = 0;
      for (const t of a.tokens) if (selfTokens.has(t)) score += 1;
      return { a, score, i };
    });
  scored.sort((x, y) => y.score - x.score || x.i - y.i);
  return scored.slice(0, n).map((x) => x.a);
}

function formatDate(ms) {
  if (!ms) return "";
  return new Date(ms).toISOString().split("T")[0];
}

/** Inject a related-articles block + archive nav into a stored article at serve time. */
function ensureServeTimeInternalLinks(html, index, slug, site) {
  if (!html || typeof html !== "string") return html;
  let block = "";
  // Posts published with contentengine related_articles already carry a block; don't duplicate.
  if (!/class\s*=\s*["']related-articles["']/i.test(html)) {
    const related = pickRelatedArticles(index, slug, RELATED_COUNT);
    if (related.length > 0) {
      block += buildRelatedArticlesHtml(related.map((a) => ({ title: a.title, url: a.url })));
    }
  }
  if (!/data-archive-nav/i.test(html)) {
    block += `
  <nav class="archive-nav" data-archive-nav aria-label="More articles">
    <p><a href="${escapeHtml(site.baseUrl)}/">${escapeHtml(site.name || "Home")} home</a> &middot; <a href="${escapeHtml(site.baseUrl + BLOG_PATH)}">All articles</a></p>
  </nav>`;
  }
  if (!block) return html;
  const idx = html.toLowerCase().lastIndexOf("</body>");
  if (idx === -1) return html + block;
  return `${html.slice(0, idx)}${block}\n${html.slice(idx)}`;
}

function buildLatestArticleItems(index) {
  return index
    .slice(0, HOME_LATEST_COUNT)
    .map((a) => {
      const date = formatDate(a.ms);
      return `        <li><a href="${escapeHtml(a.url)}">${escapeHtml(a.title)}</a>${
        date ? ` <time datetime="${date}">${date}</time>` : ""
      }</li>`;
    })
    .join("\n");
}

/**
 * Time-limited homepage blocks: <!--UNTIL:YYYY-MM-DD--> ... <!--/UNTIL-->
 * are shown up to and excluding that date (Europe/Rome), then dropped automatically.
 */
function stripExpiredBlocks(html, now = new Date()) {
  const today = seo.romeToday(now);
  return String(html).replace(
    /<!--UNTIL:(\d{4}-\d{2}-\d{2})-->([\s\S]*?)<!--\/UNTIL-->\n?/g,
    (_m, until, inner) => (today < until ? inner : "")
  );
}

function buildHomeHtml(index, site) {
  const tpl = getHomeTemplate(site);
  if (!tpl) return null;
  return stripExpiredBlocks(tpl)
    .replace("<!--LATEST_ARTICLES_ITEMS-->", buildLatestArticleItems(index))
    .replace(/<!--ARTICLE_COUNT-->/g, String(index.length));
}

/** Turn the first occurrence of each hand-picked phrase in the (already escaped) /blog intro into a link. */
function linkIntroPhrases(escapedIntro, links) {
  let out = escapedIntro;
  for (const l of links || []) {
    const phrase = escapeHtml(l.phrase || "");
    const i = phrase ? out.indexOf(phrase) : -1;
    if (i === -1) continue;
    out = `${out.slice(0, i)}<a href="${escapeHtml(l.url)}">${phrase}</a>${out.slice(i + phrase.length)}`;
  }
  return out;
}

/** Branded HTML 404 (rule 77): real 404, noindex, post nav, newest posts from the article index. */
function sendSiteNotFound(res, site) {
  return notFoundPage.sendBrandedNotFound(
    res,
    { siteName: site.name, baseUrl: site.baseUrl, blogPath: BLOG_PATH, blogLabel: "All articles" },
    () => getArticleIndex(site)
  );
}

function buildBlogArchiveHtml(index, site) {
  const name = site.name || "Articles";
  const canonical = `${site.baseUrl}${BLOG_PATH}`;
  const blog = site.blog || {};
  const title = blog.title || `All ${name} articles`;
  const h1 = blog.h1 || title;
  const description = blog.description || `Every published ${name} article, newest first.`;
  const items = index
    .map((a) => {
      const date = formatDate(a.ms);
      return `      <li><a href="${escapeHtml(a.url)}">${escapeHtml(a.title)}</a>${
        date ? ` <time datetime="${date}">${date}</time>` : ""
      }${a.description ? `<br><span class="desc">${escapeHtml(a.description)}</span>` : ""}</li>`;
    })
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <link rel="canonical" href="${escapeHtml(canonical)}">
  <meta name="description" content="${escapeHtml(description)}">
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.6; max-width: 780px; margin: 40px auto; padding: 0 16px; }
    ul { padding-left: 1.25rem; }
    li { margin: 0.75rem 0; }
    time { color: #6b7280; font-size: 0.9em; margin-left: 0.25rem; }
    .desc { color: #6b7280; font-size: 0.95em; }
    .intro { font-size: 1.05em; }
    .count { color: #6b7280; }
  </style>
</head>
<body>
  <nav><a href="${escapeHtml(site.baseUrl)}/">${escapeHtml(name)} home</a></nav>
  <main>
    <h1>${escapeHtml(h1)}</h1>
${blog.intro ? `    <p class="intro">${linkIntroPhrases(escapeHtml(blog.intro), blog.introLinks)}</p>\n` : ""}    <p class="count">${index.length} articles, newest first.</p>
    <ul>
${items}
    </ul>
  </main>
  <footer><p><a href="${escapeHtml(site.baseUrl)}/">${escapeHtml(name)} home</a> &middot; <a href="${escapeHtml(site.baseUrl)}/sitemap.xml">Sitemap</a></p></footer>
</body>
</html>`;
}

// === 1. Webhook: POST /coindrop/api/contentengine-publish (contentengine contract v3) ===
//
// Correct implementation per contentengine webhook spec:
// - Verify X-ContentEngine-Signature (sha256=<hex>) against the **raw body bytes** (constant-time HMAC)
// - Check X-ContentEngine-Timestamp (reject if >5 min old)
// - Branch on X-ContentEngine-Event (or payload.event): ping | media.upload | post.publish | post.update | post.delete
// - v3: honour top-level `test` — full-shaped connection check; reply normally but do not save/publish
// - Always answer with the documented JSON shape within ~30s
//
// We use a tiny dedicated Express app + express.raw() as the very first middleware.
// This is the only reliable way in Cloud Functions to obtain the untouched bytes for the signature.

const contentengineApp = express();

// We must obtain the EXACT bytes contentengine signed with HMAC.
// Strategy (in order):
// 1. Attach a raw stream listener FIRST so we can capture bytes before anyone consumes the request.
// 2. Then register express.raw with a verify() callback (the normal body-parser way).
// 3. In the handler, use a defensive getRawBody + pre-parsed fallback.

function captureRawBodyFirst(req, res, next) {
  // Already captured?
  if (req.rawBody && Buffer.isBuffer(req.rawBody)) return next();
  if (Buffer.isBuffer(req.body)) {
    req.rawBody = req.body;
    return next();
  }

  const chunks = [];
  req.on("data", (chunk) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  req.on("end", () => {
    const captured = Buffer.concat(chunks);
    if (!req.rawBody) req.rawBody = captured;
    // Make sure req.body is a Buffer for express.raw if it still runs.
    if (!Buffer.isBuffer(req.body)) req.body = captured;
    next();
  });
  req.on("error", (err) => next(err));
}

// MUST be the absolute first middleware for this app.
contentengineApp.use(captureRawBodyFirst);

// Standard express.raw with verify callback (this is the cleanest path when the stream is still available).
contentengineApp.use(
  express.raw({
    type: "*/*",
    limit: "20mb",
    verify: (req, res, buf) => {
      // This runs with the original bytes if the stream wasn't already drained.
      if (buf && Buffer.isBuffer(buf) && !req.rawBody) {
        req.rawBody = buf;
      }
    },
  })
);

// Use a wildcard so it doesn't matter what path the rewrite delivers to the function
// (some rewrites keep the original path, some mount at root).
contentengineApp.all(/.*/, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const secret = contentengineSecret.value();
  if (!secret) {
    console.error("[contentengine] CONTENTENGINE_SECRET not set");
    res.status(500).json({ error: "Server misconfigured" });
    return;
  }

  // === ROBUST RAW BODY + PAYLOAD ACQUISITION ===
  // Firebase Functions sometimes delivers a pre-parsed object instead of raw bytes.
  // We need:
  //   - raw bytes (or best-effort equivalent) ONLY for HMAC signature verification
  //   - a parsed payload object for the rest of the logic
  //
  // Strategy:
  //   1. Prefer req.rawBody (captured via express.raw verify or early stream listener)
  //   2. Prefer req.body if it is already a Buffer
  //   3. If body is a string, use it
  //   4. If body is already a parsed Object (the case that was 500ing), use it directly
  //      as the payload and stringify it (best effort) for signature verification.
  //   5. Never pass a raw Object to Buffer.from().

  let rawBody = Buffer.alloc(0);
  let payloadFromPreParsed = null;

  const b = req.body;
  if (req.rawBody && Buffer.isBuffer(req.rawBody)) {
    rawBody = req.rawBody;
  } else if (Buffer.isBuffer(b)) {
    rawBody = b;
  } else if (typeof b === "string") {
    rawBody = Buffer.from(b);
  } else if (b && typeof b === "object") {
    // Pre-parsed object case (caused the original Buffer.from(Object) crash)
    console.warn(
      "[contentengine] req.body arrived pre-parsed as Object. Using JSON.stringify for signature bytes " +
        "(may cause signature mismatch if whitespace/key-order differs from what contentengine sent). " +
        "Payload will be taken directly from the parsed object."
    );
    try {
      rawBody = Buffer.from(JSON.stringify(b));
    } catch (e) {
      rawBody = Buffer.alloc(0);
    }
    payloadFromPreParsed = b;
  }

  // If we still have nothing, make sure we have an empty buffer (never undefined)
  if (!Buffer.isBuffer(rawBody)) {
    rawBody = Buffer.alloc(0);
  }

  const headers = getContentEngineHeaders(req);

  // Timestamp freshness check (5 minutes)
  if (!isTimestampFresh(headers.timestamp)) {
    res.status(400).json({ error: "timestamp too old or invalid" });
    return;
  }

  // === SIGNATURE VERIFICATION (must be on raw bytes, constant time) ===
  const sigOk = verifyContentEngineSignature(rawBody, headers.signature, secret);
  if (!sigOk) {
    // Safe diagnostic logging (never log the secret itself)
    console.warn("[contentengine] signature verification FAILED", {
      event: headers.event,
      timestamp: headers.timestamp,
      sigHeader: headers.signature ? headers.signature.substring(0, 20) + "..." : "(missing)",
      rawBodyLength: rawBody.length,
      bodyPrefix: rawBody.length > 0 ? rawBody.toString("utf8").substring(0, 300) : "(empty)",
    });
    res.status(401).json({ error: "bad signature" });
    return;
  }

  console.log("[contentengine] signature OK for event:", headers.event || "(from body)");

  // Signature OK → obtain payload.
  // If we captured a pre-parsed object earlier, use it (avoids double-stringify issues).
  // Otherwise parse from the raw bytes we will have used for the signature.
  let payload;
  if (payloadFromPreParsed && typeof payloadFromPreParsed === "object") {
    payload = payloadFromPreParsed;
  } else {
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch (e) {
      res.status(400).json({ error: "invalid json body" });
      return;
    }
  }

  const event = (headers.event || (payload && payload.event) || "").trim();
  // v3: connection-check payloads carry test:true — verify & shape-check normally, never persist.
  const isTest = payload && payload.test === true;
  // Which site does this publish target? Explicit payload.site wins, else request host, else coindrop.
  const activeSite = siteFromPayload(payload) || getSiteForRequest(req) || DEFAULT_SITE;

  try {
    if (event === "ping") {
      // Contract v3 (test flag + post.delete)
      res.json({ ok: true, version: 3 });
      return;
    }

    if (event === "media.upload") {
      const postSlugRaw = payload.post_slug || "unknown";
      const postSlug = sanitizeSlug(postSlugRaw) || "unknown";
      const out = [];

      const items = Array.isArray(payload.media) ? payload.media : [];
      for (const m of items) {
        if (!m || !m.filename || !m.data_base64) continue;
        try {
          // test media: still return a real public URL so the follow-up test
          // post.publish can rewrite body_html; the post itself is discarded.
          const url = await uploadMediaToStorage(
            m.filename,
            m.data_base64,
            m.content_type,
            isTest ? `_test/${postSlug}` : postSlug,
            activeSite.mediaPrefix
          );
          out.push({ filename: m.filename, url });
        } catch (uploadErr) {
          console.error("[contentengine] media upload failed for", m.filename, uploadErr);
          // Omit entry → contentengine drops the file (per spec)
        }
      }

      if (isTest) {
        console.log("[contentengine] media.upload test: returned", out.length, "url(s); not linked to a live post");
      }

      res.json({ media: out });
      return;
    }

    if (event === "post.publish" || event === "post.update") {
      const post = payload.post || {};
      const slug = sanitizeSlug(post.slug);

      if (!slug) {
        res.status(400).json({ error: "invalid or missing post.slug" });
        return;
      }

      // Use the resolved site's generic published base URL (root-level slug on the dedicated hosting target)
      const publishedUrl = `${activeSite.baseUrl}/${slug}`;

      // v3 test flag: answer with the published_url we would have used, but do not
      // save, publish, or expose the page (sitemap/robots stay untouched).
      if (isTest) {
        console.log(
          `[contentengine] ${event} test[${activeSite.key}]: acknowledging ${slug} -> ${publishedUrl} (not saved)`
        );
        res.json({ published_url: publishedUrl });
        return;
      }

      // related_articles: internal links contentengine expects on the live page for crawl paths
      const fullHtml = buildPublishedHtml(post, payload.related_articles, activeSite);
      // Optional link_only (post.update only): update the body/links without touching updatedAt.
      const linkOnly = event === "post.update" && (payload.link_only === true || post.link_only === true);
      await savePublishedPage(slug, fullHtml, activeSite.collection, post.title, { linkOnly });
      await bumpIndexEpoch(db, admin, activeSite.key);

      // Sitemap is generated on the fly from Firestore by publishedSitemapXml.
      // robots.txt is static per Hosting target (Allow:/ + host Sitemap).
      console.log(
        `[contentengine] ${event}[${activeSite.key}]: ${slug} -> ${publishedUrl} (sitemap will include via Firestore)`
      );

      res.json({
        published_url: publishedUrl,
        sitemap_url: `${activeSite.baseUrl}/sitemap.xml`,
        robots_url: `${activeSite.baseUrl}/robots.txt`,
      });
      return;
    }

    if (event === "post.delete") {
      // test deletes: acknowledge without touching storage
      if (isTest) {
        console.log("[contentengine] post.delete test: acknowledging without delete");
        res.json({ ok: true });
        return;
      }

      const slug = sanitizeSlug(payload.post && payload.post.slug);
      if (slug) {
        try {
          await db.collection(activeSite.collection).doc(slug).delete();
          await bumpIndexEpoch(db, admin, activeSite.key);
          console.log(
            `[contentengine] post.delete[${activeSite.key}]: removed ${slug} (dropped from sitemap on next request)`
          );
        } catch (delErr) {
          // Idempotent: still return 200
        }
      }
      res.json({
        ok: true,
        sitemap_url: `${activeSite.baseUrl}/sitemap.xml`,
        robots_url: `${activeSite.baseUrl}/robots.txt`,
      });
      return;
    }

    // Forward compatibility: acknowledge unknown events
    res.json({ ok: true });
  } catch (err) {
    console.error("[contentengine] handler error for event", event, err);
    res.status(500).json({ error: "internal error" });
  }
});

// The Cloud Function is the Express app (Firebase will route POSTs here).
exports.contentenginePublish = onRequest(
  {
    region: "us-central1",
    secrets: [contentengineSecret],
    cors: false,
    maxInstances: 10,
  },
  contentengineApp
);

// === 2. Serve published pages dynamically (root-level on dedicated site) ===
// This function is mounted at the coindrop hosting target root.
// Matches: /slug   or   /slug.html   (root-level published content)
// Designed to be reusable for future projects by changing PUBLISHED_* constants.
//
// SEO normalizations (Search Console "doubled" URLs):
//  1. Non-canonical hosts (*.web.app / *.firebaseapp.com) → 301 to PUBLISHED_BASE_URL
//  2. /slug.html → 301 to /slug
//  3. Inject/replace <link rel="canonical"> on every response

exports.servePublishedPage = onRequest(
  {
    region: "us-central1",
    maxInstances: 30,
    secrets: [contentengineSecret],
  },
  seo.withProbeGuard(withAgentAnalytics(async (req, res) => {
    let slug = null;
    let requestedHtmlExt = false;

    const p = req.path || "";
    const host = getRequestHost(req);
    const site = getServeSiteForRequest(req);

    // Landings rendered here (no RichAds): site homepages and the /blog archive.
    const isHome = p === "" || p === "/";
    const isIndexHtml = /^\/index(\.html)?$/i.test(p);
    const isBlog = /^\/blog\/?$/i.test(p) || /^\/blog\.html$/i.test(p);
    if (isIndexHtml) {
      redirectToPublishedCanonical(res, "/", site);
      return;
    }
    // Hand-written topic hubs (static template, no RichAds). Only on the sites listed in HUB_PAGES.
    const hubMatch = /^\/([a-z0-9-]+?)(\.html|\/)?$/i.exec(p);
    const hub = hubMatch && HUB_PAGES[site.key] && HUB_PAGES[site.key][hubMatch[1].toLowerCase()];
    if (hub) {
      const hubPath = `/${hubMatch[1].toLowerCase()}`;
      if ((host && !isCanonicalPublishedHost(host, site)) || p !== hubPath) {
        redirectToPublishedCanonical(res, hubPath, site);
        return;
      }
      let hubHtml;
      try {
        hubHtml = fs.readFileSync(path.join(__dirname, "templates", hub.file), "utf8");
      } catch (err) {
        console.error("[servePublishedPage] hub template missing", hub.file, err);
        seo.sendCachedNotFound(res, "Not found");
        return;
      }
      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "public, max-age=300");
      res.set("Link", `<${publishedCanonicalUrl(hubPath, site)}>; rel="canonical"`);
      res.status(200).send(adsense.ensureAdSenseAccountMetaForSite(withSitemapFooterLink(hubHtml, "hub", site), site));
      return;
    }
    // Crawlable HTML sitemap: /sitemap (/sitemap/ and /sitemap.html 301 to it). Lists this site only.
    if (htmlSitemap.isHtmlSitemapPath(p)) {
      if ((host && !isCanonicalPublishedHost(host, site)) || p !== htmlSitemap.HTML_SITEMAP_PATH) {
        redirectToPublishedCanonical(res, htmlSitemap.HTML_SITEMAP_PATH, site);
        return;
      }
      let index = [];
      let entries = [];
      try {
        [index, entries] = await Promise.all([getArticleIndex(site), getPublishedSitemapEntries(site)]);
      } catch (err) {
        console.error("[servePublishedPage] html sitemap failed", err);
        res.set("Cache-Control", "no-store");
        res.status(503).type("text/plain").send("Sitemap temporarily unavailable");
        return;
      }
      const out = htmlSitemap.renderHtmlSitemap({
        siteName: site.name, baseUrl: site.baseUrl, blogPath: BLOG_PATH, entries, index, labels: HTML_SITEMAP_LABELS[site.key] || {},
      });
      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "public, max-age=300");
      res.set("Link", `<${out.canonical}>; rel="canonical"`);
      res.status(200).send(adsense.ensureAdSenseAccountMetaForSite(out.html, site));
      return;
    }
    // Free client-side network fee estimator (CoinX only; noindex, not in the sitemap).
    if (site.key === "coinx" && /^\/tools\/network-fee-estimator\/?$/i.test(p)) {
      if ((host && !isCanonicalPublishedHost(host, site)) || p !== FEE_TOOL_PATH) {
        redirectToPublishedCanonical(res, FEE_TOOL_PATH, site);
        return;
      }
      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "public, max-age=300");
      res.set("X-Robots-Tag", "noindex, follow");
      res.status(200).send(adsense.ensureAdSenseAccountMetaForSite(fs.readFileSync(path.join(__dirname, "templates", "coinx-network-fee-estimator.html"), "utf8"), site));
      return;
    }
    if (isHome || isBlog) {
      const targetPath = isHome ? "/" : BLOG_PATH;
      if (host && !isCanonicalPublishedHost(host, site)) {
        redirectToPublishedCanonical(res, targetPath, site);
        return;
      }
      if (isBlog && p !== BLOG_PATH) {
        redirectToPublishedCanonical(res, BLOG_PATH, site);
        return;
      }
      let index = [];
      try {
        index = await getArticleIndex(site);
      } catch (err) {
        console.error("[servePublishedPage] article index failed", err);
      }
      const built = isHome ? buildHomeHtml(index, site) : buildBlogArchiveHtml(index, site);
      const html = built ? withSitemapFooterLink(built, isHome ? "home" : "blog", site) : built;
      if (!html) {
        seo.sendCachedNotFound(res, "Not found");
        return;
      }
      const canonicalHref = publishedCanonicalUrl(targetPath, site);
      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "public, max-age=60");
      res.set("Link", `<${canonicalHref}>; rel="canonical"`);
      res.status(200).send(adsense.ensureAdSenseAccountMetaForSite(html, site));
      return;
    }

    // Match root-level slug or slug.html  (e.g. /my-post or /my-post.html)
    // IMPORTANT: skip the root "/" itself — hosting will serve index.html for that.
    let m = p.match(/^\/([a-z0-9-]+)(\.html)?$/i);
    if (m && m[1]) {
      slug = sanitizeSlug(m[1]);
      requestedHtmlExt = Boolean(m[2]);
    } else if (req.query && req.query.slug) {
      slug = sanitizeSlug(req.query.slug);
    }

    if (!slug) {
      // Still collapse alternate hosts hitting unknown paths toward the canonical site.
      if (host && !isCanonicalPublishedHost(host, site)) {
        redirectToPublishedCanonical(res, "/", site);
        return;
      }
      await sendSiteNotFound(res, site);
      return;
    }

    const cleanPath = `/${slug}`;

    // Prefer a single host in the index (coindrop.website over coindropapp.web.app).
    if (host && !isCanonicalPublishedHost(host, site)) {
      redirectToPublishedCanonical(res, cleanPath, site);
      return;
    }

    // Prefer clean URLs over .html twins (both used to 200 with identical bodies).
    if (requestedHtmlExt) {
      redirectToPublishedCanonical(res, cleanPath, site);
      return;
    }

    try {
      const page = await getPublishedPage(slug, site.collection);
      if (!page || !page.html) {
        await sendSiteNotFound(res, site);
        return;
      }

      const canonicalHref = publishedCanonicalUrl(cleanPath, site);
      let pageHtml = addToolCallout(page.html, site, slug);
      try {
        const index = await getArticleIndex(site);
        pageHtml = ensureServeTimeInternalLinks(pageHtml, index, slug, site);
      } catch (linkErr) {
        console.error("[servePublishedPage] related links failed", linkErr);
      }
      pageHtml = withSitemapFooterLink(pageHtml, "post", site);
      const enhanced = seo.enhancePostHtml(ensureCanonicalLink(pageHtml, canonicalHref), {
        canonical: canonicalHref,
        publishedAt: page.publishedAt,
        updatedAt: page.updatedAt,
        // Sites without an editorial author page (CoinTrade) get no author url, never ".../undefined".
        author: AUTHOR_PAGES[site.key]
          ? { type: "Organization", url: `${site.baseUrl}${AUTHOR_PAGES[site.key]}` }
          : { type: "Organization" },
        publisher: seo.GSPTECK_PUBLISHER,
      });
      const html = adsense.withAdSenseOnPostForSite(stripRichAdsFromHtml(enhanced), site, slug || p);

      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "public, max-age=300");
      res.set("Link", `<${canonicalHref}>; rel="canonical"`);
      adsense.setAdSenseCspForSite(res, site, slug || p);
      res.status(200).send(html);
    } catch (err) {
      console.error("[servePublishedPage] error", err);
      res.status(500).send("Error loading page");
    }
  }, AGENT_ANALYTICS))
);

// === 3. Published site robots.txt (kept for direct/debug calls only) ===
// GCF/Cloud Run framework short-circuits HTTP path /robots.txt with an empty
// 404 before this handler runs. Live sites serve static robots.txt from
// Hosting (public/robots.txt and coindrop-public/robots.txt). Do not add a
// Hosting rewrite to this function for /robots.txt — it will always 404.
// Allow: / covers every slug; Sitemap points at the resolved site's sitemap.

exports.publishedRobotsTxt = onRequest(
  {
    region: "us-central1",
    maxInstances: 10,
  },
  async (req, res) => {
    const host = getRequestHost(req);
    const site = getSiteForRequest(req);
    if (host && !isCanonicalPublishedHost(host, site)) {
      redirectToPublishedCanonical(res, "/robots.txt", site);
      return;
    }

    res.set("Content-Type", "text/plain; charset=utf-8");
    // Avoid sticky CDN/browser cache of stale Sitemap lines
    res.set("Cache-Control", "public, max-age=0, must-revalidate");

    const body = [
      "User-agent: *",
      "Allow: /",
      "",
      `Sitemap: ${site.baseUrl}/sitemap.xml`,
      "",
    ].join("\n");

    res.status(200).send(body);
  }
);

// === 4. Published site sitemap.xml (landing + all published slugs) ===

exports.publishedSitemapXml = onRequest(
  {
    region: "us-central1",
    maxInstances: 10,
  },
  withAgentAnalytics(async (req, res) => {
    const host = getRequestHost(req);
    // Serve-side resolution so *.web.app / *.firebaseapp.com alt hosts map to their own site.
    const site = getServeSiteForRequest(req);
    if (host && !isCanonicalPublishedHost(host, site)) {
      redirectToPublishedCanonical(res, "/sitemap.xml", site);
      return;
    }

    let entries;
    try {
      entries = await getPublishedSitemapEntries(site);
    } catch (err) {
      // Firestore read failed: never serve a sitemap that silently drops every post.
      res.set("Cache-Control", "no-store");
      res.set("Retry-After", "300");
      res.status(503).type("text/plain").send("Sitemap temporarily unavailable");
      return;
    }

    res.set("Content-Type", "application/xml; charset=utf-8");
    // Avoid sticky CDN/browser cache of old <loc> hosts after domain changes
    res.set("Cache-Control", "public, max-age=0, must-revalidate");
    res.status(200).send(buildSitemapXml(entries));
  }, AGENT_ANALYTICS)
);


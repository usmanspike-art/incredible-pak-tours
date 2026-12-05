#!/usr/bin/env node
/**
 * Incredible Pak Travel & Tours — static build (no dependencies).
 *
 *   npm run build            # uses the default placeholder URL
 *   SITE_URL=https://yourdomain.com npm run build
 *
 * Reads:  index.template.html, data/packages.json, data/reviews.json, data/faq.json
 * Writes: dist/index.html, dist/404.html, dist/sitemap.xml, dist/robots.txt,
 *         dist/site.webmanifest (+ copies css/, js/, images/ when present)
 *         and a convenience copy at ./index.html so the page works without a server.
 *
 * Env:
 *   SITE_URL  Every absolute URL (canonical, og:url, og:image, schema, sitemap).
 *             If it is missing the placeholder https://example.vercel.app is used,
 *             the page gets <meta name="robots" content="noindex"> and
 *             robots.txt gets "Disallow: /".
 */

import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const DIST = join(ROOT, "dist");
const TEMPLATE = join(ROOT, "index.template.html");
const PLACEHOLDER = "https://example.vercel.app";

const rawSiteUrl = (process.env.SITE_URL || "").trim();
const SITE_URL = rawSiteUrl.replace(/\/+$/, "");
const HAS_SITE_URL = SITE_URL.length > 0;
const BASE = HAS_SITE_URL ? SITE_URL : PLACEHOLDER;
const TODAY = new Date().toISOString().slice(0, 10);

/* Site-wide values for the JSON-LD. Keep in sync with the CONFIG block in index.template.html. */
const SITE = {
  name: "Incredible Pak Travel & Tours Pvt Ltd",
  shortName: "Incredible Pak Tours",
  phone: "+923026675264",
  email: "incrediblepaktours@gmail.com",
  licence: "0260199",
  priceRange: "Rs 12,000 - Rs 73,000",
  areaServed: "Pakistan",
  languages: ["en", "ur"],
  social: [
    "https://www.facebook.com/incrediblepak",
    "https://www.instagram.com/incrediblepak",
    "https://whatsapp.com/channel/0029VaEVz2U3Fg1ZbMC0vZ1U"
  ].filter(Boolean)
};

const warnings = [];
const esc = (v) =>
  String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => "Rs " + Math.round(Number(n) || 0).toLocaleString("en-US");

function readJson(rel) {
  const file = join(ROOT, rel);
  if (!existsSync(file)) throw new Error(`Missing data file: ${rel}`);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`Invalid JSON in ${rel}: ${err.message}`);
  }
}

/* --------------------------------------------------------------------------
   Load and validate the data
   -------------------------------------------------------------------------- */
const packages = readJson("data/packages.json");
const reviews = readJson("data/reviews.json");
const faqs = readJson("data/faq.json");

if (!Array.isArray(packages) || !packages.length) throw new Error("data/packages.json must be a non-empty array");
if (!Array.isArray(reviews)) throw new Error("data/reviews.json must be an array");
if (!Array.isArray(faqs) || !faqs.length) throw new Error("data/faq.json must be a non-empty array");

const seen = new Set();
for (const p of packages) {
  const required = ["slug", "title", "days", "nights", "solo", "couple", "departures", "image", "short", "highlights"];
  for (const key of required) {
    if (p[key] === undefined || p[key] === null || p[key] === "") throw new Error(`Package "${p.slug || p.id || "?"}" is missing "${key}"`);
  }
  if (seen.has(p.slug)) throw new Error(`Duplicate package slug: ${p.slug}`);
  seen.add(p.slug);
  if (!Array.isArray(p.highlights) || !p.highlights.length) throw new Error(`Package "${p.slug}" needs at least one highlight`);
  if (!Array.isArray(p.category) || !p.category.length) throw new Error(`Package "${p.slug}" needs a category`);
  if (!Array.isArray(p.itinerary)) throw new Error(`Package "${p.slug}" needs an itinerary array (use [] if not ready)`);
  if (typeof p.solo !== "number" || typeof p.couple !== "number") throw new Error(`Package "${p.slug}" prices must be numbers`);
}

reviews.forEach((r, i) => {
  if (!r || !String(r.text || "").trim()) throw new Error(`Review ${i + 1} needs text`);
});

/* --------------------------------------------------------------------------
   Markup renderers
   -------------------------------------------------------------------------- */
function renderCard(p) {
  const highlights = p.highlights.slice(0, 4).map((h) => `              <li>${esc(h)}</li>`).join("\n");
  return `        <article class="pkg-card reveal" data-slug="${esc(p.slug)}" data-cats="${esc(p.category.join(" "))}" data-days="${p.days}" data-solo="${p.solo}" data-couple="${p.couple}" data-advance="${p.advance || 0}" data-regions="${esc((p.regions || []).join(" ").toLowerCase())}">
          <span class="ribbon" aria-hidden="true">4 + 1 Free</span>
          <div class="pkg-media">
            <img data-src="${esc(p.image)}" alt="${esc(p.imageAlt || p.title)}" width="900" height="563" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.closest('.pkg-media').classList.add('img-missing')">
            <span class="pkg-shade" aria-hidden="true"></span>
            <span class="pkg-days"><svg class="ic" aria-hidden="true"><use href="#i-clock"></use></svg> ${p.days} Days / ${p.nights} Nights</span>
          </div>
          <div class="pkg-body">
            <h3><a href="#package=${esc(p.slug)}" data-info="${esc(p.slug)}">${esc(p.title)}</a></h3>
            <ul class="pkg-highlights">
${highlights}
            </ul>
            <div class="pkg-prices">
              <div><span>Per person</span><strong>${money(p.solo)}</strong></div>
              <div><span>Per couple</span><strong>${money(p.couple)}</strong></div>
            </div>
            <p class="pkg-depart"><b>Departures:</b> ${esc(p.departures)}</p>
            <div class="pkg-actions">
              <button class="btn btn-ghost btn-sm" type="button" data-info="${esc(p.slug)}">More Info</button>
              <button class="btn btn-primary btn-sm btn-shine" type="button" data-book="${esc(p.slug)}">Book Now</button>
            </div>
          </div>
        </article>`;
}

function renderOptions() {
  return packages
    .map((p) => `              <option value="${esc(p.slug)}">${esc(p.title)}</option>`)
    .join("\n");
}

/* Fill name, city and tour from the real Facebook review. Only keep source Facebook for real reviews. */
function renderReviews() {
  const star = '<svg class="ic" aria-hidden="true"><use href="#i-star"></use></svg>';
  return reviews
    .map((r) => {
      const rating = Math.max(1, Math.min(5, Math.round(Number(r.rating)) || 5));
      const stars = star.repeat(rating);
      const name = String(r.name || "").trim() || "Traveler";
      const place = [String(r.city || "").trim(), String(r.tour || "").trim()].filter(Boolean).join(" \u00b7 ");
      const posted = String(r.source || "").trim() === "Facebook"
        ? `\n                <span class="rev-src">Posted on Facebook</span>`
        : "";
      return `            <div class="rev-slide">
              <article class="rev-card">
                <div class="rev-stars" aria-label="Rated ${rating} out of 5">
                  ${stars}
                </div>
                <p class="rev-text">${esc(r.text)}</p>
                <div class="rev-meta">
                  <span class="rev-av" aria-hidden="true">${esc(name.charAt(0).toUpperCase())}</span>
                  <div><b>${esc(name)}</b>${place ? `<span>${esc(place)}</span>` : ""}</div>
                </div>${posted}
              </article>
            </div>`;
    })
    .join("\n");
}

function renderFaq() {
  return faqs
    .map((item, i) => {
      const id = `faq-a${i + 1}`;
      return `        <div class="faq-item">
          <button class="faq-q" type="button" aria-expanded="false" aria-controls="${id}">${esc(item.q)}<svg class="ic" aria-hidden="true"><use href="#i-chevron"></use></svg></button>
          <div class="faq-a" id="${id}" hidden>${esc(item.a)}</div>
        </div>`;
    })
    .join("\n");
}

function buildSchema() {
  const graph = [
    {
      "@type": "TravelAgency",
      "@id": `${BASE}/#org`,
      name: SITE.name,
      alternateName: SITE.shortName,
      url: `${BASE}/`,
      logo: `${BASE}/images/logo.png`,
      image: `${BASE}/images/og/og-image.jpg`,
      description:
        "SECP registered Pakistani tour operator running public group tours to Skardu, Hunza, Swat, Kashmir and Neelum Valley from Lahore, Gujranwala, Wazirabad, Gujrat and Islamabad.",
      telephone: SITE.phone,
      email: SITE.email,
      priceRange: SITE.priceRange,
      currenciesAccepted: "PKR",
      paymentAccepted: "Cash, Bank transfer",
      identifier: { "@type": "PropertyValue", name: "Licence No.", value: SITE.licence },
      areaServed: { "@type": "Country", name: SITE.areaServed },
      address: { "@type": "PostalAddress", addressLocality: "Lahore", addressRegion: "Punjab", addressCountry: "PK" },
      knowsLanguage: SITE.languages,
      sameAs: SITE.social
    },
    {
      "@type": "WebSite",
      "@id": `${BASE}/#website`,
      url: `${BASE}/`,
      name: "Incredible Pak Travel & Tours",
      inLanguage: "en-PK",
      publisher: { "@id": `${BASE}/#org` }
    },
    {
      "@type": "FAQPage",
      "@id": `${BASE}/#faq`,
      mainEntity: faqs.map((f) => ({
        "@type": "Question",
        name: f.q,
        acceptedAnswer: { "@type": "Answer", text: f.a }
      }))
    },
    ...packages.map((p) => ({
      "@type": "TouristTrip",
      name: p.title,
      description: p.short,
      url: `${BASE}/#package=${p.slug}`,
      image: `${BASE}/${p.image}`,
      touristType: "Family and group tours",
      provider: { "@id": `${BASE}/#org` },
      offers: {
        "@type": "Offer",
        price: String(p.solo),
        priceCurrency: "PKR",
        availability: "https://schema.org/InStock",
        url: `${BASE}/#package=${p.slug}`
      }
    }))
  ];

  const json = JSON.stringify({ "@context": "https://schema.org", "@graph": graph }, null, 2).replace(/</g, "\\u003c");
  return `<script type="application/ld+json">\n${json}\n</script>`;
}

function buildSitemap() {
  const images = [
    { loc: `${BASE}/images/hero.webp`, title: "Skardu, Hunza, Swat and Kashmir tour packages with Incredible Pak Tours" },
    ...packages.map((p) => ({ loc: `${BASE}/${p.image}`, title: p.imageAlt || p.title }))
  ];
  const entries = images
    .map((img) => `    <image:image>\n      <image:loc>${esc(img.loc)}</image:loc>\n      <image:title>${esc(img.title)}</image:title>\n    </image:image>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>${esc(BASE)}/</loc>
    <lastmod>${TODAY}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
${entries}
  </url>
</urlset>
`;
}

function buildRobots() {
  if (!HAS_SITE_URL) {
    return `# SITE_URL is not set yet, so search engines are asked to stay away from this temporary URL.
# The build removes this automatically as soon as SITE_URL is set.
User-agent: *
Disallow: /
`;
  }
  return `User-agent: *
Allow: /

Sitemap: ${BASE}/sitemap.xml
`;
}

/* --------------------------------------------------------------------------
   Image check (warns, never fails the build)
   -------------------------------------------------------------------------- */
const galleryNames = ["skardu", "hunza", "swat", "kashmir", "group"].flatMap((cat) =>
  [1, 2, 3].map((n) => `images/gallery/${cat}-${n}.webp`)
);
const imageList = [
  "images/logo.png",
  "images/hero.webp",
  "images/about.webp",
  "images/og/og-image.jpg",
  "images/favicon.ico",
  "images/favicon-32.png",
  "images/favicon-192.png",
  "images/apple-touch-icon.png",
  ...packages.map((p) => p.image),
  ...galleryNames
];
const missingImages = [...new Set(imageList)].filter((rel) => !existsSync(join(ROOT, rel)));
if (missingImages.length) {
  warnings.push(
    `${missingImages.length} image file(s) are missing. The page falls back to gradients until you add them:\n` +
      missingImages.map((f) => `    - ${f}`).join("\n")
  );
}

/* --------------------------------------------------------------------------
   Assemble the page
   -------------------------------------------------------------------------- */
if (!existsSync(TEMPLATE)) throw new Error("index.template.html is missing");

let html = readFileSync(TEMPLATE, "utf8");

const bySlug = Object.fromEntries(packages.map((p) => [p.slug, p]));
const packagesJson = JSON.stringify(bySlug).replace(/</g, "\\u003c");
const robotsMeta = HAS_SITE_URL
  ? '<meta name="robots" content="index, follow, max-image-preview:large">'
  : '<meta name="robots" content="noindex, nofollow">';

const replacements = [
  ["<!-- packages:json -->", packagesJson],
  ["<!-- packages:cards -->", packages.filter((p) => p).map(renderCard).join("\n\n")],
  ["<!-- packages:options -->", renderOptions()],
  ["<!-- reviews:slides -->", renderReviews()],
  ["<!-- faq:items -->", renderFaq()],
  ["<!-- schema -->", buildSchema()],
  ["<!-- robots:meta -->", robotsMeta]
];

for (const [token, value] of replacements) {
  if (!html.includes(token)) throw new Error(`index.template.html is missing the ${token} placeholder`);
  html = html.split(token).join(value);
}

/* Every absolute URL is written with the placeholder origin in the template. */
html = html.split(PLACEHOLDER).join(BASE);

const leftover = ["packages:cards", "packages:options", "packages:json", "reviews:slides", "faq:items", "schema", "robots:meta"].filter(
  (token) => html.includes(`<!-- ${token} -->`)
);
if (leftover.length) throw new Error(`Unreplaced placeholders: ${leftover.join(", ")}`);

/* --------------------------------------------------------------------------
   Write the output
   -------------------------------------------------------------------------- */
rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

writeFileSync(join(DIST, "index.html"), html, "utf8");
writeFileSync(join(ROOT, "index.html"), html, "utf8"); // convenience copy for opening the file directly
writeFileSync(join(DIST, "sitemap.xml"), buildSitemap(), "utf8");
writeFileSync(join(DIST, "robots.txt"), buildRobots(), "utf8");

for (const rel of ["404.html", "site.webmanifest"]) {
  if (existsSync(join(ROOT, rel))) cpSync(join(ROOT, rel), join(DIST, rel));
  else warnings.push(`${rel} not found at the project root, so it was not copied to dist/.`);
}
for (const dir of ["css", "js", "images"]) {
  if (existsSync(join(ROOT, dir))) cpSync(join(ROOT, dir), join(DIST, dir), { recursive: true });
}

/* --------------------------------------------------------------------------
   Report
   -------------------------------------------------------------------------- */
console.log(`\nIncredible Pak Tours — build complete`);
console.log(`  SITE_URL       ${HAS_SITE_URL ? BASE : `${BASE} (placeholder, page is noindex)`}`);
console.log(`  packages       ${packages.length}`);
console.log(`  reviews        ${reviews.length}`);
console.log(`  faq             ${faqs.length}`);
console.log(`  output         dist/index.html + dist/sitemap.xml + dist/robots.txt`);
console.log(`  page size      ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`);
if (warnings.length) {
  console.log(`\nWarnings (${warnings.length}):`);
  warnings.forEach((w) => console.log(`  ! ${w}`));
} else {
  console.log(`\nNo warnings.`);
}
console.log("");

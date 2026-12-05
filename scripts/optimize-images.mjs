#!/usr/bin/env node
/**
 * Optional image helper (needs sharp: npm install).
 *
 *   npm run images
 *
 * Converts every photo in images/raw/ into WebP at three widths:
 *   <name>.webp      up to 1600 px  (the file the page uses)
 *   <name>-960.webp  up to  960 px  (for future srcset)
 *   <name>-480.webp  up to  480 px
 *
 * Output mirrors the folder structure: images/raw/packages/a.jpg →
 * images/packages/a.webp. Source files are never modified, and images are
 * never enlarged. Use the exact file names from the site (for example
 * images/packages/skardu-hunza-naltar.webp).
 */

import { readdir, mkdir, stat } from "node:fs/promises";
import { join, extname, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url)) + "/..";
const RAW_DIR = join(ROOT, "images", "raw");
const OUT_DIR = join(ROOT, "images");
const WIDTHS = [1600, 960, 480];
const EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff", ".avif"]);

let sharp;
try {
  sharp = (await import("sharp")).default;
} catch {
  console.error("sharp is not installed. Run: npm install");
  process.exit(1);
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (EXTS.has(extname(entry.name).toLowerCase())) files.push(full);
  }
  return files;
}

try {
  await stat(RAW_DIR);
} catch {
  console.log(`No images/raw/ folder yet.`);
  console.log(`Create it and drop your JPG or PNG photos inside, then run: npm run images`);
  process.exit(0);
}

const files = await walk(RAW_DIR);
if (!files.length) {
  console.log("images/raw/ is empty. Add some photos and run: npm run images");
  process.exit(0);
}

let written = 0;
let skipped = 0;

for (const file of files) {
  const relativeDir = dirname(file).slice(RAW_DIR.length).replace(/^[/\\]/, "");
  const targetDir = join(OUT_DIR, relativeDir);
  await mkdir(targetDir, { recursive: true });

  const base = basename(file, extname(file));
  const meta = await sharp(file).metadata();
  const sourceWidth = meta.width || 0;

  for (const width of WIDTHS) {
    const name = width === 1600 ? `${base}.webp` : `${base}-${width}.webp`;
    const destination = join(targetDir, name);

    if (width !== 1600 && sourceWidth && sourceWidth < width) {
      skipped++;
      continue;
    }

    await sharp(file)
      .rotate()
      .resize({ width: Math.min(width, sourceWidth || width), withoutEnlargement: true })
      .webp({ quality: 78, effort: 5 })
      .toFile(destination);

    written++;
    console.log(`  ${relativeDir ? relativeDir + "/" : ""}${name}`);
  }
}

console.log(`\nDone. ${written} WebP file(s) written to images/, ${skipped} variant(s) skipped because the source was smaller.`);
console.log(`Now run "npm run build" so the build checks the new files.`);

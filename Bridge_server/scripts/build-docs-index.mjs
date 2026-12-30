#!/usr/bin/env node
// Builds public/generated/docs-index.json — the search index behind the
// "Docs & Tools" window (public/docs-search.html). Two sources, both
// read as plain text, neither executed:
//
//   - DOCUMENTATION/*.md (repo root, a sibling of Bridge_server/ — NOT
//     inside public/, so it never ships to the browser or the packaged
//     .exe on its own). Split into sections by #/##/### headings.
//   - public/js/walkthrough.js's _WALKTHROUGHS array — the existing,
//     already-maintained catalog of every tool/walkthrough in the app
//     (id, category, title, desc). Importing that module directly isn't
//     an option here: it's written for a browser tab (it does
//     `Object.assign(window, …)` at module scope, and `window`/`document`
//     don't exist in plain Node), so instead this pulls just the array
//     literal's source text out and evaluates THAT in isolation via
//     `new Function` — safe because the array is pure data (string/number/
//     object/array literals only, confirmed by hand: no template-literal
//     interpolation, no references to anything outside the literal).
//
// Output lives under public/, so it ships exactly like every other client
// asset: into Docker via the existing image build, and into the Windows
// portable build via build-windows/assemble-portable.mjs's `public/`
// copy — assemble-portable.mjs also re-runs this script itself right
// before that copy, so the exe always gets a freshly-built index, not
// whatever copy happens to be sitting in git.
//
// Run manually after editing any DOCUMENTATION/*.md file or adding a
// walkthrough entry: `node scripts/build-docs-index.mjs` (or `npm run
// build:docs-index`), then commit the regenerated JSON — same "generate
// and commit" discipline this project already uses for the tutorial/
// cheat-sheet PDFs.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = path.join(__dirname, '..');
const REPO_ROOT    = path.join(BRIDGE_ROOT, '..');
const DOCS_DIR      = path.join(REPO_ROOT, 'DOCUMENTATION');
const WALKTHROUGH_JS = path.join(BRIDGE_ROOT, 'public', 'js', 'walkthrough.js');
const OUT_DIR  = path.join(BRIDGE_ROOT, 'public', 'generated');
const OUT_FILE = path.join(OUT_DIR, 'docs-index.json');

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Splits one markdown file's text into sections by #/##/### headings.
// Content before the first heading (titles, badges) is dropped — it's
// never useful as a standalone search result.
function splitMarkdown(file, text) {
  const lines = text.split('\n');
  const sections = [];
  let current = null;
  for (const line of lines) {
    const m = /^(#{1,3})\s+(.*)$/.exec(line);
    if (m) {
      if (current) sections.push(current);
      current = { file, level: m[1].length, heading: m[2].trim(), body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  if (current) sections.push(current);
  return sections.map(s => ({
    file: s.file,
    anchor: slugify(`${s.file}-${s.heading}`),
    level: s.level,
    heading: s.heading,
    body: s.body.join('\n').trim(),
  })).filter(s => s.body.length > 0);
}

function buildDocsIndex() {
  const files = fs.readdirSync(DOCS_DIR).filter(f => f.endsWith('.md')).sort();
  const docs = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(DOCS_DIR, f), 'utf8');
    docs.push(...splitMarkdown(f, text));
  }
  return docs;
}

// Pulls _WALKTHROUGHS's array-literal source out of walkthrough.js and
// evaluates it in isolation (new Function, no access to this script's own
// scope beyond what the literal itself contains) rather than importing
// the module, which would run its window/document-coupled top-level code.
function buildToolCatalog() {
  const src = fs.readFileSync(WALKTHROUGH_JS, 'utf8');
  const startMarker = 'const _WALKTHROUGHS = [';
  const start = src.indexOf(startMarker);
  if (start === -1) throw new Error(`_WALKTHROUGHS array not found in ${WALKTHROUGH_JS}`);
  const arrayStart = start + startMarker.length - 1; // include the '['
  const end = src.indexOf('\n];', arrayStart);
  if (end === -1) throw new Error(`closing "];" for _WALKTHROUGHS not found in ${WALKTHROUGH_JS}`);
  const literalText = src.slice(arrayStart, end + 2); // include the ']'
  const entries = new Function(`return (${literalText});`)();
  return entries.map(({ id, category, title, desc }) => ({ id, category, title, desc }));
}

const docs = buildDocsIndex();
const tools = buildToolCatalog();

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_FILE, JSON.stringify({
  generatedAt: new Date().toISOString(),
  docs,
  tools,
}, null, 2));

console.log(`docs-index.json: ${docs.length} doc sections from ${new Set(docs.map(d => d.file)).size} files, ${tools.length} tools → ${path.relative(REPO_ROOT, OUT_FILE)}`);

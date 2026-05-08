#!/usr/bin/env node
/**
 * Split an HTML document into per-section PDFs using headless Chromium.
 *
 *   node split_to_pdf.js <input.html|URL> [--out DIR] [--level h2]
 *
 * Sectioning: the document is walked top-to-bottom in body order. Each
 * heading at the chosen level (default h2) starts a new section that
 * contains the heading plus everything until the next heading of the
 * same level. Content before the first heading is emitted as "intro"
 * if it has visible text.
 *
 * Each section is rendered as a standalone HTML document that reuses
 * the original <head> (so styles, fonts, base URL still apply), and
 * Chromium prints it to PDF.
 */
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("/opt/node22/lib/node_modules/playwright");

function parseArgs(argv) {
  const args = { input: null, out: "pdfs", level: "h2" };
  const rest = argv.slice(2);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--out") args.out = rest[++i];
    else if (a === "--level") args.level = rest[++i];
    else if (!args.input) args.input = a;
    else throw new Error(`unexpected arg: ${a}`);
  }
  if (!args.input) {
    console.error("usage: node split_to_pdf.js <input.html|URL> [--out DIR] [--level h1|h2|h3]");
    process.exit(2);
  }
  return args;
}

function slugify(text, fallback) {
  const s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return s || fallback;
}

function targetUrl(input) {
  if (/^https?:\/\//i.test(input)) return input;
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
  return pathToFileURL(abs).toString();
}

/**
 * Run inside the browser: split the live DOM by heading level using
 * Range.cloneContents so we capture a flat slice between consecutive
 * headings even when they are nested inside other containers.
 * Returns [{ title, html }] where `html` is a complete standalone doc.
 */
function splitInPage(level) {
  const body = document.body;
  if (!body) return [];

  const escAttr = (s) => String(s || "").replace(/"/g, "&quot;");
  const escText = (s) =>
    String(s || "").replace(/[<&>]/g, (c) =>
      ({ "<": "&lt;", "&": "&amp;", ">": "&gt;" }[c])
    );

  const headings = Array.from(document.querySelectorAll(level));
  const groups = [];

  // Optional intro: from start of body to the first heading
  if (headings.length === 0) {
    groups.push({ title: "document", html: body.innerHTML });
  } else {
    const introRange = document.createRange();
    introRange.setStart(body, 0);
    introRange.setEndBefore(headings[0]);
    const introFrag = introRange.cloneContents();
    const introWrap = document.createElement("div");
    introWrap.appendChild(introFrag);
    if (introWrap.textContent && introWrap.textContent.trim()) {
      groups.push({ title: "intro", html: introWrap.innerHTML });
    }

    for (let i = 0; i < headings.length; i++) {
      const start = headings[i];
      const end = headings[i + 1];
      const r = document.createRange();
      r.setStartBefore(start);
      if (end) r.setEndBefore(end);
      else r.setEndAfter(body.lastChild || body);
      const frag = r.cloneContents();
      const wrap = document.createElement("div");
      wrap.appendChild(frag);
      const title = (start.textContent || "").replace(/\s+/g, " ").trim() || `section-${i + 1}`;
      groups.push({ title, html: wrap.innerHTML });
    }
  }

  const headHTML = document.head ? document.head.innerHTML : "";
  const bodyAttrs = Array.from(body.attributes)
    .map((a) => `${a.name}="${escAttr(a.value)}"`)
    .join(" ");
  const htmlAttrs = Array.from(document.documentElement.attributes)
    .map((a) => `${a.name}="${escAttr(a.value)}"`)
    .join(" ");

  return groups.map((g) => ({
    title: g.title,
    html: `<!doctype html><html ${htmlAttrs}><head>${headHTML}<title>${escText(g.title)}</title></head><body ${bodyAttrs}>${g.html}</body></html>`,
  }));
}

(async () => {
  const args = parseArgs(process.argv);
  const url = targetUrl(args.input);
  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await chromium.launch();
  const context = await browser.newContext();
  const page = await context.newPage();

  console.error(`Loading ${url}`);
  await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 }).catch(async () => {
    await page.goto(url, { waitUntil: "load", timeout: 60_000 });
  });

  // Inject a <base> so relative asset URLs in section docs resolve to the
  // original location (mostly relevant for remote URLs).
  await page.evaluate((baseUrl) => {
    if (!document.head.querySelector("base")) {
      const b = document.createElement("base");
      b.href = baseUrl;
      document.head.insertBefore(b, document.head.firstChild);
    }
  }, url);

  const sections = await page.evaluate(splitInPage, args.level);
  if (!sections.length) {
    console.error(`No <${args.level}> sections found.`);
    await browser.close();
    process.exit(3);
  }
  console.error(`Found ${sections.length} sections`);

  let i = 0;
  for (const sec of sections) {
    i += 1;
    const slug = slugify(sec.title, `section-${i}`);
    const num = String(i).padStart(2, "0");
    const pdfPath = path.join(outDir, `${num}-${slug}.pdf`);
    console.error(`  [${num}] ${JSON.stringify(sec.title)} -> ${path.relative(process.cwd(), pdfPath)}`);
    const renderPage = await context.newPage();
    await renderPage.setContent(sec.html, { waitUntil: "networkidle", timeout: 60_000 }).catch(async () => {
      await renderPage.setContent(sec.html, { waitUntil: "load", timeout: 60_000 });
    });
    await renderPage.pdf({
      path: pdfPath,
      format: "A4",
      printBackground: true,
      margin: { top: "20mm", bottom: "20mm", left: "15mm", right: "15mm" },
    });
    await renderPage.close();
  }

  await browser.close();
  console.error(`Wrote ${sections.length} PDFs to ${path.relative(process.cwd(), outDir)}/`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});

// IndexNow: what counts as a change, what may be sent, and one run end to end against a fake site and endpoint.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { INDEXNOW_KEY, changedUrls, decode, isIndexable, keyLocation, pageFingerprint, run, sitemapUrls } from "./indexnow.mjs";

const TOOL_URL = "https://protectedshare.me/tools/password-generator";
const page = (body, head = "", canonical = TOOL_URL) =>
  `<!DOCTYPE html><html><head><title>Password generator | ProtectedShare</title><meta name="description" content="Strong passwords, made in your browser."/><link rel="canonical" href="${canonical}"/>${head}<link rel="stylesheet" href="/_next/static/css/a1.css"/></head><body><header>nav</header><main class="mx-auto">${body}</main><footer>footer</footer><script>self.__next_f.push([1,"b:FKsvu0xe"])</script></body></html>`;
const base = pageFingerprint(page("<h1>Password generator</h1><p>Nothing is sent or saved.</p>"));

test("the same page gives the same fingerprint", () => {
  assert.equal(pageFingerprint(page("<h1>Password generator</h1><p>Nothing is sent or saved.</p>")), base);
});

test("a new build with the same words keeps the fingerprint", () => {
  const rebuilt = page(
    '<h1 class="text-3xl">Password generator</h1><!--$--><p>Nothing is sent or saved.</p><!--/$--><template data-dgst="x"></template><script>self.__next_f.push([1,"b:NEWBUILD"])</script><img src="/_next/image?url=%2Flogo.svg&amp;w=64"/>',
    '<link rel="preload" href="/_next/static/media/b2.woff2" as="font"/>',
  ).replace("a1.css", "c3.css");
  assert.equal(pageFingerprint(rebuilt), base);
});

test("whitespace and entity spelling don't count", () => {
  assert.equal(pageFingerprint(page("<h1>Password generator</h1>\n\n   <p>Nothing is sent or saved.</p>")), base);
  assert.equal(pageFingerprint(page("<p>It&#x27;s yours</p>")), pageFingerprint(page("<p>It&#39;s yours</p>")));
});

test("text, title, description and robots changes count", () => {
  const html = page("<h1>Password generator</h1><p>Nothing is sent or saved.</p>");
  assert.notEqual(pageFingerprint(page("<h1>Password generator</h1><p>Nothing is sent, saved or logged.</p>")), base);
  assert.notEqual(pageFingerprint(html.replace("Password generator |", "Free password generator |")), base);
  assert.notEqual(pageFingerprint(html.replace("made in your browser", "made on your device")), base);
  assert.notEqual(pageFingerprint(page("<h1>Password generator</h1><p>Nothing is sent or saved.</p>", '<meta name="robots" content="noindex, nofollow"/>')), base);
});

test("only 200 pages without noindex and with a self canonical are indexable", () => {
  const html = page("<h1>Password generator</h1>");
  assert.equal(isIndexable(TOOL_URL, { status: 200, html }), true);
  assert.equal(isIndexable(TOOL_URL, { status: 200, html: page("<h1>x</h1>", '<meta name="robots" content="noindex, follow"/>') }), false);
  assert.equal(isIndexable(TOOL_URL, { status: 200, html: page("<h1>x</h1>", '<meta name="robots" content="none"/>') }), false);
  assert.equal(isIndexable(TOOL_URL, { status: 200, robotsHeader: "noindex, nofollow", html }), false);
  assert.equal(isIndexable("https://protectedshare.me/tools", { status: 200, html }), false, "canonical points elsewhere");
  assert.equal(isIndexable(TOOL_URL, { status: 301, html: "" }), false);
  assert.equal(isIndexable(TOOL_URL, { status: 404, html: "" }), false);
  assert.equal(isIndexable(TOOL_URL, { status: 200, html: "<main>no canonical</main>" }), true);
  assert.equal(
    isIndexable("https://protectedshare.me", { status: 200, html: '<link rel="canonical" href="https://protectedshare.me/"/>' }),
    true,
    "the home page with or without its slash is the same URL",
  );
});

test("new, changed and gone URLs, each once", () => {
  assert.deepEqual(changedUrls({ a: "1", b: "2", gone: "3" }, { a: "1", b: "9", c: "4" }), ["b", "c", "gone"]);
  assert.deepEqual(changedUrls({ a: "1" }, { a: "1" }), []);
  assert.deepEqual(changedUrls({}, { a: "1", b: "2" }), ["a", "b"]);
});

test("sitemap: page locs only", () => {
  assert.deepEqual(
    sitemapUrls('<urlset><url><loc>https://protectedshare.me</loc></url><url><loc> https://protectedshare.me/notes </loc></url><url><loc>https://protectedshare.me/og-image.jpg</loc></url><url><loc>https://protectedshare.me/blog?a=1&amp;b=2</loc></url></urlset>'),
    ["https://protectedshare.me", "https://protectedshare.me/notes", "https://protectedshare.me/blog?a=1&b=2"],
  );
});

test("entities decode in one pass", () => {
  assert.equal(decode("&amp;lt;b&amp;gt; &lt;i&gt; R&amp;D&nbsp;&quot;x&quot; &#39;y&#x27;"), "&lt;b&gt; <i> R&D \"x\" 'y'");
});

test("the key is random hex, its file holds exactly the key, and no other key file is served", () => {
  assert.match(INDEXNOW_KEY, /^[0-9a-f]{32}$/);
  assert.equal(keyLocation(), `https://protectedshare.me/${INDEXNOW_KEY}.txt`);
  const publicDir = new URL("../apps/web/public/", import.meta.url);
  assert.equal(readFileSync(new URL(`${INDEXNOW_KEY}.txt`, publicDir), "utf8"), INDEXNOW_KEY);
  const keyFiles = readdirSync(publicDir).filter((name) => /^[0-9a-f]{8,128}\.txt$/i.test(name));
  assert.deepEqual(keyFiles, [`${INDEXNOW_KEY}.txt`]);
});

// A fake site: path -> { status, html, robotsHeader }, plus the IndexNow endpoint, which records each POST.
const SITE = "https://protectedshare.me";
function fakeSite() {
  const pages = new Map();
  const posts = [];
  const answers = [];
  const listed = new Set();
  const doc = (path, words) => ({ status: 200, html: page(`<h1>${path}</h1><p>${words}</p>`, "", path === "/" ? SITE : SITE + path) });
  const set = (path, words, { inSitemap = true } = {}) => {
    pages.set(path, doc(path, words));
    if (inSitemap) listed.add(path);
  };
  pages.set(`/${INDEXNOW_KEY}.txt`, { status: 200, html: INDEXNOW_KEY });
  const fetchImpl = async (url, init = {}) => {
    if (init.method === "POST") {
      posts.push(JSON.parse(init.body));
      const answer = answers.shift() ?? { status: 200, body: "" };
      return new Response(answer.body, { status: answer.status });
    }
    const path = new URL(url).pathname;
    if (path === "/sitemap.xml") {
      const locs = [...listed].map((p) => `<url><loc>${p === "/" ? SITE : SITE + p}</loc></url>`).join("");
      return new Response(`<urlset>${locs}</urlset>`, { status: 200 });
    }
    const found = pages.get(path);
    if (!found) return new Response("Not found", { status: 404 });
    return new Response(found.html, { status: found.status, headers: found.robotsHeader ? { "x-robots-tag": found.robotsHeader } : {} });
  };
  return { pages, posts, answers, listed, set, fetchImpl };
}

test("a run end to end: first run, changes, pages leaving, verification, refusals and a missing key file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "indexnow-"));
  const site = fakeSite();
  const lines = [];
  const once = (options = {}) =>
    run({ site: SITE, statePath: join(dir, "state.json"), pageGapMs: 0, keyChecks: 1, keyCheckWaitMs: 0, verifyWaitMs: 0, fetchImpl: site.fetchImpl, log: (m) => lines.push(m), ...options });
  const sent = () => site.posts.at(-1).urlList;
  try {
    site.set("/", "Encrypted links");
    site.set("/notes", "Secure notes");
    site.set("/chat", "Encrypted chat");
    site.set("/hidden", "Noindex page");
    site.pages.get("/hidden").html = site.pages.get("/hidden").html.replace("</title>", '</title><meta name="robots" content="noindex, follow"/>');

    // First run: every indexable page once, never the noindex one.
    assert.equal(await once(), 0);
    assert.equal(site.posts.length, 1);
    assert.deepEqual(sent(), [`${SITE}`, `${SITE}/notes`, `${SITE}/chat`]);
    assert.deepEqual(site.posts[0], { host: "protectedshare.me", key: INDEXNOW_KEY, keyLocation: keyLocation(), urlList: sent() });

    // Nothing changed: nothing sent.
    assert.equal(await once(), 0);
    assert.equal(site.posts.length, 1);

    // A changed page, a new page and a page that left (301 and out of the sitemap): one POST.
    site.set("/notes", "Secure notes, now with read receipts");
    site.set("/new", "A new tool");
    site.listed.delete("/chat");
    site.pages.set("/chat", { status: 301, html: "" });
    assert.equal(await once(), 0);
    assert.equal(site.posts.length, 2);
    assert.deepEqual(sent(), [`${SITE}/notes`, `${SITE}/new`, `${SITE}/chat`]);

    // The page that left is not sent again.
    assert.equal(await once(), 0);
    assert.equal(site.posts.length, 2);

    // A page that turns noindex but stays in the sitemap is sent once, as leaving the index.
    site.pages.get("/new").html = site.pages.get("/new").html.replace("</title>", '</title><meta name="robots" content="noindex"/>');
    assert.equal(await once(), 0);
    assert.deepEqual(sent(), [`${SITE}/new`]);
    assert.equal(await once(), 0);
    assert.equal(site.posts.length, 3);

    // A page that can't be fetched (503) is neither changed nor gone.
    site.pages.set("/notes", { status: 503, html: "" });
    assert.equal(await once(), 0);
    assert.equal(site.posts.length, 3);
    site.set("/notes", "Secure notes, now with read receipts");

    // A new key still being verified: retried, then accepted.
    site.set("/", "Encrypted links for passwords");
    site.answers.push({ status: 403, body: '{"errorCode":"SiteVerificationNotCompleted"}' });
    assert.equal(await once({ verifyRetries: 2 }), 0);
    assert.equal(site.posts.length, 5);
    assert.deepEqual(site.posts[3].urlList, site.posts[4].urlList);

    // Refused: no retry, exit 1, and the same URL is offered again by the next run.
    site.set("/", "Encrypted links for passwords and keys");
    site.answers.push({ status: 403, body: '{"errorCode":"UserForbiddedToAccessSite"}' });
    assert.equal(await once({ verifyRetries: 2 }), 1);
    assert.equal(site.posts.length, 6);
    assert.equal(await once(), 0);
    assert.equal(site.posts.length, 7);
    assert.deepEqual(sent(), [`${SITE}`]);

    // The key file isn't live: nothing is sent at all, so Bing never checks a missing file.
    site.set("/", "Encrypted links, again");
    site.pages.delete(`/${INDEXNOW_KEY}.txt`);
    assert.equal(await once(), 1);
    assert.equal(site.posts.length, 7);

    // A dry run sends nothing and saves nothing.
    const before = readFileSync(join(dir, "state.json"), "utf8");
    assert.equal(await once({ dryRun: true }), 0);
    assert.equal(site.posts.length, 7);
    assert.equal(readFileSync(join(dir, "state.json"), "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

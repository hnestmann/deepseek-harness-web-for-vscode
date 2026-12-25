// Document assembly (T4): fetch the DSH frontend dist from the running server
// into a local cache, rewrite index.html so every asset is same-origin
// (vscode-resource, verified facts F9–F11), and inject the transport bridge.
// The module is vscode-free: asWebviewUri is injected so it stays unit-testable
// with plain node:test.
//
// Why local copies (spike-notes F10/F11): the shell bundle uses relative module
// imports ("./vendor-*.js", "./langs/*.js") and the CSS references KaTeX fonts —
// cross-origin module/font loading needs CORS, which the DSH server does not
// send. Serving the tree via webview.asWebviewUri makes everything same-origin.
//
// code-server / proxied hosts need one more guarantee: the webview cannot reach
// the loopback DSH server directly, and its plugin batches/manifests are served
// from that server too. Every resource referenced by the index or boot manifest
// is therefore cached locally (query-form plugin batches are hashed) and the
// document is pinned to <base href="/"> so the client's relative API/WebSocket
// URLs stay root-relative and are relayed by the bridge.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface AssembleOptions {
  /** e.g. "http://127.0.0.1:53443" */
  serverBase: string;
  /** Absolute directory where the dist tree is cached (globalStorage). */
  distRootPath: string;
  /** Map an absolute local file path to a webview URI string (webview.asWebviewUri). */
  asWebviewUri: (absPath: string) => string;
  /** Content of media/bridge-client.js, inlined before the shell bundle. */
  bridgeClientJs: string;
  /** Value of webview.cspSource for the CSP meta tag. */
  cspSource: string;
  /** VS Code dark-mode hint, injected into __DSH_BRIDGE__ for the matchMedia shim. */
  themeDark?: boolean;
  /** Optional localStorage preset for `dsh.sessions.current` (req R2/T7d):
   *  written before the DSH module script runs so the frontend selects the
   *  IDE workspace instead of the "most recently active" one. */
  sessionPreset?: string;
  /** Extra markup injected before </body> (e.g. the server-status overlay). */
  chromeHtml?: string;
  /** dsh 0.1.2+ browser-session cookie (name=value); / requires it or 401. */
  cookie?: string;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

export interface Assembled {
  html: string;
  distRev: string;
  downloaded: boolean;
}

// Asset references changed shape in dsh 0.1.2-rc.1: the dist index carries
// <base href="/"> and references its own assets RELATIVELY ("./assets/...",
// "./manifest.webmanifest", CSS url("./fonts/...")). Older dists used the
// absolute "/assets/..." forms. Every matcher below accepts both.
const CSS_URL_RE = /url\(\s*["']?([^)"']+)["']?\s*\)/g;
// Boot manifest injection changed shape between rc.8 (`window.__DSH_BOOT__ =`)
// and 0.1.1-rc.2 (`globalThis["__DSH_BOOT__"] =`); 0.3 also emits
// `globalThis.__DSH_BOOT__ =`. Match all prefixes; the capture runs to the
// closing `</script>`.
const BOOT_RE =
  /(?:window\.__DSH_BOOT__|globalThis(?:\.__DSH_BOOT__|\[\s*["']__DSH_BOOT__["']\s*\]))\s*=\s*(\{.*?\})\s*<\/script>/s;
const REV_RE = /"rev"\s*:\s*"([^"]+)"/;
// Legacy matcher used by rewriteBootPluginPreloads (absolute-server form);
// assembleDocument now caches every resource and rewrites resource tags by
// RESOURCE_TAG_RE/RESOURCE_ATTR_RE instead.
const PLUGIN_REF_RE = /(src|href)="((?:\.\/)?\/?plugins\/[^"]+)"/g;
// Relative shell-bundle imports (vendor chunks, lazy language files) that
// must land in the local cache next to assets/index-*.js.
const SHELL_IMPORT_RE = /\.\/((?:vendor|langs)\/[A-Za-z0-9_.-]+\.js)/g;
const RESOURCE_TAG_RE = /<(?:script|link|img|source|audio|video|input|iframe)\b[^>]*>/gi;
const RESOURCE_ATTR_RE = /\b(src|href)=(["'])([^"']*)\2/gi;
const CACHE_FORMAT = "dsh03-v2";

interface BootEntry {
  id?: string;
  url?: string;
}

interface BootBatch {
  phase?: string;
  url?: string;
  entries?: string[];
}

interface BootManifest {
  rev?: string;
  entries?: BootEntry[];
  batches?: BootBatch[];
}

interface AssemblyContext {
  serverBase: string;
  distRootPath: string;
  asWebviewUri: (absPath: string) => string;
  fetchImpl: typeof fetch;
  cookie?: string;
  done: Set<string>;
  inFlight: Map<string, Promise<string>>;
}

function decodeAttr(value: string): string {
  return String(value)
    .replace(/&amp;/gi, "&")
    .replace(/&#0*38;/g, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*34;/g, '"');
}

/** Normalize a document-relative resource reference, or null when external/empty. */
function normalizeRef(raw: string): string | null {
  let value = decodeAttr(raw).trim();
  if (!value || value === "/" || value === "." || value === "./" || value === "#" || value.startsWith("#")) {
    return null;
  }
  if (value.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  value = value.replace(/^\.\//, "").replace(/^\//, "");
  if (!value || value === ".") return null;
  const sep = value.search(/[?#]/);
  const pathPart = sep === -1 ? value : value.slice(0, sep);
  const suffix = sep === -1 ? "" : value.slice(sep);
  const normalized = path.posix.normalize(pathPart);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  return normalized + suffix;
}

/** Deterministic cache path for a logical URL (query-form plugin batches are hashed). */
function cachePathForUrl(clean: string): string {
  const sep = clean.search(/[?#]/);
  const pathOnly = sep === -1 ? clean : clean.slice(0, sep);
  if (sep === -1) {
    const rel = path.posix.normalize(clean);
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
      throw new Error(`unsupported local resource path ${JSON.stringify(clean)}`);
    }
    return rel;
  }
  let ext = path.posix.extname(pathOnly);
  if (!ext) {
    if (clean.includes("/client.js")) ext = ".js";
    else if (clean.includes(".css")) ext = ".css";
    else ext = ".bin";
  }
  const digest = crypto.createHash("sha1").update(clean).digest("hex");
  if (pathOnly.startsWith("plugins/")) return `plugins/${digest}${ext}`;
  return `_query/${digest}${ext}`;
}

function localUriForRef(ctx: AssemblyContext, raw: string): string | null {
  const clean = normalizeRef(raw);
  if (!clean) return null;
  return ctx.asWebviewUri(path.join(ctx.distRootPath, cachePathForUrl(clean)));
}

/** Collect local resource references from resource-bearing HTML tags. */
function collectHtmlRefs(html: string): string[] {
  const refs: string[] = [];
  for (const tagMatch of html.matchAll(RESOURCE_TAG_RE)) {
    for (const attrMatch of tagMatch[0].matchAll(RESOURCE_ATTR_RE)) {
      const clean = normalizeRef(attrMatch[3]);
      if (clean) refs.push(clean);
    }
  }
  return [...new Set(refs)];
}

/** Rewrite resource-bearing HTML tag attributes from server URLs to local webview URIs. */
function rewriteHtmlResourceRefs(html: string, ctx: AssemblyContext): string {
  return html.replace(RESOURCE_TAG_RE, (tag) =>
    tag.replace(RESOURCE_ATTR_RE, (whole, attr: string, quote: string, raw: string) => {
      const local = localUriForRef(ctx, raw);
      if (!local) return whole;
      return `${attr}=${quote}${local}${quote}`;
    })
  );
}

/** Rewrite a boot manifest script's URLs to local webview URIs (or a legacy mapping). */
function rewriteBootUrls(html: string, mapUrl: (raw: string) => string | null): string {
  const m = html.match(BOOT_RE);
  if (!m) return html;
  let boot: BootManifest;
  try {
    boot = JSON.parse(m[1]) as BootManifest;
  } catch {
    return html;
  }
  const batchUrlByEntry = new Map<string, string>();
  for (const batch of Array.isArray(boot.batches) ? boot.batches : []) {
    if (typeof batch.url !== "string") continue;
    for (const id of Array.isArray(batch.entries) ? batch.entries : []) batchUrlByEntry.set(id, batch.url);
    const next = mapUrl(batch.url);
    if (next) batch.url = next;
  }
  for (const entry of Array.isArray(boot.entries) ? boot.entries : []) {
    if (typeof entry.url !== "string") continue;
    const source = (entry.id ? batchUrlByEntry.get(entry.id) : undefined) ?? entry.url;
    const next = mapUrl(source);
    if (next) entry.url = next;
  }
  const nextBody = JSON.stringify(boot).replaceAll("<", "\\u003c");
  return html.replace(BOOT_RE, (whole) => whole.replace(m[1], () => nextBody));
}

/** Legacy helper: rewrite boot graph URLs to absolute server URLs. */
export function rewriteBootPluginUrls(html: string, serverBase: string): string {
  return rewriteBootUrls(html, (raw) => {
    const clean = normalizeRef(raw);
    return clean ? `${serverBase}/${clean}` : null;
  });
}

/**
 * Normalize one plugin reference ("plugins/??pkg/client.js&rev=…",
 * "./plugins/…", "/plugins/…") into the absolute server URL. Returns null for
 * anything else so callers can leave the original text untouched.
 */
function serverPluginUrl(ref: string, serverBase: string): string | null {
  const clean = normalizeRef(ref);
  return clean && clean.startsWith("plugins/") ? `${serverBase}/${clean}` : null;
}

/**
 * Rewrite the boot-manifest preload script tags to absolute server URLs.
 * Kept for callers/tests that still need the pre-local-cache server form;
 * assembleDocument itself rewrites these tags to local webview URIs.
 */
export function rewriteBootPluginPreloads(html: string, serverBase: string): string {
  return html.replace(PLUGIN_REF_RE, (m, attr: string, url: string) => {
    const abs = serverPluginUrl(url, serverBase);
    return abs ? `${attr}="${abs}"` : m;
  });
}

/** Extract the boot manifest rev from index.html ("" when absent). */
export function extractRev(html: string): string {
  const m = html.match(REV_RE);
  return m ? m[1] : "";
}

function buildCsp(cspSource: string): string {
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' ${cspSource} http://127.0.0.1:* http://localhost:*`,
    `style-src 'unsafe-inline' ${cspSource}`,
    `img-src ${cspSource} data: blob: http://127.0.0.1:*`,
    `font-src ${cspSource} data:`,
    "connect-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
  ].join("; ");
}

/**
 * Fetch one local resource through the authenticated extension-host client and
 * cache it. CSS url()s, webmanifest icons and shell-bundle relative imports are
 * followed recursively so the webview never has to reach the server directly.
 */
async function ensureDownloaded(ctx: AssemblyContext, raw: string): Promise<string> {
  const clean = normalizeRef(raw);
  if (!clean) throw new Error(`unsupported local resource reference ${JSON.stringify(raw)}`);
  if (ctx.done.has(clean)) {
    const uri = localUriForRef(ctx, clean);
    if (!uri) throw new Error(`unsupported local resource reference ${JSON.stringify(raw)}`);
    return uri;
  }
  const existing = ctx.inFlight.get(clean);
  if (existing) return existing;
  const task = (async (): Promise<string> => {
    const pathOnly = clean.split(/[?#]/)[0];
    const rel = cachePathForUrl(clean);
    const fsPath = path.join(ctx.distRootPath, rel);
    fs.mkdirSync(path.dirname(fsPath), { recursive: true });
    const headers: Record<string, string> = {};
    if (ctx.cookie) headers.cookie = ctx.cookie;
    const res = await ctx.fetchImpl(
      `${ctx.serverBase}/${clean}`,
      Object.keys(headers).length > 0 ? { headers } : undefined
    );
    if (!res.ok) throw new Error(`failed to fetch ${clean} (HTTP ${res.status})`);
    const bytes = Buffer.from(await res.arrayBuffer());

    if (pathOnly.endsWith(".css")) {
      let text = bytes.toString("utf8");
      let output = "";
      let last = 0;
      for (const match of text.matchAll(CSS_URL_RE)) {
        const ref = match[1].trim();
        if (!ref || ref.startsWith("#") || /^(?:data:|blob:|https?:|\/\/)/i.test(ref)) continue;
        let resolved: string | null;
        if (ref.startsWith("/")) {
          resolved = normalizeRef(ref);
        } else {
          const dir = path.posix.dirname(pathOnly);
          resolved = normalizeRef(path.posix.join(dir, ref.replace(/^\.\//, "")));
        }
        if (!resolved) continue;
        const childUri = await ensureDownloaded(ctx, resolved);
        const idx = match.index ?? 0;
        output += text.slice(last, idx) + `url(${childUri})`;
        last = idx + match[0].length;
      }
      if (last > 0) {
        output += text.slice(last);
        text = output;
      }
      fs.writeFileSync(fsPath, text, "utf8");
    } else if (pathOnly.endsWith(".webmanifest")) {
      try {
        const manifest = JSON.parse(bytes.toString("utf8")) as { icons?: { src?: unknown }[] };
        for (const icon of Array.isArray(manifest.icons) ? manifest.icons : []) {
          if (typeof icon.src !== "string") continue;
          const cleanIcon = normalizeRef(icon.src);
          if (!cleanIcon) continue;
          icon.src = await ensureDownloaded(ctx, cleanIcon);
        }
        fs.writeFileSync(fsPath, JSON.stringify(manifest, null, 2), "utf8");
      } catch {
        fs.writeFileSync(fsPath, bytes);
      }
    } else {
      fs.writeFileSync(fsPath, bytes);
      if (/\/(?:index-[\w.-]+\.js)$/.test(`/${pathOnly}`)) {
        // Shell bundle: its relative vendor/language imports must exist in the
        // local tree too. Their specifiers resolve against the cached bundle.
        const text = bytes.toString("utf8");
        const dir = path.posix.dirname(pathOnly);
        for (const match of text.matchAll(SHELL_IMPORT_RE)) {
          const resolved = normalizeRef(path.posix.join(dir, match[1]));
          if (resolved) await ensureDownloaded(ctx, resolved);
        }
      }
    }

    ctx.done.add(clean);
    const uri = localUriForRef(ctx, clean);
    if (!uri) throw new Error(`unsupported local resource reference ${JSON.stringify(raw)}`);
    return uri;
  })();
  ctx.inFlight.set(clean, task);
  try {
    return await task;
  } finally {
    ctx.inFlight.delete(clean);
  }
}

/**
 * Shared in-flight guard for the dist-tree download. Restoring several
 * panels at once calls assembleDocument concurrently; without this, each
 * caller that sees a changed rev would rmSync + re-download the tree at the
 * same time, clobbering each other's files and leaving some panels blank.
 */
let distDownloadInFlight: Promise<void> | undefined;

/**
 * Fetch + cache the dist and plugin batches, then assemble the webview document.
 * Caching key: cache format + boot manifest rev.
 */
export async function assembleDocument(opts: AssembleOptions): Promise<Assembled> {
  const { serverBase, distRootPath, asWebviewUri, bridgeClientJs, cspSource, themeDark, chromeHtml, log } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const cookie = opts.cookie;
  const logf = log ?? (() => {});
  // Every server fetch carries the browser-session cookie when one was minted
  // (dsh 0.1.2+); without it / (and any fenced path) answers 401.
  const doFetch = (url: string): Promise<Response> =>
    fetchImpl(url, cookie ? { headers: { cookie } } : undefined);

  const indexRes = await doFetch(serverBase + "/");
  if (!indexRes.ok) throw new Error(`failed to fetch ${serverBase}/ (HTTP ${indexRes.status})`);
  const indexHtml = await indexRes.text();

  const bootMatch = indexHtml.match(BOOT_RE);
  let boot: BootManifest | null = null;
  if (bootMatch) {
    try {
      boot = JSON.parse(bootMatch[1]) as BootManifest;
    } catch {
      boot = null;
    }
  }
  const rev = (boot && typeof boot.rev === "string" ? boot.rev : "") || extractRev(indexHtml);
  const cacheKey = `${CACHE_FORMAT}:${rev}`;

  // Collect all direct resources needed from the boot graph and HTML. Plugin
  // batches are query-form URLs; the cache path hashes them deterministically.
  const needed = new Set<string>();
  const batchUrlByEntry = new Map<string, string>();
  if (boot) {
    for (const batch of Array.isArray(boot.batches) ? boot.batches : []) {
      if (typeof batch.url !== "string") continue;
      const clean = normalizeRef(batch.url);
      if (clean) needed.add(clean);
      for (const id of Array.isArray(batch.entries) ? batch.entries : []) batchUrlByEntry.set(id, batch.url);
    }
    for (const entry of Array.isArray(boot.entries) ? boot.entries : []) {
      if (typeof entry.url !== "string") continue;
      const source = (entry.id ? batchUrlByEntry.get(entry.id) : undefined) ?? entry.url;
      const clean = normalizeRef(source);
      if (clean) needed.add(clean);
    }
  }
  for (const clean of collectHtmlRefs(indexHtml)) needed.add(clean);

  const revFile = path.join(distRootPath, "rev.txt");
  const cached = fs.existsSync(revFile) ? fs.readFileSync(revFile, "utf8") : "";
  const cacheComplete =
    cached === cacheKey &&
    [...needed].every((clean) => {
      try {
        return fs.existsSync(path.join(distRootPath, cachePathForUrl(clean)));
      } catch {
        return false;
      }
    });
  const ctx: AssemblyContext = {
    serverBase,
    distRootPath,
    asWebviewUri,
    fetchImpl,
    cookie,
    done: new Set(),
    inFlight: new Map(),
  };
  let downloaded = false;

  if (!cacheComplete) {
    if (!distDownloadInFlight) {
      distDownloadInFlight = (async () => {
        logf(`dist rev changed (${cached || "none"} -> ${cacheKey}); re-downloading`);
        fs.rmSync(distRootPath, { recursive: true, force: true });
        fs.mkdirSync(distRootPath, { recursive: true });
        for (const clean of needed) await ensureDownloaded(ctx, clean);
        fs.writeFileSync(revFile, cacheKey);
      })().finally(() => {
        distDownloadInFlight = undefined;
      });
    }
    // Concurrent callers wait for the shared download instead of racing it.
    await distDownloadInFlight;
    downloaded = true;
  } else {
    logf(`reusing cached dist ${cacheKey}`);
  }

  const mapToLocal = (raw: string): string | null => localUriForRef(ctx, raw);
  let html = indexHtml;
  // DSH's client resolves relative API/WebSocket URLs against document.baseURI.
  // Point it at "/" so those become /api/... paths that the bridge relays.
  html = html.replace(/<base\b[^>]*>/gi, "");
  html = rewriteHtmlResourceRefs(html, ctx);
  html = rewriteBootUrls(html, mapToLocal);

  const bootScript =
    `<script>window.__DSH_BRIDGE__ = ${JSON.stringify({ serverBase, ...(themeDark !== undefined ? { dark: themeDark } : {}) })}<\/script>` +
    (opts.sessionPreset
      ? `<script>try { localStorage.setItem("dsh.sessions.current", ${JSON.stringify(opts.sessionPreset)}); } catch (e) { console.error("[dsh] session preset failed", e); }<\/script>`
      : "") +
    `<script>${bridgeClientJs}<\/script>`;
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${buildCsp(cspSource)}">`;
  const headInjection = `${cspMeta}<base href="/">${bootScript}`;
  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (open) => `${open}${headInjection}`);
  } else {
    html = headInjection + html;
  }
  if (chromeHtml) html = html.replace("</body>", `${chromeHtml}</body>`);

  return { html, distRev: rev, downloaded };
}

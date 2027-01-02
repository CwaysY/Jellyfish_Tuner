// Zero-auth GitHub Release update checker and multi-route fast downloader (direct + no-VPN mirrors).
// Uses github.com /releases/latest 302 redirect (no api.github.com 60 req/hr 403 rate limit),
// falls back to ghproxy.net mirror redirect and REST API, and verifies ZIP integrity before applying.
"use strict";

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const DEFAULT_REPO_SLUG = "CwaysY/Jellyfish_Tuner";
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DOWNLOAD_MIRRORS = [
  { id: "gh-proxy.com", prefix: "https://gh-proxy.com/" },
  { id: "ghproxy.net", prefix: "https://ghproxy.net/" },
];
const REDIRECT_MIRRORS = [
  { id: "ghproxy.net", prefix: "https://ghproxy.net/" },
];

function normalizeVersion(v) {
  return String(v || "").trim().replace(/^[vV]+/, "").split(/[-+]/)[0];
}

function compareSemver(a, b) {
  const pa = normalizeVersion(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = normalizeVersion(b).split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function extractTagFromLocation(loc) {
  const m = /\/releases\/tag\/([^/?#\s]+)/i.exec(String(loc || ""));
  return m ? decodeURIComponent(m[1]).trim() : "";
}

function httpRequestRaw(urlStr, { method = "GET", timeoutMs = 8000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch (e) { return reject(e); }
    const mod = parsed.protocol === "http:" ? http : https;
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
      path: parsed.pathname + parsed.search,
      method,
      timeout: timeoutMs,
      headers: {
        "User-Agent": BROWSER_UA,
        "Accept": "*/*",
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      if (method === "HEAD") {
        res.resume();
        resolve({ status: res.statusCode, headers: res.headers, body: "" });
        return;
      }
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("timeout", () => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms): ${parsed.hostname}`));
    });
    req.on("error", reject);
    req.end();
  });
}

async function resolveTagViaRedirect(baseUrl, timeoutMs = 6500) {
  const res = await httpRequestRaw(baseUrl, { method: "HEAD", timeoutMs });
  if (res.status >= 300 && res.status < 400 && res.headers.location) {
    const tag = extractTagFromLocation(res.headers.location);
    if (tag) return tag;
  }
  return "";
}

function parseExpandedAssetsHtml(html, repoSlug) {
  const out = { zipName: "", setupName: "", zipSize: 0 };
  const re = /href="([^"]*\/releases\/download\/[^"]+\.(zip|exe))"/gi;
  let m;
  while ((m = re.exec(String(html || "")))) {
    const href = m[1];
    const cleanHref = href.split("?")[0];
    const file = decodeURIComponent(cleanHref.slice(cleanHref.lastIndexOf("/") + 1));
    if (/\.zip$/i.test(file) && /JellyfishTuner/i.test(file) && !out.zipName) {
      out.zipName = file;
    } else if (/Setup\.exe$/i.test(file) && !out.setupName) {
      out.setupName = file;
    }
  }
  return out;
}

async function fetchExpandedAssets(repoSlug, tag, timeoutMs = 6500) {
  const urls = [
    `https://github.com/${repoSlug}/releases/expanded_assets/${encodeURIComponent(tag)}`,
    ...REDIRECT_MIRRORS.map((m) => `${m.prefix}https://github.com/${repoSlug}/releases/expanded_assets/${encodeURIComponent(tag)}`),
  ];
  for (const u of urls) {
    try {
      const res = await httpRequestRaw(u, { method: "GET", timeoutMs });
      if (res.status === 200 && res.body) {
        const parsed = parseExpandedAssetsHtml(res.body, repoSlug);
        if (parsed.zipName || parsed.setupName) return parsed;
      }
    } catch { /* try next */ }
  }
  return { zipName: "", setupName: "", zipSize: 0 };
}

function buildDownloadRoutes(repoSlug, tag, zipName, setupName) {
  const zipDirect = `https://github.com/${repoSlug}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(zipName)}`;
  const setupDirect = `https://github.com/${repoSlug}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(setupName)}`;
  return {
    zipDirect,
    zipMirrors: DOWNLOAD_MIRRORS.map((m) => ({ id: m.id, url: `${m.prefix}${zipDirect}` })),
    setupDirect,
    setupMirror: `${DOWNLOAD_MIRRORS[0].prefix}${setupDirect}`,
  };
}

async function checkLatestRelease({
  currentVersion = "0.0.0",
  rootDir = path.resolve(__dirname, ".."),
  repoSlug = DEFAULT_REPO_SLUG,
  timeoutMs = 6500,
} = {}) {
  const errors = [];
  let latestTag = "";
  let source = "";
  let notes = "";
  let publishedAt = "";
  let apiZipName = "";
  let apiSetupName = "";
  let apiZipSize = 0;

  // Tier 1: Direct github.com /releases/latest 302 redirect (fast, zero API rate limit)
  try {
    latestTag = await resolveTagViaRedirect(`https://github.com/${repoSlug}/releases/latest`, timeoutMs);
    if (latestTag) source = "github-redirect";
  } catch (e) {
    errors.push(`direct: ${e.message}`);
  }

  // Tier 2: No-VPN mirror redirect fallback
  if (!latestTag) {
    for (const m of REDIRECT_MIRRORS) {
      try {
        latestTag = await resolveTagViaRedirect(`${m.prefix}https://github.com/${repoSlug}/releases/latest`, timeoutMs);
        if (latestTag) { source = `mirror:${m.id}`; break; }
      } catch (e) {
        errors.push(`${m.id}: ${e.message}`);
      }
    }
  }

  // Tier 3: REST API fallback (also used for release notes if tag came from redirect? Best-effort, short timeout)
  if (!latestTag) {
    try {
      const apiRes = await httpRequestRaw(`https://api.github.com/repos/${repoSlug}/releases/latest`, {
        method: "GET",
        timeoutMs,
        headers: { "Accept": "application/vnd.github+json" },
      });
      if (apiRes.status === 200) {
        const j = JSON.parse(apiRes.body);
        latestTag = String(j.tag_name || "").trim();
        notes = String(j.body || "").slice(0, 1200);
        publishedAt = String(j.published_at || "");
        for (const a of j.assets || []) {
          if (/\.zip$/i.test(a.name || "") && !apiZipName) { apiZipName = a.name; apiZipSize = Number(a.size || 0); }
          if (/Setup\.exe$/i.test(a.name || "") && !apiSetupName) { apiSetupName = a.name; }
        }
        if (latestTag) source = "github-api";
      } else {
        errors.push(`api: HTTP ${apiRes.status}`);
      }
    } catch (e) {
      errors.push(`api: ${e.message}`);
    }
  }

  if (!latestTag) {
    return {
      ok: false,
      currentVersion: normalizeVersion(currentVersion),
      latestTag: null,
      latestVersion: null,
      hasUpdate: false,
      isGitRepo: fs.existsSync(path.join(rootDir, ".git")),
      checkedAt: Date.now(),
      error: errors.join(" | ") || "无法连接到 GitHub 或加速镜像",
    };
  }

  let zipName = apiZipName || `JellyfishTuner-${latestTag}-win64.zip`;
  let setupName = apiSetupName || "JellyfishTuner-Setup.exe";
  if (!apiZipName) {
    const exp = await fetchExpandedAssets(repoSlug, latestTag, 4500);
    if (exp.zipName) zipName = exp.zipName;
    if (exp.setupName) setupName = exp.setupName;
  }

  // Opportunistically fetch concise changelog when update exists (ignore 403 rate limits silently)
  const hasUpdate = compareSemver(latestTag, currentVersion) > 0;
  if (hasUpdate && !notes && source !== "github-api") {
    try {
      const apiRes = await httpRequestRaw(`https://api.github.com/repos/${repoSlug}/releases/tags/${encodeURIComponent(latestTag)}`, {
        method: "GET",
        timeoutMs: 3500,
        headers: { "Accept": "application/vnd.github+json" },
      });
      if (apiRes.status === 200) {
        const j = JSON.parse(apiRes.body);
        notes = String(j.body || "").slice(0, 1200);
        publishedAt = String(j.published_at || "");
        for (const a of j.assets || []) {
          if (a.name === zipName && a.size) apiZipSize = Number(a.size);
        }
      }
    } catch { /* non-fatal */ }
  }

  const routes = buildDownloadRoutes(repoSlug, latestTag, zipName, setupName);
  return {
    ok: true,
    source,
    repoSlug,
    currentVersion: normalizeVersion(currentVersion),
    latestTag,
    latestVersion: normalizeVersion(latestTag),
    hasUpdate,
    releaseUrl: `https://github.com/${repoSlug}/releases/tag/${encodeURIComponent(latestTag)}`,
    releasesPageUrl: `https://github.com/${repoSlug}/releases/latest`,
    zipName,
    setupName,
    zipSize: apiZipSize,
    notes,
    publishedAt,
    isGitRepo: fs.existsSync(path.join(rootDir, ".git")),
    routes,
    checkedAt: Date.now(),
  };
}

function downloadFileWithRedirects(urlStr, destPath, { routeId = "", onProgress = null, timeoutMs = 20000, maxHops = 6 } = {}) {
  return new Promise((resolve, reject) => {
    let aborted = false;
    let curReq = null;

    const fail = (err) => {
      if (aborted) return;
      aborted = true;
      if (curReq) { try { curReq.destroy(); } catch {} }
      reject(err);
    };

    const go = (targetUrl, hops) => {
      if (hops > maxHops) return fail(new Error("重定向次数过多"));
      let parsed;
      try { parsed = new URL(targetUrl); } catch (e) { return fail(e); }
      const mod = parsed.protocol === "http:" ? http : https;
      curReq = mod.request({
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: "GET",
        timeout: timeoutMs,
        headers: { "User-Agent": BROWSER_UA, "Accept": "*/*" },
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          go(nextUrl, hops + 1);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          return fail(new Error(`HTTP ${res.statusCode} (${parsed.hostname})`));
        }
        const total = Number(res.headers["content-length"] || 0);
        const ws = fs.createWriteStream(destPath);
        let received = 0;
        const t0 = Date.now();
        let lastEmit = 0;
        res.on("data", (chunk) => {
          received += chunk.length;
          const now = Date.now();
          if (onProgress && (now - lastEmit >= 160 || (total > 0 && received >= total))) {
            lastEmit = now;
            const elapsedSec = Math.max(0.05, (now - t0) / 1000);
            onProgress({
              phase: "downloading",
              route: routeId,
              received,
              total,
              percent: total > 0 ? Math.min(99, Math.round((received * 100) / total)) : 0,
              speedMBs: Number((received / (1024 * 1024) / elapsedSec).toFixed(2)),
            });
          }
        });
        res.on("error", (err) => { ws.destroy(); fail(err); });
        ws.on("error", (err) => fail(err));
        ws.on("finish", () => {
          if (!aborted) resolve({ received, total, route: routeId });
        });
        res.pipe(ws);
      });
      curReq.on("timeout", () => fail(new Error(`下载超时 (${parsed.hostname})`)));
      curReq.on("error", fail);
      curReq.end();
    };

    go(urlStr, 0);
  });
}

function isValidZipFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (st.size < 1024 * 1024) return false;
    const fd = fs.openSync(filePath, "r");
    const hdr = Buffer.alloc(4);
    fs.readSync(fd, hdr, 0, 4, 0);
    fs.closeSync(fd);
    return hdr[0] === 0x50 && hdr[1] === 0x4b && hdr[2] === 0x03 && hdr[3] === 0x04;
  } catch {
    return false;
  }
}

async function downloadAndApplyReleaseUpdate({
  rootDir = path.resolve(__dirname, ".."),
  repoSlug = DEFAULT_REPO_SLUG,
  tag,
  zipName = "",
  mode = "mirror", // "mirror" | "direct"
  onProgress = null,
  onWillRestart = null,
} = {}) {
  const cleanTag = String(tag || "").trim();
  if (!cleanTag) throw new Error("缺少目标版本标签 (tag)");
  const fileName = zipName || `JellyfishTuner-${cleanTag}-win64.zip`;
  const routes = buildDownloadRoutes(repoSlug, cleanTag, fileName, "JellyfishTuner-Setup.exe");
  const candidates = mode === "direct"
    ? [{ id: "github-direct", url: routes.zipDirect }, ...routes.zipMirrors]
    : [...routes.zipMirrors, { id: "github-direct", url: routes.zipDirect }];

  const updDir = path.join(rootDir, "data", "updates");
  fs.mkdirSync(updDir, { recursive: true });
  const partPath = path.join(updDir, `${fileName}.part`);
  const zipPath = path.join(updDir, fileName);

  const errors = [];
  let succeeded = null;
  for (const c of candidates) {
    try {
      if (onProgress) onProgress({ phase: "connecting", route: c.id, received: 0, total: 0, percent: 2, speedMBs: 0 });
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
      const dl = await downloadFileWithRedirects(c.url, partPath, { routeId: c.id, onProgress });
      if (!isValidZipFile(partPath)) {
        throw new Error(`校验失败：文件不是有效的安装包 ZIP (${dl.received} B)`);
      }
      if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
      fs.renameSync(partPath, zipPath);
      succeeded = { route: c.id, bytes: dl.received, zipPath };
      break;
    } catch (e) {
      errors.push(`${c.id}: ${e.message}`);
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
    }
  }

  if (!succeeded) {
    throw new Error(`所有下载线路均失败（可改用 Setup.exe 或手动下载）: ${errors.join(" | ")}`);
  }

  const applyScript = path.join(rootDir, "scripts", "apply_zip_update.ps1");
  if (!fs.existsSync(applyScript)) {
    throw new Error(`找不到自动覆盖脚本: ${applyScript}（安装包已保存至 ${succeeded.zipPath}）`);
  }

  if (onProgress) onProgress({ phase: "applying", route: succeeded.route, received: succeeded.bytes, total: succeeded.bytes, percent: 100, speedMBs: 0 });

  spawn("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
    "-File", applyScript,
    "-ZipPath", succeeded.zipPath,
    "-RootDir", rootDir,
    "-WaitPid", String(process.pid),
  ], { detached: true, stdio: "ignore", windowsHide: true }).unref();

  if (onWillRestart) onWillRestart();
  return { ok: true, restarting: true, route: succeeded.route, bytes: succeeded.bytes, tag: cleanTag };
}

function isAllowedExternalReleaseUrl(u) {
  return /^https:\/\/(github\.com|gh-proxy\.com|ghproxy\.net)\//i.test(String(u || "").trim());
}

module.exports = {
  DEFAULT_REPO_SLUG,
  normalizeVersion,
  compareSemver,
  extractTagFromLocation,
  parseExpandedAssetsHtml,
  buildDownloadRoutes,
  checkLatestRelease,
  downloadAndApplyReleaseUpdate,
  isAllowedExternalReleaseUrl,
  isValidZipFile,
};

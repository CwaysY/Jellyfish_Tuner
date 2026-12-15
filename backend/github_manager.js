// GitHub Authentication + VS Code-style Git Source Control + GitLens Graph Engine.
// Enforces real GitHub API verification (no unauthenticated bypass) and DPAPI-encrypted optional token storage.
"use strict";

const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

const DATA_DIR = path.resolve(__dirname, "../data");
const SESSION_FILE = path.join(DATA_DIR, "gh_session.dpapi");
const CRED_HELPER = path.resolve(__dirname, "git_cred_helper.js");
const GCM_EXE = "D:\\Git\\mingw64\\bin\\git-credential-manager.exe";
const COMMIT_HASH_RE = /^[0-9a-fA-F]{4,40}$/;
const HOST_BRANCH = "Host_Win";
const FIRMWARE_PROTECTED_BRANCHES = new Set(["chassis", "sim", "nav", "autoaim", "main", "master"]);
const CORE_PROTECTED_BRANCHES = new Set([...FIRMWARE_PROTECTED_BRANCHES, HOST_BRANCH]);

function execFileAsync(exe, args, { cwd = undefined, env = undefined, input = null, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || stdout || err.message || "").trim();
        const e = new Error(msg || `${path.basename(exe)} exited with error`);
        e.stdout = stdout;
        e.stderr = stderr;
        return reject(e);
      }
      resolve({ stdout: stdout || "", stderr: stderr || "" });
    });
    if (input !== null && child.stdin) {
      child.stdin.write(input);
      child.stdin.end();
    }
  });
}

function dpapiProtect(plainText) {
  const b64 = Buffer.from(plainText, "utf8").toString("base64");
  const ps = [
    "Add-Type -AssemblyName System.Security",
    `$raw = [Convert]::FromBase64String('${b64}')`,
    "$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Convert]::ToBase64String($enc)",
  ].join("; ");
  return execFileAsync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], { timeout: 8000 })
    .then((r) => r.stdout.trim());
}

function dpapiUnprotect(cipherB64) {
  const safe = cipherB64.trim();
  if (!/^[A-Za-z0-9+/=]+$/.test(safe)) throw new Error("Invalid DPAPI blob");
  const ps = [
    "Add-Type -AssemblyName System.Security",
    `$enc = [Convert]::FromBase64String('${safe}')`,
    "$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[System.Text.Encoding]::UTF8.GetString($raw)",
  ].join("; ");
  return execFileAsync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], { timeout: 8000 })
    .then((r) => r.stdout.trim());
}

function githubApiRequest(apiPath, token, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.github.com",
        path: apiPath,
        method: "GET",
        timeout: timeoutMs,
        headers: {
          "User-Agent": "Jellyfish-Tuner/1.0",
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { body += c; });
        res.on("end", () => {
          let parsed = null;
          try { parsed = body ? JSON.parse(body) : null; } catch {}
          if (res.statusCode >= 200 && res.statusCode < 300) {
            return resolve(parsed);
          }
          const msg = parsed?.message || `GitHub API HTTP ${res.statusCode}`;
          const err = new Error(msg);
          err.statusCode = res.statusCode;
          reject(err);
        });
      },
    );
    req.on("timeout", () => { req.destroy(new Error("GitHub API 请求超时")); });
    req.on("error", reject);
    req.end();
  });
}

function parseGithubRepoFromUrl(remoteUrl) {
  if (!remoteUrl) return null;
  const s = String(remoteUrl).trim();
  let m = /^https?:\/\/(?:[^@]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(s);
  if (m) return { owner: m[1], repo: m[2], fullName: `${m[1]}/${m[2]}` };
  m = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(s);
  if (m) return { owner: m[1], repo: m[2], fullName: `${m[1]}/${m[2]}` };
  m = /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(s);
  if (m) return { owner: m[1], repo: m[2], fullName: `${m[1]}/${m[2]}` };
  return null;
}

function parseRepoWebInfo(remoteUrl) {
  const s = String(remoteUrl || "").trim();
  let m = /^https?:\/\/(?:[^@]+@)?(github\.com|gitee\.com)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(s);
  if (!m) return null;
  const host = m[1].toLowerCase();
  const provider = host.includes("gitee") ? "gitee" : "github";
  return {
    provider,
    host,
    owner: m[2],
    repo: m[3],
    fullName: `${m[2]}/${m[3]}`,
    webUrl: `https://${host}/${m[2]}/${m[3]}`,
  };
}

/**
 * Compute pixel-exact per-row lane layout for GitLens-style SVG Commit Graph.
 * Every row produces self-contained topEdges (from previous row's outLanes -> node)
 * and bottomEdges (from node -> next row's inLanes).
 */
function computeCommitGraphLayout(commits) {
  let lanes = []; // active commit hashes continuing downward into next row
  const rows = [];
  let maxCols = 1;

  for (const c of commits) {
    const inLanes = [...lanes];
    const matching = [];
    for (let k = 0; k < inLanes.length; k++) {
      if (inLanes[k] === c.hash) matching.push(k);
    }

    let myLane;
    if (matching.length > 0) {
      myLane = matching[0];
    } else {
      const empty = inLanes.indexOf(null);
      myLane = empty >= 0 ? empty : inLanes.length;
    }

    const topEdges = [];
    for (let k = 0; k < inLanes.length; k++) {
      if (!inLanes[k]) continue;
      if (inLanes[k] === c.hash) {
        topEdges.push({ from: k, to: myLane, color: k % 6, isTarget: true });
      } else {
        topEdges.push({ from: k, to: k, color: k % 6, isTarget: false });
      }
    }

    // Prepare outLanes leaving row downwards
    const outLanes = inLanes.map((h) => (h === c.hash ? null : h));
    while (outLanes.length <= myLane) outLanes.push(null);

    const bottomEdges = [];
    // Pass-through lanes unaffected by this commit
    for (let k = 0; k < outLanes.length; k++) {
      if (outLanes[k]) {
        bottomEdges.push({ from: k, to: k, color: k % 6, isParent: false });
      }
    }

    const parents = c.parents || [];
    for (let pi = 0; pi < parents.length; pi++) {
      const pHash = parents[pi];
      const existing = outLanes.indexOf(pHash);
      if (existing >= 0) {
        bottomEdges.push({ from: myLane, to: existing, color: existing % 6, isParent: true });
      } else if (pi === 0 && outLanes[myLane] === null) {
        outLanes[myLane] = pHash;
        bottomEdges.push({ from: myLane, to: myLane, color: myLane % 6, isParent: true });
      } else {
        let slot = outLanes.indexOf(null);
        if (slot < 0) slot = outLanes.length;
        outLanes[slot] = pHash;
        bottomEdges.push({ from: myLane, to: slot, color: slot % 6, isParent: true });
      }
    }

    while (outLanes.length > 0 && outLanes[outLanes.length - 1] === null) {
      outLanes.pop();
    }

    const rowCols = Math.max(myLane + 1, inLanes.length, outLanes.length, 1);
    if (rowCols > maxCols) maxCols = rowCols;
    rows.push({
      ...c,
      lane: myLane,
      color: myLane % 6,
      topEdges,
      bottomEdges,
      cols: rowCols,
    });
    lanes = outLanes;
  }

  return { rows, maxCols };
}

class GitHubGitManager {
  constructor(getFirmwareDir, getHostDir = () => path.resolve(__dirname, "..")) {
    this.getFirmwareDir = getFirmwareDir;
    this.getHostDir = getHostDir;
    this.session = {
      loggedIn: false,
      user: null,
      token: null,
      authMethod: null,
      remember: false,
      lastVerifiedAt: 0,
    };
    this.lastRepoCache = null;
    this._lastDefaultBranch = null;
    this.cmdLogs = [];
    this._restoredAttempted = false;
  }

  _normalizeTarget(repoTarget) {
    return repoTarget === "host" ? "host" : "firmware";
  }

  _getRepoDir(repoTarget = "firmware") {
    return this._normalizeTarget(repoTarget) === "host" ? this.getHostDir() : this.getFirmwareDir();
  }

  _assertDecoupledBranch(repoTarget, branchName) {
    const t = this._normalizeTarget(repoTarget);
    const b = String(branchName || "").trim();
    if (!b) return;
    if (t === "host" && FIRMWARE_PROTECTED_BRANCHES.has(b)) {
      throw new Error(`解耦保护：上位机仓库禁止推送或切换到固件分支 '${b}'，请使用 '${HOST_BRANCH}' 分支。`);
    }
    if (t === "firmware" && b === HOST_BRANCH) {
      throw new Error(`解耦保护：固件仓库禁止推送或切换到上位机专属分支 '${HOST_BRANCH}'，请在右侧切换到【上位机仓库】操作。`);
    }
  }

  _pushCmdLog(cmdText, outText = "", isError = false) {
    this.cmdLogs.push({
      ts: Date.now(),
      cmd: cmdText,
      out: String(outText || "").slice(0, 2000),
      isError,
    });
    if (this.cmdLogs.length > 40) this.cmdLogs.shift();
  }

  async initRestoreIfSaved() {
    if (this._restoredAttempted) return;
    this._restoredAttempted = true;
    if (!fs.existsSync(SESSION_FILE)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
      if (!saved?.blob) return;
      const jsonStr = await dpapiUnprotect(saved.blob);
      const dec = JSON.parse(jsonStr);
      if (dec?.token) {
        await this.loginWithToken(dec.token, { remember: true, authMethod: dec.authMethod || "saved" });
      }
    } catch {
      // Fail-closed: corrupt/foreign DPAPI session stays logged out
      try { fs.unlinkSync(SESSION_FILE); } catch {}
    }
  }

  getAuthStatus() {
    const ws = this.getFirmwareDir();
    const hostDir = this.getHostDir();
    return {
      loggedIn: Boolean(this.session.loggedIn && this.session.user),
      user: this.session.user,
      authMethod: this.session.authMethod,
      remember: this.session.remember,
      lastVerifiedAt: this.session.lastVerifiedAt,
      workspaceDir: ws,
      hostDir,
      hostGitReady: Boolean(hostDir && fs.existsSync(path.join(hostDir, ".git"))),
      hostBranch: HOST_BRANCH,
      gcmAvailable: fs.existsSync(GCM_EXE),
      cmdLogs: this.cmdLogs.slice(-15),
    };
  }

  _requireAuth() {
    if (!this.session.loggedIn || !this.session.token || !this.session.user) {
      throw new Error("请先登录 GitHub 账号后再查看仓库信息或执行 Git 操作");
    }
  }

  _ensureRepoPath(repoTarget = "firmware") {
    const dir = this._getRepoDir(repoTarget);
    const label = this._normalizeTarget(repoTarget) === "host" ? "上位机目录" : "固件工作区目录";
    if (!dir || !fs.existsSync(dir) || !fs.existsSync(path.join(dir, ".git"))) {
      if (this._normalizeTarget(repoTarget) === "host") {
        throw new Error(`当前上位机目录是 ZIP 解压版本（没有 .git 目录），无法使用 Git 检查/下拉更新。请重新下载最新 Host_Win ZIP 覆盖替换，或按 README 使用 git clone 部署后再使用在线更新。目录: ${dir}`);
      }
      throw new Error(`${label}尚未初始化为 Git 仓库: ${dir}`);
    }
    return dir;
  }

  _gitEnv(useGitHubToken = true) {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
    if (useGitHubToken && this.session.token) {
      env.JFT_GH_TOKEN = this.session.token;
      env.JFT_GH_USERNAME = this.session.user?.login || "x-access-token";
    }
    return env;
  }

  _isLocalProxyConnectError(errMsg) {
    return /Failed to connect to .* via 127\.0\.0\.1|Proxy CONNECT|Could not resolve proxy|port \d+.*Could not connect/i.test(String(errMsg || ""));
  }

  _execGitOnce(finalArgs, { useCredHelper = false, timeout = 30000, clearProxyEnv = false } = {}) {
    const env = this._gitEnv(useCredHelper);
    if (clearProxyEnv) {
      delete env.HTTP_PROXY; delete env.HTTPS_PROXY; delete env.ALL_PROXY;
      delete env.http_proxy; delete env.https_proxy; delete env.all_proxy;
    }
    return execFileAsync("git", finalArgs, { env, timeout });
  }

  async _runGit(args, { repoTarget = "firmware", useCredHelper = false, timeout = 30000, logCmd = false } = {}) {
    const dir = this._ensureRepoPath(repoTarget);
    const tag = this._normalizeTarget(repoTarget) === "host" ? "[Host_Win]" : "[固件]";
    const helperPath = CRED_HELPER.replace(/\\/g, "/");
    const credArgs = useCredHelper && this.session.token ? ["-c", `credential.helper=!node "${helperPath}"`] : [];
    const finalArgs = ["-C", dir, "-c", "core.quotepath=false", ...credArgs, ...args];
    try {
      const res = await this._execGitOnce(finalArgs, { useCredHelper, timeout });
      if (logCmd) this._pushCmdLog(`${tag} git ${args.join(" ")}`, res.stdout || res.stderr || "OK", false);
      return res;
    } catch (e) {
      if (useCredHelper && this._isLocalProxyConnectError(e.message)) {
        const directArgs = [
          "-C", dir,
          "-c", "core.quotepath=false",
          "-c", "http.proxy=",
          "-c", "https.proxy=",
          "-c", "http.https://github.com/.proxy=",
          ...credArgs,
          ...args,
        ];
        try {
          const res = await this._execGitOnce(directArgs, { useCredHelper, timeout, clearProxyEnv: true });
          this._pushCmdLog(`${tag} git ${args.join(" ")} (已自动绕过不可达本地代理直连 GitHub)`, res.stdout || res.stderr || "OK", false);
          return res;
        } catch (e2) {
          if (logCmd) this._pushCmdLog(`${tag} git ${args.join(" ")}`, e2.message, true);
          throw e2;
        }
      }
      if (logCmd) this._pushCmdLog(`${tag} git ${args.join(" ")}`, e.message, true);
      throw e;
    }
  }

  async _persistIfWanted() {
    if (!this.session.remember || !this.session.token) {
      try { if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE); } catch {}
      return;
    }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const blob = await dpapiProtect(JSON.stringify({
      token: this.session.token,
      authMethod: this.session.authMethod,
    }));
    fs.writeFileSync(SESSION_FILE, JSON.stringify({ v: 1, savedAt: Date.now(), blob }, null, 2), "utf8");
  }

  async loginWithToken(token, { remember = true, authMethod = "pat" } = {}) {
    const clean = String(token || "").trim();
    if (!clean) throw new Error("请输入有效的 GitHub Token");
    const u = await githubApiRequest("/user", clean);
    this.session = {
      loggedIn: true,
      user: {
        login: u.login,
        name: u.name || u.login,
        id: u.id,
        avatarUrl: u.avatar_url,
        htmlUrl: u.html_url,
        publicRepos: u.public_repos,
        privateRepos: u.total_private_repos ?? null,
      },
      token: clean,
      authMethod,
      remember: Boolean(remember),
      lastVerifiedAt: Date.now(),
    };
    this.lastRepoCache = null;
    await this._persistIfWanted();
    return this.getAuthStatus();
  }

  async loginWithGcm({ browser = false, remember = true } = {}) {
    const gcmExe = fs.existsSync(GCM_EXE) ? GCM_EXE : "git-credential-manager";
    if (browser) {
      await execFileAsync(gcmExe, ["github", "login", "--browser", "--force"], { timeout: 180000 });
    }
    const res = await execFileAsync("git", ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      timeout: browser ? 15000 : 120000,
    });
    let pass = null;
    for (const ln of res.stdout.split(/\r?\n/)) {
      const m = /^password=(.+)$/.exec(ln.trim());
      if (m) { pass = m[1].trim(); break; }
    }
    if (!pass) {
      throw new Error("未从 Git Credential Manager 获取到 GitHub Token，请使用浏览器 OAuth 登录或输入 PAT。");
    }
    return this.loginWithToken(pass, {
      remember,
      authMethod: browser ? "github-oauth" : "git-credential-manager",
    });
  }

  async logout({ eraseSystemGcm = false } = {}) {
    const prevLogin = this.session.user?.login;
    this.session = {
      loggedIn: false,
      user: null,
      token: null,
      authMethod: null,
      remember: false,
      lastVerifiedAt: 0,
    };
    this.lastRepoCache = null;
    try { if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE); } catch {}
    if (eraseSystemGcm && prevLogin && fs.existsSync(GCM_EXE)) {
      await execFileAsync(GCM_EXE, ["github", "logout", prevLogin], { timeout: 10000 }).catch(() => {});
    }
    return this.getAuthStatus();
  }

  async getPreviewInfo() {
    // Unauthenticated preview only exposes local paths & configured remote name (zero commit/tree/GitHub data!)
    const ws = this.getFirmwareDir();
    const hostDir = this.getHostDir();
    let originUrl = "";
    try {
      const r = await execFileAsync("git", ["-C", ws, "remote", "get-url", "origin"], { timeout: 4000 });
      originUrl = r.stdout.trim();
    } catch {}
    const gh = parseGithubRepoFromUrl(originUrl);
    const repoWeb = parseRepoWebInfo(originUrl);
    return {
      workspaceDir: ws,
      hostDir,
      hostGitReady: Boolean(hostDir && fs.existsSync(path.join(hostDir, ".git"))),
      hostBranch: HOST_BRANCH,
      originUrl,
      githubRepoFullName: gh ? gh.fullName : null,
      repoWebUrl: repoWeb ? repoWeb.webUrl : null,
      repoProvider: repoWeb ? repoWeb.provider : null,
    };
  }

  async getOverview({ repoTarget = "firmware", forceGithubRefresh = false } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    const repoDir = this._ensureRepoPath(target);

    // 1. Remotes
    const { stdout: remOut } = await this._runGit(["remote", "-v"], { repoTarget: target });
    const remotesMap = new Map();
    for (const ln of remOut.split(/\r?\n/)) {
      const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(ln.trim());
      if (!m) continue;
      if (!remotesMap.has(m[1])) remotesMap.set(m[1], { name: m[1], fetchUrl: "", pushUrl: "" });
      const entry = remotesMap.get(m[1]);
      if (m[3] === "fetch") entry.fetchUrl = m[2];
      else entry.pushUrl = m[2];
      entry.github = parseGithubRepoFromUrl(entry.fetchUrl || entry.pushUrl);
    }
    for (const entry of remotesMap.values()) {
      entry.repo = parseRepoWebInfo(entry.fetchUrl || entry.pushUrl);
      entry.webUrl = entry.repo ? entry.repo.webUrl : "";
    }
    const remotes = [...remotesMap.values()];

    // 2. Branch, upstream, ahead/behind
    const branch = (await this._runGit(["rev-parse", "--abbrev-ref", "HEAD"], { repoTarget: target })).stdout.trim();
    let headHash = "";
    try { headHash = (await this._runGit(["rev-parse", "--short", "HEAD"], { repoTarget: target })).stdout.trim(); } catch {}
    let upstream = null;
    let ahead = 0, behind = 0;
    try {
      upstream = (await this._runGit(["rev-parse", "--abbrev-ref", "@{u}"], { repoTarget: target })).stdout.trim();
      const lr = (await this._runGit(["rev-list", "--left-right", "--count", `HEAD...${upstream}`], { repoTarget: target })).stdout.trim();
      const parts = lr.split(/\s+/);
      ahead = Number(parts[0] || 0);
      behind = Number(parts[1] || 0);
    } catch {}

    // 3. Branches list + unique commit counts (for safe empty-branch deletion indicator)
    const { stdout: refOut } = await this._runGit([
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)\t%(refname)\t%(objectname:short)\t%(upstream:short)\t%(subject)",
      "refs/heads",
      "refs/remotes",
    ], { repoTarget: target });
    const localBranches = [];
    const remoteBranches = [];
    const allSurvivingPool = [];
    for (const ln of refOut.split(/\r?\n/)) {
      if (!ln.trim()) continue;
      const [name, fullRef, sha, up, subj] = ln.split("\t");
      if (fullRef.startsWith("refs/heads/")) {
        allSurvivingPool.push(fullRef);
        localBranches.push({ name, fullRef, sha, upstream: up || null, current: name === branch, subject: subj || "" });
      } else if (fullRef.startsWith("refs/remotes/") && !name.endsWith("/HEAD")) {
        allSurvivingPool.push(fullRef);
        remoteBranches.push({ name, fullRef, sha, subject: subj || "" });
      }
    }
    const defaultBr = this.lastRepoCache?.defaultBranch || this._lastDefaultBranch || null;
    const annotateEmptiness = async (bName, isCurrent) => {
      const otherRefs = allSurvivingPool.filter((r) => r !== `refs/heads/${bName}` && r !== `refs/remotes/origin/${bName}`);
      const isProtected = CORE_PROTECTED_BRANCHES.has(bName) || (defaultBr ? bName === defaultBr : false);
      let uniqueCommits = -1;
      if (otherRefs.length > 0) {
        try {
          let cnt = 0;
          if (allSurvivingPool.includes(`refs/heads/${bName}`)) {
            cnt = Math.max(cnt, Number((await this._runGit(["rev-list", "--count", `refs/heads/${bName}`, "--not", ...otherRefs], { repoTarget: target })).stdout.trim()));
          }
          if (allSurvivingPool.includes(`refs/remotes/origin/${bName}`)) {
            cnt = Math.max(cnt, Number((await this._runGit(["rev-list", "--count", `refs/remotes/origin/${bName}`, "--not", ...otherRefs], { repoTarget: target })).stdout.trim()));
          }
          uniqueCommits = cnt;
        } catch {
          uniqueCommits = -1;
        }
      }
      return {
        protected: isProtected,
        uniqueCommits,
        empty: Boolean(!isCurrent && !isProtected && uniqueCommits === 0),
      };
    };
    for (const b of localBranches) {
      Object.assign(b, await annotateEmptiness(b.name, b.current));
    }
    for (const b of remoteBranches) {
      const shortName = b.name.replace(/^[^/]+\//, "");
      Object.assign(b, await annotateEmptiness(shortName, shortName === branch));
    }

    // 4. Working tree status (--porcelain=v1)
    const { stdout: stOut } = await this._runGit(["status", "--porcelain=v1", "-uall"], { repoTarget: target });
    const staged = [];
    const unstaged = [];
    const untracked = [];
    for (const ln of stOut.split(/\r?\n/)) {
      if (!ln || ln.length < 4) continue;
      const x = ln[0];
      const y = ln[1];
      let filePath = ln.slice(3);
      let origPath = null;
      if (filePath.includes(" -> ")) {
        const parts = filePath.split(" -> ");
        origPath = parts[0];
        filePath = parts[1];
      }
      if (x === "?" && y === "?") {
        untracked.push({ path: filePath, code: "U" });
      } else {
        if (x !== " " && x !== "?") staged.push({ path: filePath, origPath, code: x });
        if (y !== " " && y !== "?") unstaged.push({ path: filePath, code: y });
      }
    }

    // 5. Stashes
    let stashes = [];
    try {
      const { stdout: stashOut } = await this._runGit(["stash", "list", "--format=%gd\t%cr\t%gs"], { repoTarget: target });
      stashes = stashOut.split(/\r?\n/).filter(Boolean).map((ln, idx) => {
        const [ref, rel, msg] = ln.split("\t");
        return { index: idx, ref, relTime: rel, message: msg };
      });
    } catch {}

    // 6. GitHub remote API metadata (CwaysY/Jellyfish or whichever GitHub remote origin points to)
    const ghRemote = remotes.find((r) => r.name === "origin" && r.github) || remotes.find((r) => r.github);
    let githubInfo =
      this.lastRepoCache &&
      this.lastRepoCache.fullName === ghRemote?.github?.fullName &&
      this.lastRepoCache.repoTarget === target &&
      this.lastRepoCache.branch === branch
        ? this.lastRepoCache
        : null;
    let githubError = null;
    if (ghRemote && (forceGithubRefresh || !githubInfo || Date.now() - githubInfo.fetchedAt > 60000)) {
      try {
        const { owner, repo } = ghRemote.github;
        const [repoData, branchesData, pullsData, remoteCommits] = await Promise.all([
          githubApiRequest(`/repos/${owner}/${repo}`, this.session.token),
          githubApiRequest(`/repos/${owner}/${repo}/branches?per_page=30`, this.session.token).catch(() => []),
          githubApiRequest(`/repos/${owner}/${repo}/pulls?state=open&per_page=10`, this.session.token).catch(() => []),
          githubApiRequest(`/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=8`, this.session.token).catch(() => []),
        ]);
        githubInfo = {
          fetchedAt: Date.now(),
          repoTarget: target,
          branch,
          fullName: repoData.full_name,
          description: repoData.description || "暂无仓库简介",
          private: Boolean(repoData.private),
          visibility: repoData.visibility || (repoData.private ? "private" : "public"),
          defaultBranch: repoData.default_branch,
          stars: repoData.stargazers_count,
          forks: repoData.forks_count,
          openIssues: repoData.open_issues_count,
          pushedAt: repoData.pushed_at,
          updatedAt: repoData.updated_at,
          htmlUrl: repoData.html_url,
          language: repoData.language || "C",
          remoteBranches: Array.isArray(branchesData) ? branchesData.map((b) => ({ name: b.name, sha: b.commit?.sha?.slice(0, 7) || "", protected: Boolean(b.protected) })) : [],
          openPulls: Array.isArray(pullsData) ? pullsData.map((p) => ({ number: p.number, title: p.title, user: p.user?.login, url: p.html_url, head: p.head?.ref, base: p.base?.ref })) : [],
          remoteCommits: Array.isArray(remoteCommits) ? remoteCommits.map((c) => ({
            sha: c.sha?.slice(0, 7),
            message: (c.commit?.message || "").split(/\r?\n/)[0],
            author: c.commit?.author?.name || c.author?.login || "",
            date: c.commit?.author?.date || "",
            url: c.html_url,
          })) : [],
        };
        this._lastDefaultBranch = repoData.default_branch || null;
        this.lastRepoCache = githubInfo;
      } catch (e) {
        githubError = e.message;
      }
    }

    return {
      repoTarget: target,
      repoDir,
      hostBranch: HOST_BRANCH,
      branch,
      headHash,
      upstream,
      ahead,
      behind,
      remotes,
      localBranches,
      remoteBranches,
      staged,
      unstaged,
      untracked,
      stashes,
      githubInfo,
      githubError,
      cmdLogs: this.cmdLogs.slice(-15),
    };
  }

  async getCommitGraph({ repoTarget = "firmware", allBranches = true, branch = "HEAD", limit = 70, search = "" } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    this._ensureRepoPath(target);
    const safeLimit = Math.max(10, Math.min(200, Number(limit) || 70));
    const branchArg = target === "host"
      ? (allBranches ? ["--branches"] : [String(branch || "HEAD")])
      : (allBranches ? ["--all"] : [String(branch || "HEAD")]);
    const args = [
      "log",
      ...branchArg,
      "--topo-order",
      "-n", String(safeLimit),
      "--date=format:%Y-%m-%d %H:%M",
      "--pretty=format:%H\x1f%h\x1f%P\x1f%D\x1f%an\x1f%ae\x1f%ar\x1f%ad\x1f%s",
    ];
    if (search && String(search).trim()) {
      args.push(`--grep=${String(search).trim()}`, "-i");
    }
    const { stdout } = await this._runGit(args, { repoTarget: target });
    const commits = [];
    for (const ln of stdout.split(/\r?\n/)) {
      if (!ln.trim()) continue;
      const parts = ln.split("\x1f");
      if (parts.length < 9) continue;
      const [hash, shortHash, parentsStr, refsStr, author, email, relTime, dateStr, ...subjRest] = parts;
      const refs = refsStr
        ? refsStr.split(",").map((s) => s.trim()).filter(Boolean).map((r) => {
            if (r.startsWith("HEAD -> ")) return { kind: "head", label: r };
            if (r.startsWith("tag: ")) return { kind: "tag", label: r.slice(5) };
            if (r.includes("/")) return { kind: "remote", label: r };
            return { kind: "branch", label: r };
          })
        : [];
      commits.push({
        hash,
        shortHash,
        parents: parentsStr ? parentsStr.split(/\s+/).filter(Boolean) : [],
        refs,
        author,
        email,
        relTime,
        dateStr,
        subject: subjRest.join("\x1f"),
      });
    }
    return computeCommitGraphLayout(commits);
  }

  async getCommitDetail(hash, repoTarget = "firmware") {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    this._ensureRepoPath(target);
    const h = String(hash || "").trim();
    if (!COMMIT_HASH_RE.test(h)) throw new Error("非法 Commit SHA");
    const { stdout: metaOut } = await this._runGit([
      "show", "--no-patch", "--date=format:%Y-%m-%d %H:%M:%S",
      "--format=%H\x1f%h\x1f%P\x1f%an\x1f%ae\x1f%ad\x1f%D\x1f%B", h,
    ], { repoTarget: target });
    const p = metaOut.split("\x1f");
    const { stdout: numstat } = await this._runGit(["show", "--numstat", "--format=", h], { repoTarget: target });
    const files = numstat.split(/\r?\n/).filter(Boolean).map((ln) => {
      const [add, del, file] = ln.split("\t");
      return { add, del, file };
    });
    const { stdout: patch } = await this._runGit(["show", "--format=", "--patch", "--unified=3", h], { repoTarget: target });
    return {
      hash: p[0],
      shortHash: p[1],
      parents: p[2] ? p[2].split(/\s+/).filter(Boolean) : [],
      author: p[3],
      email: p[4],
      date: p[5],
      refs: p[6],
      fullMessage: (p.slice(7).join("\x1f") || "").trim(),
      files,
      patch: patch.slice(0, 120000),
      truncated: patch.length > 120000,
    };
  }

  async getWorkingDiff({ repoTarget = "firmware", filePath, staged = false, untracked = false } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    const ws = this._ensureRepoPath(target);
    const rel = String(filePath || "").trim();
    if (!rel) throw new Error("文件路径为空");
    if (untracked) {
      const full = path.resolve(ws, rel);
      const wsResolved = path.resolve(ws);
      if (!full.startsWith(wsResolved + path.sep)) throw new Error("非法路径越界");
      const stat = fs.statSync(full);
      if (stat.isDirectory()) return { filePath: rel, diff: "[目录]" };
      if (stat.size > 150000) return { filePath: rel, diff: `[新文件较大: ${(stat.size / 1024).toFixed(1)} KB，省略全文预览]` };
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) return { filePath: rel, diff: `[二进制文件: ${stat.size} 字节]` };
      const lines = buf.toString("utf8").split(/\r?\n/).slice(0, 400).map((l) => `+${l}`);
      return { filePath: rel, diff: `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n` + lines.join("\n") };
    }
    const args = ["diff", "--unified=3", ...(staged ? ["--cached"] : []), "--", rel];
    const { stdout } = await this._runGit(args, { repoTarget: target });
    return { filePath: rel, staged, diff: stdout.slice(0, 120000) || "(无差异)" };
  }

  async stageFiles({ repoTarget = "firmware", files = null, all = false } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    if (all || !Array.isArray(files) || !files.length) {
      await this._runGit(["add", "-A"], { repoTarget: target, logCmd: true });
    } else {
      await this._runGit(["add", "--", ...files.map(String)], { repoTarget: target, logCmd: true });
    }
    return { ok: true };
  }

  async unstageFiles({ repoTarget = "firmware", files = null, all = false } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    if (all || !Array.isArray(files) || !files.length) {
      await this._runGit(["reset", "HEAD"], { repoTarget: target, logCmd: true });
    } else {
      await this._runGit(["reset", "HEAD", "--", ...files.map(String)], { repoTarget: target, logCmd: true });
    }
    return { ok: true };
  }

  async discardFile({ repoTarget = "firmware", filePath, untracked = false } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    const rel = String(filePath || "").trim();
    if (!rel) throw new Error("文件路径为空");
    if (untracked) {
      await this._runGit(["clean", "-f", "--", rel], { repoTarget: target, logCmd: true });
    } else {
      await this._runGit(["checkout", "--", rel], { repoTarget: target, logCmd: true });
    }
    return { ok: true };
  }

  async commit({ repoTarget = "firmware", message, stageAll = false, amend = false } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    const msg = String(message || "").trim();
    if (!msg) throw new Error("请输入 Commit 提交信息后再提交");
    if (stageAll) {
      await this._runGit(["add", "-A"], { repoTarget: target, logCmd: true });
    }
    const args = ["commit", ...(amend ? ["--amend"] : []), "-m", msg];
    const res = await this._runGit(args, { repoTarget: target, logCmd: true });
    return { ok: true, output: res.stdout || res.stderr };
  }

  async fetch({ repoTarget = "firmware", remote = "origin", prune = true } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    const rem = String(remote || "origin").trim();
    const args = target === "host"
      ? ["fetch", rem, HOST_BRANCH, ...(prune ? ["--prune"] : [])]
      : ["fetch", rem, ...(prune ? ["--prune"] : [])];
    const res = await this._runGit(args, { repoTarget: target, useCredHelper: rem === "origin" || rem === "github", timeout: 45000, logCmd: true });
    this.lastRepoCache = null;
    return { ok: true, output: res.stdout || res.stderr || "Fetch 完成" };
  }

  async pull({ repoTarget = "firmware", remote = null, branch = null, rebase = false } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    const curBranch = (await this._runGit(["rev-parse", "--abbrev-ref", "HEAD"], { repoTarget: target })).stdout.trim();
    const effBranch = branch || (target === "host" ? HOST_BRANCH : null);
    this._assertDecoupledBranch(target, effBranch || curBranch);
    const args = ["pull", ...(rebase ? ["--rebase"] : [])];
    if (target === "host") {
      args.push(remote || "origin", effBranch || HOST_BRANCH);
    } else {
      if (remote) args.push(String(remote));
      if (branch) args.push(String(branch));
    }
    const useCred = !remote || remote === "origin";
    const res = await this._runGit(args, { repoTarget: target, useCredHelper: useCred, timeout: 60000, logCmd: true });
    this.lastRepoCache = null;
    return { ok: true, output: res.stdout || res.stderr || "Pull 完成" };
  }

  async push({ repoTarget = "firmware", remote = "origin", branch = null, setUpstream = false } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    const rem = String(remote || "origin").trim();
    const curBranch = (await this._runGit(["rev-parse", "--abbrev-ref", "HEAD"], { repoTarget: target })).stdout.trim();
    const pushBranch = branch || curBranch;
    this._assertDecoupledBranch(target, pushBranch);
    let needSetUpstream = Boolean(setUpstream);
    if (!needSetUpstream && rem === "origin") {
      try {
        await this._runGit(["rev-parse", "--abbrev-ref", `${pushBranch}@{u}`], { repoTarget: target });
      } catch {
        needSetUpstream = true;
      }
    }
    const args = ["push", ...(needSetUpstream ? ["-u"] : []), rem, pushBranch];
    const res = await this._runGit(args, { repoTarget: target, useCredHelper: rem === "origin", timeout: 60000, logCmd: true });
    this.lastRepoCache = null;
    return { ok: true, output: res.stdout || res.stderr || "Push 完成" };
  }

  async checkout({ repoTarget = "firmware", branch, create = false, startPoint = null, syncRemote = true } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    const requestedRef = String(branch || "").trim();
    let br = requestedRef;
    if (!br) throw new Error("分支名不能为空");
    if (br.startsWith("origin/")) br = br.slice(7);
    this._assertDecoupledBranch(target, br);
    await this._runGit(["check-ref-format", "--branch", br], { repoTarget: target });

    if (!create) {
      let hasLocal = false;
      try {
        await this._runGit(["show-ref", "--verify", "--quiet", `refs/heads/${br}`], { repoTarget: target });
        hasLocal = true;
      } catch {}
      let hasOriginRef = false;
      if (!hasLocal) {
        try {
          await this._runGit(["show-ref", "--verify", "--quiet", `refs/remotes/origin/${br}`], { repoTarget: target });
          hasOriginRef = true;
        } catch {}
      }
      let res;
      if (!hasLocal && requestedRef.startsWith("origin/") && hasOriginRef) {
        res = await this._runGit(["checkout", "-b", br, "--track", requestedRef], { repoTarget: target, logCmd: true });
      } else if (!hasLocal && hasOriginRef) {
        res = await this._runGit(["checkout", "-b", br, "--track", `origin/${br}`], { repoTarget: target, logCmd: true });
      } else {
        res = await this._runGit(["checkout", br], { repoTarget: target, logCmd: true });
      }
      this.lastRepoCache = null;
      return { ok: true, branch: br, output: res.stdout || res.stderr || `已切换到 ${br}` };
    }

    // Creating a new branch: verify not duplicate locally or on origin, then create + push to origin synchronously
    try {
      await this._runGit(["show-ref", "--verify", "--quiet", `refs/heads/${br}`], { repoTarget: target });
      throw new Error(`本地已存在分支 '${br}'，请直接切换或更换新分支名`);
    } catch (e) {
      if (/本地已存在分支/.test(e.message)) throw e;
    }

    const remListOut = (await this._runGit(["remote"], { repoTarget: target })).stdout.trim();
    const hasOrigin = remListOut.split(/\r?\n/).map((s) => s.trim()).includes("origin");
    if (syncRemote && hasOrigin) {
      const lsOut = await this._runGit(["ls-remote", "--heads", "origin", `refs/heads/${br}`], { repoTarget: target, useCredHelper: true, timeout: 20000 });
      if (lsOut.stdout.trim()) {
        throw new Error(`GitHub 远端 origin 已存在同名分支 '${br}'，请直接 Fetch 后切换该分支或更换名称`);
      }
    }

    const args = ["checkout", "-b", br, ...(startPoint ? [String(startPoint)] : [])];
    const res = await this._runGit(args, { repoTarget: target, logCmd: true });

    let remoteSynced = false;
    let remoteError = null;
    if (syncRemote && hasOrigin) {
      try {
        await this._runGit(["push", "-u", "origin", br], { repoTarget: target, useCredHelper: true, timeout: 60000, logCmd: true });
        remoteSynced = true;
        this.lastRepoCache = null;
      } catch (e) {
        remoteError = e.message;
      }
    }

    return {
      ok: true,
      branch: br,
      remoteSynced,
      remoteError,
      output: remoteSynced
        ? `新分支 '${br}' 已在本地及远端 origin/${br} 同步创建并切换`
        : (res.stdout || res.stderr || `本地分支 '${br}' 已创建`),
    };
  }

  async deleteBranch({ repoTarget = "firmware", branch, deleteRemote = true } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    let br = String(branch || "").trim();
    if (br.startsWith("origin/")) br = br.slice(7);
    if (!br) throw new Error("请指定要删除的分支名称");
    this._assertDecoupledBranch(target, br);
    await this._runGit(["check-ref-format", "--branch", br], { repoTarget: target });

    const curBranch = (await this._runGit(["rev-parse", "--abbrev-ref", "HEAD"], { repoTarget: target })).stdout.trim();
    if (br === curBranch) {
      throw new Error(`禁止删除当前正检出的分支 '${br}'，请先切换到其他分支后再删除`);
    }
    const defaultBr = this.lastRepoCache?.defaultBranch || this._lastDefaultBranch || null;
    if (CORE_PROTECTED_BRANCHES.has(br) || (defaultBr && br === defaultBr)) {
      throw new Error(`受保护的核心分支 '${br}' 不允许删除`);
    }

    const remListOut = (await this._runGit(["remote"], { repoTarget: target })).stdout.trim();
    const hasOrigin = remListOut.split(/\r?\n/).map((s) => s.trim()).includes("origin");
    let remoteHasBranch = false;
    if (hasOrigin) {
      const lsOut = await this._runGit(["ls-remote", "--heads", "origin", `refs/heads/${br}`], { repoTarget: target, useCredHelper: true, timeout: 20000 });
      remoteHasBranch = Boolean(lsOut.stdout.trim());
      if (remoteHasBranch) {
        await this._runGit(["fetch", "origin", `+refs/heads/${br}:refs/remotes/origin/${br}`, "--no-tags"], { repoTarget: target, useCredHelper: true, timeout: 30000 });
      }
    }

    const { stdout: allRefsOut } = await this._runGit(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"], { repoTarget: target });
    const allRefs = allRefsOut.split(/\r?\n/).map((s) => s.trim()).filter((r) => r && !r.endsWith("/HEAD"));
    const localRef = `refs/heads/${br}`;
    const remoteRef = `refs/remotes/origin/${br}`;
    const hasLocal = allRefs.includes(localRef);
    const hasTrackingRemote = allRefs.includes(remoteRef);
    if (!hasLocal && !remoteHasBranch) {
      throw new Error(`分支 '${br}' 在本地和远端 origin 均不存在`);
    }

    const survivingRefs = allRefs.filter((r) => r !== localRef && r !== remoteRef);
    if (survivingRefs.length === 0) {
      throw new Error(`禁止删除非空/唯一分支 '${br}'：仓库中不存在其他可保留分支`);
    }

    if (hasLocal) {
      const localUnique = Number((await this._runGit(["rev-list", "--count", localRef, "--not", ...survivingRefs], { repoTarget: target })).stdout.trim());
      if (localUnique > 0) {
        throw new Error(`禁止删除非空分支 '${br}'：本地存在 ${localUnique} 个未合并的独有提交`);
      }
      const localTip = (await this._runGit(["rev-parse", localRef], { repoTarget: target })).stdout.trim();
      const containingOut = (await this._runGit(["for-each-ref", "--contains", localTip, "--format=%(refname)", "refs/heads", "refs/remotes"], { repoTarget: target })).stdout;
      const containingOther = containingOut.split(/\r?\n/).map((s) => s.trim()).some((r) => survivingRefs.includes(r));
      if (!containingOther) {
        throw new Error(`禁止删除非空分支 '${br}'：其指向提交未完整包含在任何其他分支中`);
      }
    }

    if (hasTrackingRemote) {
      const remoteUnique = Number((await this._runGit(["rev-list", "--count", remoteRef, "--not", ...survivingRefs], { repoTarget: target })).stdout.trim());
      if (remoteUnique > 0) {
        throw new Error(`禁止删除非空分支 '${br}'：远端 origin/${br} 存在 ${remoteUnique} 个未合并的独有提交`);
      }
      const remoteTip = (await this._runGit(["rev-parse", remoteRef], { repoTarget: target })).stdout.trim();
      const containingOut = (await this._runGit(["for-each-ref", "--contains", remoteTip, "--format=%(refname)", "refs/heads", "refs/remotes"], { repoTarget: target })).stdout;
      const containingOther = containingOut.split(/\r?\n/).map((s) => s.trim()).some((r) => survivingRefs.includes(r));
      if (!containingOther) {
        throw new Error(`禁止删除非空分支 '${br}'：远端提交未完整包含在任何其他分支中`);
      }
    }

    let deletedRemote = false;
    if (remoteHasBranch && deleteRemote) {
      await this._runGit(["push", "origin", "--delete", br], { repoTarget: target, useCredHelper: true, timeout: 45000, logCmd: true });
      await this._runGit(["branch", "-dr", `origin/${br}`], { repoTarget: target }).catch(() => {});
      deletedRemote = true;
    }

    if (hasLocal) {
      try {
        await this._runGit(["branch", "-d", br], { repoTarget: target, logCmd: true });
      } catch (e) {
        if (/not fully merged/i.test(e.message)) {
          await this._runGit(["branch", "-D", br], { repoTarget: target, logCmd: true });
        } else {
          throw e;
        }
      }
    }
    this.lastRepoCache = null;

    return {
      ok: true,
      branch: br,
      deletedLocal: hasLocal,
      deletedRemote,
      output: deletedRemote ? `已删除空分支 '${br}'（本地 + 远端 origin）` : `已删除本地空分支 '${br}'`,
    };
  }

  async stash({ repoTarget = "firmware", action = "push", message = "", index = 0 } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    let args;
    if (action === "push") {
      args = ["stash", "push", "-u", ...(message ? ["-m", String(message)] : [])];
    } else if (action === "pop") {
      args = ["stash", "pop", `stash@{${Number(index) || 0}}`];
    } else if (action === "apply") {
      args = ["stash", "apply", `stash@{${Number(index) || 0}}`];
    } else if (action === "drop") {
      args = ["stash", "drop", `stash@{${Number(index) || 0}}`];
    } else {
      throw new Error(`未知 stash 操作: ${action}`);
    }
    const res = await this._runGit(args, { repoTarget: target, logCmd: true });
    return { ok: true, output: res.stdout || res.stderr || "Stash 完成" };
  }

  async checkBranchUpdate({ repoTarget = "firmware", branch = null } = {}) {
    this._requireAuth();
    const target = this._normalizeTarget(repoTarget);
    const repoDir = this._ensureRepoPath(target);
    const curBranch = (await this._runGit(["rev-parse", "--abbrev-ref", "HEAD"], { repoTarget: target })).stdout.trim();
    let targetBranch = branch ? String(branch).trim() : curBranch;
    if (targetBranch.startsWith("origin/")) targetBranch = targetBranch.slice(7);
    if (!targetBranch || targetBranch === "HEAD") {
      throw new Error("当前处于游离 HEAD 状态，请先切换到具体分支后再检查更新");
    }
    this._assertDecoupledBranch(target, targetBranch);

    const localRef = targetBranch === curBranch ? "HEAD" : `refs/heads/${targetBranch}`;
    const headHash = (await this._runGit(["rev-parse", "--short", localRef], { repoTarget: target })).stdout.trim();
    const st = (await this._runGit(["status", "--porcelain=v1", "-uall"], { repoTarget: target })).stdout.trim();
    const dirtyCount = st ? st.split(/\r?\n/).filter(Boolean).length : 0;

    const remotesOut = (await this._runGit(["remote"], { repoTarget: target })).stdout;
    const remoteList = remotesOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const hasOrigin = remoteList.includes("origin");
    let upstream = null;
    try {
      upstream = (await this._runGit(["rev-parse", "--abbrev-ref", `${targetBranch}@{u}`], { repoTarget: target })).stdout.trim();
    } catch {}

    let checkRemote = "origin";
    let checkRemoteBranch = targetBranch;
    let remoteRef = `origin/${targetBranch}`;
    if (upstream && upstream.startsWith("origin/")) {
      checkRemote = "origin";
      checkRemoteBranch = upstream.slice("origin/".length);
      remoteRef = upstream;
    } else if (hasOrigin) {
      checkRemote = "origin";
      checkRemoteBranch = targetBranch;
      remoteRef = `origin/${targetBranch}`;
    } else if (upstream && upstream.includes("/")) {
      const idx = upstream.indexOf("/");
      checkRemote = upstream.slice(0, idx);
      checkRemoteBranch = upstream.slice(idx + 1);
      remoteRef = upstream;
    } else if (remoteList.length > 0) {
      checkRemote = remoteList[0];
      checkRemoteBranch = targetBranch;
      remoteRef = `${checkRemote}/${targetBranch}`;
    }

    let remoteExists = true;
    let ahead = 0, behind = 0, remoteHead = null, latestRemoteSubject = "";
    try {
      await this._runGit(["fetch", checkRemote, checkRemoteBranch, "--prune"], {
        repoTarget: target,
        useCredHelper: checkRemote === "origin" || checkRemote === "github",
        timeout: 45000,
        logCmd: true,
      });
      const lr = (await this._runGit(["rev-list", "--left-right", "--count", `${localRef}...${remoteRef}`], { repoTarget: target })).stdout.trim();
      const parts = lr.split(/\s+/);
      ahead = Number(parts[0] || 0);
      behind = Number(parts[1] || 0);
      remoteHead = (await this._runGit(["rev-parse", "--short", remoteRef], { repoTarget: target })).stdout.trim();
      latestRemoteSubject = (await this._runGit(["log", "-1", "--format=%s", remoteRef], { repoTarget: target })).stdout.trim();
    } catch (e) {
      if (/couldn't find remote ref|no such ref|unknown revision|bad revision/i.test(e.message)) {
        remoteExists = false;
      } else {
        throw e;
      }
    }
    this.lastRepoCache = null;
    return {
      repoTarget: target,
      repoDir,
      branch: targetBranch,
      curBranch,
      hostBranch: HOST_BRANCH,
      remote: checkRemote,
      remoteRef,
      headHash,
      dirtyCount,
      remoteExists,
      ahead,
      behind,
      remoteHead,
      latestRemoteSubject,
    };
  }

  async checkHostUpdate() {
    const res = await this.checkBranchUpdate({ repoTarget: "host", branch: HOST_BRANCH });
    return { ...res, hostDir: res.repoDir };
  }

  async pullHostUpdateAndPrepareRestart({ autoStash = false, onWillRestart = null } = {}) {
    this._requireAuth();
    const hostDir = this._ensureRepoPath("host");
    const curBranch = (await this._runGit(["rev-parse", "--abbrev-ref", "HEAD"], { repoTarget: "host" })).stdout.trim();
    if (curBranch !== HOST_BRANCH) {
      await this._runGit(["checkout", HOST_BRANCH], { repoTarget: "host", logCmd: true });
    }

    const stOut = (await this._runGit(["status", "--porcelain=v1", "-uall"], { repoTarget: "host" })).stdout.trim();
    let stashed = false;
    if (stOut) {
      if (!autoStash) {
        throw new Error(`上位机目录 (${HOST_BRANCH}) 存在未提交本地修改，请先提交/暂存，或勾选“拉取前自动 Stash”后再更新。`);
      }
      await this._runGit(["stash", "push", "-u", "-m", "auto-stash before Host_Win update"], { repoTarget: "host", logCmd: true });
      stashed = true;
    }

    const hashFile = (rel) => {
      const p = path.join(hostDir, rel);
      return fs.existsSync(p) ? crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex") : "";
    };
    const prevHead = (await this._runGit(["rev-parse", "HEAD"], { repoTarget: "host" })).stdout.trim();
    const prevLauncherHash = hashFile("bin/launcher.cs");
    const prevBridgeHash = hashFile("bin/serial_bridge.cs");

    try {
      await this._runGit(["fetch", "origin", HOST_BRANCH, "--prune"], { repoTarget: "host", useCredHelper: true, timeout: 45000, logCmd: true });
      await this._runGit(["merge", "--ff-only", `origin/${HOST_BRANCH}`], { repoTarget: "host", timeout: 45000, logCmd: true });
    } catch (err) {
      if (stashed) await this._runGit(["stash", "pop"], { repoTarget: "host", logCmd: true }).catch(() => {});
      throw err;
    }

    if (stashed) {
      await this._runGit(["stash", "pop"], { repoTarget: "host", logCmd: true }).catch((e) => {
        this._pushCmdLog("[Host_Win] stash pop 警告", e.message, true);
      });
    }

    const afterHead = (await this._runGit(["rev-parse", "HEAD"], { repoTarget: "host" })).stdout.trim();
    if (prevHead === afterHead) {
      return {
        ok: true,
        updated: false,
        restarting: false,
        head: afterHead.slice(0, 7),
        message: `当前上位机已是最新 ${HOST_BRANCH} 版本 (${afterHead.slice(0, 7)})`,
      };
    }

    const diffOut = (await this._runGit(["diff", "--name-only", prevHead, afterHead], { repoTarget: "host" })).stdout.trim();
    const changedFiles = diffOut ? diffOut.split(/\r?\n/).filter(Boolean) : [];
    const needsExeRebuild =
      hashFile("bin/launcher.cs") !== prevLauncherHash ||
      hashFile("bin/serial_bridge.cs") !== prevBridgeHash ||
      !fs.existsSync(path.join(hostDir, "JellyfishTuner.exe")) ||
      !fs.existsSync(path.join(hostDir, "bin", "serial_bridge.exe"));

    const updaterScript = path.join(hostDir, "scripts", "update_and_restart.ps1");
    if (fs.existsSync(updaterScript)) {
      const psArgs = [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
        "-File", updaterScript,
        "-RootDir", hostDir,
        "-WaitPid", String(process.pid),
        ...(needsExeRebuild ? ["-RebuildExe"] : []),
      ];
      spawn("powershell.exe", psArgs, { detached: true, stdio: "ignore", windowsHide: true }).unref();
      if (onWillRestart) onWillRestart();
    }

    return {
      ok: true,
      updated: true,
      restarting: fs.existsSync(updaterScript),
      prevHead: prevHead.slice(0, 7),
      afterHead: afterHead.slice(0, 7),
      changedFiles,
      needsExeRebuild,
    };
  }
}

module.exports = {
  GitHubGitManager,
  parseGithubRepoFromUrl,
  parseRepoWebInfo,
  computeCommitGraphLayout,
};

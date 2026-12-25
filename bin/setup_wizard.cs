// Lightweight online/offline Windows installer & startup configurator for Jellyfish Tuner.
// Built with built-in .NET Framework 4.x csc.exe (zero third-party dependencies, <100 KB).
// Resolves latest release via github.com 302 redirect (bypasses api.github.com 60 req/hr 403 rate limit),
// falls back to expanded_assets HTML and REST API, supports offline local zip, preserves user data on upgrade,
// writes BOM-free startup config, and renders a sleek dark-theme custom progress bar.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace JellyfishSetup
{
    internal static class NativeDpi
    {
        [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr v);
        [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
        public static void Enable()
        {
            try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
            try { SetProcessDPIAware(); } catch { }
        }
    }

    internal sealed class SetupOptions
    {
        public string InstallDir;
        public string Mode = "full";     // "full" | "youth"
        public string Lang = "zh";       // "zh" | "en"
        public bool SkipGitHub = true;
        public bool CreateShortcut = true;
        public bool LaunchAfter = true;
        public string LocalZipOverride;
    }

    // Modern dark cyber-industrial capsule progress bar with gradient fill, shimmer sweep, and smooth indeterminate ribbon.
    internal sealed class ModernProgressBar : Control
    {
        private int _value;
        private bool _indeterminate;
        private float _displayPct;
        private float _animPhase;
        private readonly System.Windows.Forms.Timer _timer;

        public int Value
        {
            get { return _value; }
            set { _value = Math.Max(0, Math.Min(100, value)); Invalidate(); }
        }

        public bool Indeterminate
        {
            get { return _indeterminate; }
            set
            {
                if (_indeterminate == value) return;
                _indeterminate = value;
                Invalidate();
            }
        }

        public bool ShowPercent { get; set; }

        public ModernProgressBar()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            Height = 14;
            ShowPercent = true;
            BackColor = Color.FromArgb(11, 12, 16);
            _timer = new System.Windows.Forms.Timer { Interval = 24 };
            _timer.Tick += delegate
            {
                bool needPaint = false;
                if (_indeterminate)
                {
                    _animPhase = (_animPhase + 0.022f) % 1.0f;
                    needPaint = true;
                }
                else
                {
                    float diff = _value - _displayPct;
                    if (Math.Abs(diff) > 0.15f)
                    {
                        _displayPct += diff * 0.22f;
                        needPaint = true;
                    }
                    else if (_displayPct != _value)
                    {
                        _displayPct = _value;
                        needPaint = true;
                    }
                    if (_value > 0 && _value < 100)
                    {
                        _animPhase = (_animPhase + 0.018f) % 1.0f;
                        needPaint = true;
                    }
                }
                if (needPaint) Invalidate();
            };
            _timer.Start();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) { _timer.Stop(); _timer.Dispose(); }
            base.Dispose(disposing);
        }

        private static GraphicsPath RoundRect(RectangleF r, float radius)
        {
            float d = Math.Min(radius * 2f, Math.Min(r.Width, r.Height));
            var p = new GraphicsPath();
            if (d <= 0.5f) { p.AddRectangle(r); return p; }
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Parent != null ? Parent.BackColor : BackColor);

            float pad = 1f;
            float barH = Math.Max(8f, Height - pad * 2f);
            float radius = barH / 2f;
            var trackRect = new RectangleF(pad, pad, Math.Max(1f, Width - pad * 2f), barH);

            using (var trackPath = RoundRect(trackRect, radius))
            {
                using (var bg = new LinearGradientBrush(trackRect, Color.FromArgb(20, 25, 36), Color.FromArgb(14, 17, 25), LinearGradientMode.Vertical))
                {
                    g.FillPath(bg, trackPath);
                }

                g.SetClip(trackPath);
                if (_indeterminate)
                {
                    float segW = trackRect.Width * 0.30f;
                    float x = trackRect.X - segW + (trackRect.Width + segW) * _animPhase;
                    var segRect = new RectangleF(x, trackRect.Y, segW, trackRect.Height);
                    using (var rib = new LinearGradientBrush(segRect, Color.FromArgb(0, 214, 160, 75), Color.FromArgb(0, 56, 189, 248), LinearGradientMode.Horizontal))
                    {
                        var cb = new ColorBlend
                        {
                            Colors = new[]
                            {
                                Color.FromArgb(0, 255, 30, 56),
                                Color.FromArgb(220, 214, 160, 75),
                                Color.FromArgb(255, 253, 224, 71),
                                Color.FromArgb(220, 56, 189, 248),
                                Color.FromArgb(0, 56, 189, 248)
                            },
                            Positions = new[] { 0f, 0.25f, 0.5f, 0.78f, 1f }
                        };
                        rib.InterpolationColors = cb;
                        g.FillRectangle(rib, segRect);
                    }
                }
                else if (_displayPct > 0.2f)
                {
                    float fillW = Math.Max(barH * 0.8f, trackRect.Width * (_displayPct / 100f));
                    var fillRect = new RectangleF(trackRect.X, trackRect.Y, Math.Min(trackRect.Width, fillW), trackRect.Height);
                    using (var fillPath = RoundRect(fillRect, radius))
                    using (var grad = new LinearGradientBrush(trackRect, Color.FromArgb(255, 30, 56), Color.FromArgb(56, 189, 248), LinearGradientMode.Horizontal))
                    {
                        var cb = new ColorBlend
                        {
                            Colors = new[]
                            {
                                Color.FromArgb(225, 29, 72),
                                Color.FromArgb(214, 160, 75),
                                _displayPct >= 99.5f ? Color.FromArgb(34, 197, 94) : Color.FromArgb(245, 194, 82),
                                _displayPct >= 99.5f ? Color.FromArgb(74, 222, 128) : Color.FromArgb(56, 189, 248)
                            },
                            Positions = new[] { 0f, 0.42f, 0.78f, 1f }
                        };
                        grad.InterpolationColors = cb;
                        g.FillPath(grad, fillPath);
                    }

                    // Moving subtle glass sheen while active
                    if (_value > 0 && _value < 100)
                    {
                        float sw = fillRect.Width * 0.28f + 24f;
                        float sx = fillRect.X - sw + (fillRect.Width + sw) * _animPhase;
                        var sr = new RectangleF(sx, fillRect.Y, sw, fillRect.Height);
                        using (var sheen = new LinearGradientBrush(sr, Color.FromArgb(0, 255, 255, 255), Color.FromArgb(0, 255, 255, 255), LinearGradientMode.Horizontal))
                        {
                            sheen.InterpolationColors = new ColorBlend
                            {
                                Colors = new[] { Color.FromArgb(0, 255, 255, 255), Color.FromArgb(95, 255, 255, 255), Color.FromArgb(0, 255, 255, 255) },
                                Positions = new[] { 0f, 0.5f, 1f }
                            };
                            g.FillRectangle(sheen, RectangleF.Intersect(fillRect, sr));
                        }
                    }

                    // Top subtle specular highlight
                    using (var topHl = new SolidBrush(Color.FromArgb(46, 255, 255, 255)))
                    {
                        g.FillRectangle(topHl, fillRect.X, fillRect.Y, fillRect.Width, Math.Max(2f, fillRect.Height * 0.34f));
                    }
                }
                g.ResetClip();

                using (var border = new Pen(Color.FromArgb(48, 58, 78), 1f))
                {
                    g.DrawPath(border, trackPath);
                }
            }
        }
    }

    internal static class InstallerCore
    {
        private const string RepoSlug = "CwaysY/Jellyfish_Tuner";
        private const string ReleasesLatestWeb = "https://github.com/" + RepoSlug + "/releases/latest";
        private const string ReleasesLatestApi = "https://api.github.com/repos/" + RepoSlug + "/releases/latest";
        private const string BrowserUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

        private static void ConfigureTls()
        {
            ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072 | (SecurityProtocolType)768 | SecurityProtocolType.Tls;
            ServicePointManager.Expect100Continue = false;
        }

        private static HttpWebRequest CreateRequest(string url, string method, int timeoutMs, bool allowRedirect)
        {
            ConfigureTls();
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = method;
            req.UserAgent = BrowserUa;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.AllowAutoRedirect = allowRedirect;
            req.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            return req;
        }

        public static string FindLocalPayloadZip()
        {
            try
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string[] zips = Directory.GetFiles(baseDir, "JellyfishTuner*.zip");
                if (zips.Length > 0)
                {
                    Array.Sort(zips, StringComparer.OrdinalIgnoreCase);
                    return zips[zips.Length - 1];
                }
            }
            catch { }
            return null;
        }

        private static bool ShouldPreserveOnUpgrade(string relUnix)
        {
            string l = relUnix.ToLowerInvariant();
            return l == "data/config.json"
                || l == "data/gh_session.dpapi"
                || l.StartsWith("data/webview2_profile/")
                || l.StartsWith("data/edge_profile/")
                || l.StartsWith("backups/")
                || l.StartsWith("exports/")
                || l.StartsWith("logs/");
        }

        private static string TryResolveLatestTagViaRedirect()
        {
            var req = CreateRequest(ReleasesLatestWeb, "HEAD", 12000, false);
            try
            {
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    string loc = resp.Headers["Location"] ?? "";
                    var m = Regex.Match(loc, @"/releases/tag/([^/?#]+)", RegexOptions.IgnoreCase);
                    if (m.Success) return Uri.UnescapeDataString(m.Groups[1].Value);
                }
            }
            catch (WebException ex)
            {
                var resp = ex.Response as HttpWebResponse;
                if (resp != null)
                {
                    using (resp)
                    {
                        string loc = resp.Headers["Location"] ?? "";
                        var m = Regex.Match(loc, @"/releases/tag/([^/?#]+)", RegexOptions.IgnoreCase);
                        if (m.Success) return Uri.UnescapeDataString(m.Groups[1].Value);
                    }
                }
                // Fallback GET in case a proxy rejects HEAD
                var reqGet = CreateRequest(ReleasesLatestWeb, "GET", 12000, false);
                try
                {
                    using (var respGet = (HttpWebResponse)reqGet.GetResponse())
                    {
                        string loc = respGet.Headers["Location"] ?? "";
                        var m = Regex.Match(loc, @"/releases/tag/([^/?#]+)", RegexOptions.IgnoreCase);
                        if (m.Success) return Uri.UnescapeDataString(m.Groups[1].Value);
                    }
                }
                catch (WebException ex2)
                {
                    var resp2 = ex2.Response as HttpWebResponse;
                    if (resp2 != null)
                    {
                        using (resp2)
                        {
                            string loc = resp2.Headers["Location"] ?? "";
                            var m = Regex.Match(loc, @"/releases/tag/([^/?#]+)", RegexOptions.IgnoreCase);
                            if (m.Success) return Uri.UnescapeDataString(m.Groups[1].Value);
                        }
                    }
                }
            }
            return null;
        }

        private static string TryFindZipViaExpandedAssets(string tag, out string assetName)
        {
            assetName = null;
            try
            {
                string url = "https://github.com/" + RepoSlug + "/releases/expanded_assets/" + Uri.EscapeDataString(tag);
                var req = CreateRequest(url, "GET", 12000, true);
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string html = sr.ReadToEnd();
                    var m = Regex.Match(html, @"href=""(/" + Regex.Escape(RepoSlug) + @"/releases/download/[^""]+?JellyfishTuner[^""]*?\.zip)""", RegexOptions.IgnoreCase);
                    if (m.Success)
                    {
                        string rel = m.Groups[1].Value;
                        assetName = Uri.UnescapeDataString(rel.Substring(rel.LastIndexOf('/') + 1));
                        return "https://github.com" + rel;
                    }
                }
            }
            catch { }
            return null;
        }

        public static string FetchLatestAssetUrl(out string assetName, out long expectedSize, out string source)
        {
            assetName = null;
            expectedSize = 0;
            source = null;

            // Tier 1: github.com /releases/latest 302 redirect (NO api.github.com 60 req/hr 403 rate limit!)
            string tag = TryResolveLatestTagViaRedirect();
            if (!string.IsNullOrEmpty(tag))
            {
                string guessName = "JellyfishTuner-" + tag + "-win64.zip";
                string guessUrl = "https://github.com/" + RepoSlug + "/releases/download/" + Uri.EscapeDataString(tag) + "/" + Uri.EscapeDataString(guessName);
                try
                {
                    var head = CreateRequest(guessUrl, "HEAD", 10000, true);
                    using (var resp = (HttpWebResponse)head.GetResponse())
                    {
                        if ((int)resp.StatusCode >= 200 && (int)resp.StatusCode < 300)
                        {
                            assetName = guessName;
                            expectedSize = resp.ContentLength > 0 ? resp.ContentLength : 0;
                            source = "github-redirect";
                            return guessUrl;
                        }
                    }
                }
                catch { }

                // Tier 2: expanded_assets HTML snippet (still github.com, no API rate limit)
                string expName;
                string expUrl = TryFindZipViaExpandedAssets(tag, out expName);
                if (!string.IsNullOrEmpty(expUrl))
                {
                    assetName = expName;
                    source = "github-expanded-assets";
                    return expUrl;
                }
            }

            // Tier 3: REST API fallback (best effort)
            try
            {
                var req = CreateRequest(ReleasesLatestApi, "GET", 15000, true);
                req.Accept = "application/vnd.github+json";
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string raw = sr.ReadToEnd();
                    var ser = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
                    var obj = ser.Deserialize<Dictionary<string, object>>(raw);
                    if (obj != null && obj.ContainsKey("assets") && obj["assets"] is System.Collections.ArrayList)
                    {
                        var assets = (System.Collections.ArrayList)obj["assets"];
                        foreach (object item in assets)
                        {
                            var a = item as Dictionary<string, object>;
                            if (a == null) continue;
                            string nm = a.ContainsKey("name") ? Convert.ToString(a["name"]) : "";
                            if (nm.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) && nm.IndexOf("JellyfishTuner", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                assetName = nm;
                                if (a.ContainsKey("size")) expectedSize = Convert.ToInt64(a["size"]);
                                source = "github-api";
                                return a.ContainsKey("browser_download_url") ? Convert.ToString(a["browser_download_url"]) : null;
                            }
                        }
                    }
                }
            }
            catch (WebException ex)
            {
                var resp = ex.Response as HttpWebResponse;
                if (resp != null && resp.StatusCode == HttpStatusCode.Forbidden)
                {
                    throw new Exception("GitHub 返回 403（可能是当前代理/校园网 IP 触发了限流或拦截）。\n请直接用浏览器打开下方页面手动下载 JellyfishTuner-v*-win64.zip，放到 Setup.exe 同目录下双击即可 100% 离线秒装：\n" + ReleasesLatestWeb);
                }
                throw;
            }
            return null;
        }

        public static void DownloadFile(string url, string destPath, long expectedSize, CancellationToken ct, Action<long, long> onProgress)
        {
            var req = CreateRequest(url, "GET", 30000, true);
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var src = resp.GetResponseStream())
            using (var dst = File.Create(destPath))
            {
                long total = resp.ContentLength > 0 ? resp.ContentLength : expectedSize;
                long done = 0;
                byte[] buf = new byte[65536];
                int n;
                long lastReport = 0;
                while ((n = src.Read(buf, 0, buf.Length)) > 0)
                {
                    ct.ThrowIfCancellationRequested();
                    dst.Write(buf, 0, n);
                    done += n;
                    if (done - lastReport >= 65536 || (total > 0 && done >= total))
                    {
                        lastReport = done;
                        if (onProgress != null) onProgress(done, total);
                    }
                }
                if (onProgress != null) onProgress(done, total);
            }
        }

        public static void ExtractPayload(string zipPath, string installDir, CancellationToken ct, Action<int, int, string> onProgress)
        {
            Directory.CreateDirectory(installDir);
            using (var archive = ZipFile.OpenRead(zipPath))
            {
                string commonPrefix = null;
                foreach (var entry in archive.Entries)
                {
                    string norm = entry.FullName.Replace('\\', '/');
                    int slash = norm.IndexOf('/');
                    if (slash <= 0) { commonPrefix = ""; break; }
                    string head = norm.Substring(0, slash + 1);
                    if (commonPrefix == null) commonPrefix = head;
                    else if (!string.Equals(commonPrefix, head, StringComparison.OrdinalIgnoreCase)) { commonPrefix = ""; break; }
                }
                if (commonPrefix == null) commonPrefix = "";

                int total = archive.Entries.Count;
                int idx = 0;
                string rootFull = Path.GetFullPath(installDir);
                if (!rootFull.EndsWith(Path.DirectorySeparatorChar.ToString())) rootFull += Path.DirectorySeparatorChar;

                foreach (var entry in archive.Entries)
                {
                    ct.ThrowIfCancellationRequested();
                    idx++;
                    string rel = entry.FullName.Replace('\\', '/');
                    if (commonPrefix.Length > 0 && rel.StartsWith(commonPrefix, StringComparison.OrdinalIgnoreCase))
                    {
                        rel = rel.Substring(commonPrefix.Length);
                    }
                    if (string.IsNullOrEmpty(rel) || rel.EndsWith("/")) continue;

                    string target = Path.GetFullPath(Path.Combine(installDir, rel.Replace('/', Path.DirectorySeparatorChar)));
                    if (!target.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase)) continue;

                    if (File.Exists(target) && ShouldPreserveOnUpgrade(rel)) continue;

                    Directory.CreateDirectory(Path.GetDirectoryName(target));
                    entry.ExtractToFile(target, true);
                    if (idx % 12 == 0 || idx == total)
                    {
                        if (onProgress != null) onProgress(idx, total, rel);
                    }
                }
            }
        }

        public static void WriteStartupPreferences(string installDir, SetupOptions opt)
        {
            string dataDir = Path.Combine(installDir, "data");
            Directory.CreateDirectory(dataDir);
            string cfgPath = Path.Combine(dataDir, "config.json");
            string examplePath = Path.Combine(installDir, "config.example.json");
            var ser = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
            Dictionary<string, object> cfg = new Dictionary<string, object>();

            string readFrom = File.Exists(cfgPath) ? cfgPath : (File.Exists(examplePath) ? examplePath : null);
            if (readFrom != null)
            {
                try
                {
                    var loaded = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(readFrom, Encoding.UTF8));
                    if (loaded != null) cfg = loaded;
                }
                catch { }
            }

            cfg["defaultUiMode"] = (opt.Mode == "youth") ? "youth" : "full";
            cfg["defaultLang"] = (opt.Lang == "en") ? "en" : "zh";
            cfg["skipGitHubLogin"] = opt.SkipGitHub;
            cfg["startupConfigured"] = true;
            cfg["openGitHubOnStart"] = !opt.SkipGitHub;

            // Write UTF-8 WITHOUT BOM so Node.js JSON.parse never fails on Windows .NET Encoding.UTF8 BOM.
            File.WriteAllText(cfgPath, PrettyJson(ser.Serialize(cfg)), new UTF8Encoding(false));
        }

        public static string NormalizeInstallDir(string chosen)
        {
            string trimmed = (chosen ?? "").Trim().TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (string.IsNullOrEmpty(trimmed)) return "";
            if (trimmed.Length == 2 && trimmed[1] == ':')
            {
                return trimmed + Path.DirectorySeparatorChar + "JellyfishTuner";
            }
            string leaf = Path.GetFileName(trimmed);
            if (string.Equals(leaf, "JellyfishTuner", StringComparison.OrdinalIgnoreCase)) return trimmed;
            if (File.Exists(Path.Combine(trimmed, "JellyfishTuner.exe"))) return trimmed;
            return Path.Combine(trimmed, "JellyfishTuner");
        }

        private static string PrettyJson(string json)
        {
            var sb = new StringBuilder();
            bool inStr = false;
            int indent = 0;
            for (int i = 0; i < json.Length; i++)
            {
                char c = json[i];
                if (inStr)
                {
                    sb.Append(c);
                    if (c == '\\' && i + 1 < json.Length) { sb.Append(json[++i]); }
                    else if (c == '"') inStr = false;
                    continue;
                }
                if (c == '"') { inStr = true; sb.Append(c); }
                else if (c == '{' || c == '[') { sb.Append(c); sb.Append("\n"); indent++; sb.Append(' ', indent * 2); }
                else if (c == '}' || c == ']') { sb.Append("\n"); indent = Math.Max(0, indent - 1); sb.Append(' ', indent * 2); sb.Append(c); }
                else if (c == ',') { sb.Append(c); sb.Append("\n"); sb.Append(' ', indent * 2); }
                else if (c == ':') { sb.Append(": "); }
                else if (!char.IsWhiteSpace(c)) sb.Append(c);
            }
            return sb.ToString();
        }

        public static void CreateDesktopShortcut(string installDir)
        {
            try
            {
                string exe = Path.Combine(installDir, "JellyfishTuner.exe");
                if (!File.Exists(exe)) return;
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                string lnk = Path.Combine(desktop, "Jellyfish Tuner.lnk");
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                dynamic shell = Activator.CreateInstance(shellType);
                dynamic sc = shell.CreateShortcut(lnk);
                sc.TargetPath = exe;
                sc.WorkingDirectory = installDir;
                sc.Description = "Jellyfish Tuner - Suspension & Gimbal Control Suite";
                string ico = Path.Combine(installDir, "bin", "jellyfish.ico");
                if (File.Exists(ico)) sc.IconLocation = ico;
                sc.Save();
            }
            catch { }
        }

        public static void RunInstall(SetupOptions opt, CancellationToken ct, Action<string, int> report)
        {
            string localZip = !string.IsNullOrEmpty(opt.LocalZipOverride) ? opt.LocalZipOverride : FindLocalPayloadZip();
            string tempZip = null;
            string zipToUse = localZip;

            try
            {
                if (string.IsNullOrEmpty(zipToUse) || !File.Exists(zipToUse))
                {
                    if (report != null) report("正在查询 GitHub 最新发行包...", -1);
                    string assetName;
                    long expectedSize;
                    string src;
                    string url = FetchLatestAssetUrl(out assetName, out expectedSize, out src);
                    if (string.IsNullOrEmpty(url))
                    {
                        throw new Exception("未在 GitHub Releases 最新版本中找到 JellyfishTuner-*.zip 安装包。\n请确认网络可访问 GitHub，或将离线 zip 放在 Setup.exe 同目录后重试。\n" + ReleasesLatestWeb);
                    }
                    tempZip = Path.Combine(Path.GetTempPath(), "jft_setup_" + Guid.NewGuid().ToString("N") + ".zip");
                    DownloadFile(url, tempZip, expectedSize, ct, (done, total) =>
                    {
                        int pct = (total > 0) ? (int)Math.Min(100, (done * 100L) / total) : -1;
                        double dMb = done / 1048576.0;
                        double tMb = total / 1048576.0;
                        string msg = (total > 0)
                            ? string.Format("正在下载 {0}: {1:F1} / {2:F1} MB", assetName, dMb, tMb)
                            : string.Format("正在下载 {0}: {1:F1} MB", assetName, dMb);
                        if (report != null) report(msg, pct >= 0 ? (int)(pct * 0.72) : -1);
                    });
                    zipToUse = tempZip;
                }
                else
                {
                    if (report != null) report("检测到同目录离线安装包: " + Path.GetFileName(zipToUse), 15);
                }

                if (report != null) report("正在解压文件到安装目录...", 74);
                ExtractPayload(zipToUse, opt.InstallDir, ct, (idx, total, rel) =>
                {
                    int pct = 74 + (int)((idx * 22L) / Math.Max(1, total));
                    if (report != null) report(string.Format("正在安装 ({0}/{1}): {2}", idx, total, Path.GetFileName(rel)), pct);
                });

                if (report != null) report("正在写入启动配置与快捷方式...", 97);
                WriteStartupPreferences(opt.InstallDir, opt);
                if (opt.CreateShortcut) CreateDesktopShortcut(opt.InstallDir);
                if (report != null) report("安装完成！", 100);
            }
            finally
            {
                if (!string.IsNullOrEmpty(tempZip) && File.Exists(tempZip))
                {
                    try { File.Delete(tempZip); } catch { }
                }
            }
        }
    }

    internal sealed class SetupForm : Form
    {
        private readonly TextBox _txtDir;
        private readonly Label _lblDirHint;
        private readonly RadioButton _rbFull, _rbYouth;
        private readonly RadioButton _rbZh, _rbEn;
        private readonly RadioButton _rbGhSkip, _rbGhLogin;
        private readonly CheckBox _chkShortcut, _chkLaunch;
        private readonly ModernProgressBar _progress;
        private readonly Label _lblPct;
        private readonly Label _lblStatus;
        private readonly Button _btnInstall, _btnCancel, _btnBrowse;
        private CancellationTokenSource _cts;
        private bool _installing;

        public SetupForm()
        {
            Text = "Jellyfish Tuner 安装与启动配置";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            ShowIcon = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(580, 526);
            BackColor = Color.FromArgb(11, 12, 16);
            ForeColor = Color.FromArgb(241, 245, 249);
            Font = new Font("Microsoft YaHei UI", 9.5f);
            Icon appIcon = null;
            try { appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            Color cardBg = Color.FromArgb(20, 23, 31);
            Color border = Color.FromArgb(46, 54, 72);
            Color gold = Color.FromArgb(214, 160, 75);
            Color dim = Color.FromArgb(161, 173, 192);

            var hdr = new Panel { Left = 0, Top = 0, Width = 580, Height = 72, BackColor = Color.FromArgb(16, 18, 26) };
            var accent = new Panel { Left = 0, Top = 70, Width = 580, Height = 2, BackColor = gold };
            var pic = new PictureBox { Left = 20, Top = 14, Width = 44, Height = 44, SizeMode = PictureBoxSizeMode.Zoom };
            try { if (appIcon != null) pic.Image = appIcon.ToBitmap(); } catch { }
            var title = new Label { Left = 76, Top = 14, AutoSize = true, Text = "Jellyfish Tuner 安装向导", Font = new Font("Microsoft YaHei UI", 13.5f, FontStyle.Bold), ForeColor = Color.White };
            string localZip = InstallerCore.FindLocalPayloadZip();
            var sub = new Label
            {
                Left = 77, Top = 42, AutoSize = true, ForeColor = gold, Font = new Font("Microsoft YaHei UI", 8.5f),
                Text = localZip != null ? "离线模式：将直接安装同目录 " + Path.GetFileName(localZip) : "在线模式：自动从 GitHub Releases 下载并安装最新版"
            };
            hdr.Controls.AddRange(new Control[] { pic, title, sub, accent });
            Controls.Add(hdr);

            // Install path
            var lblDir = new Label { Left = 24, Top = 88, AutoSize = true, Text = "安装目录", ForeColor = gold, Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold) };
            _txtDir = new TextBox
            {
                Left = 24, Top = 112, Width = 444, Height = 28,
                BackColor = Color.FromArgb(13, 15, 20), ForeColor = Color.White, BorderStyle = BorderStyle.FixedSingle,
                Text = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "JellyfishTuner")
            };
            _btnBrowse = new Button
            {
                Left = 476, Top = 111, Width = 80, Height = 27, Text = "浏览…",
                FlatStyle = FlatStyle.Flat, BackColor = cardBg, ForeColor = Color.White
            };
            _btnBrowse.FlatAppearance.BorderColor = border;
            _btnBrowse.Click += delegate
            {
                using (var dlg = new FolderBrowserDialog { Description = "选择父目录（将自动在其中新建 JellyfishTuner 子文件夹）", SelectedPath = _txtDir.Text })
                {
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
                    {
                        _txtDir.Text = InstallerCore.NormalizeInstallDir(dlg.SelectedPath);
                    }
                }
            };
            _lblDirHint = new Label
            {
                Left = 24, Top = 141, Width = 532, Height = 16, ForeColor = dim, Font = new Font("Microsoft YaHei UI", 8f),
                Text = "选择任意目录时将自动新建 JellyfishTuner 子文件夹，防止文件散落。"
            };
            _txtDir.TextChanged += delegate
            {
                string norm = InstallerCore.NormalizeInstallDir(_txtDir.Text);
                if (!string.IsNullOrEmpty(norm)) _lblDirHint.Text = "实际安装位置：" + norm + "（自动防止文件散落）";
            };
            Controls.AddRange(new Control[] { lblDir, _txtDir, _btnBrowse, _lblDirHint });

            // Group 1: Default Launch Mode
            var grpMode = MakeCard(24, 166, 532, 66, cardBg, border);
            grpMode.Controls.Add(new Label { Left = 14, Top = 9, AutoSize = true, Text = "1. 默认启动版本（上位机顶栏可临时切换，设置中可修改默认项）", ForeColor = gold, Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Bold) });
            _rbFull = new RadioButton { Left = 16, Top = 35, AutoSize = true, Text = "完整版 (Full · 烧录 / 标定 / 示波器 / Git)", Checked = true, ForeColor = Color.White };
            _rbYouth = new RadioButton { Left = 310, Top = 35, AutoSize = true, Text = "青春版 (Lite · 仅电机与通信)", ForeColor = Color.White };
            grpMode.Controls.AddRange(new Control[] { _rbFull, _rbYouth });
            Controls.Add(grpMode);

            // Group 2: Language
            var grpLang = MakeCard(24, 242, 532, 62, cardBg, border);
            grpLang.Controls.Add(new Label { Left = 14, Top = 8, AutoSize = true, Text = "2. 界面语言", ForeColor = gold, Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Bold) });
            _rbZh = new RadioButton { Left = 16, Top = 32, AutoSize = true, Text = "简体中文（默认）", Checked = true, ForeColor = Color.White };
            _rbEn = new RadioButton { Left = 220, Top = 32, AutoSize = true, Text = "English", ForeColor = Color.White };
            grpLang.Controls.AddRange(new Control[] { _rbZh, _rbEn });
            Controls.Add(grpLang);

            // Group 3: GitHub login
            var grpGh = MakeCard(24, 314, 532, 64, cardBg, border);
            grpGh.Controls.Add(new Label { Left = 14, Top = 8, AutoSize = true, Text = "3. GitHub 登录（可选）", ForeColor = gold, Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Bold) });
            _rbGhSkip = new RadioButton { Left = 16, Top = 33, AutoSize = true, Text = "跳过登录（推荐机械/硬件同学）", Checked = true, ForeColor = Color.White };
            _rbGhLogin = new RadioButton { Left = 285, Top = 33, AutoSize = true, Text = "首次打开前往登录 GitHub", ForeColor = Color.White };
            grpGh.Controls.AddRange(new Control[] { _rbGhSkip, _rbGhLogin });
            Controls.Add(grpGh);

            _chkShortcut = new CheckBox { Left = 26, Top = 390, AutoSize = true, Text = "创建桌面快捷方式", Checked = true, ForeColor = dim };
            _chkLaunch = new CheckBox { Left = 200, Top = 390, AutoSize = true, Text = "安装完成后立即启动 Jellyfish Tuner", Checked = true, ForeColor = dim };
            Controls.AddRange(new Control[] { _chkShortcut, _chkLaunch });

            _lblStatus = new Label { Left = 24, Top = 420, Width = 474, Height = 20, Text = "准备就绪，点击「立即安装」开始。", ForeColor = dim, Font = new Font("Microsoft YaHei UI", 8.5f), AutoEllipsis = true };
            _lblPct = new Label { Left = 500, Top = 419, Width = 56, Height = 20, Text = "0%", TextAlign = ContentAlignment.MiddleRight, ForeColor = gold, Font = new Font("Consolas", 9.5f, FontStyle.Bold) };
            _progress = new ModernProgressBar { Left = 24, Top = 445, Width = 532, Height = 14, Value = 0, Indeterminate = false };
            Controls.AddRange(new Control[] { _lblStatus, _lblPct, _progress });

            _btnCancel = new Button { Left = 358, Top = 476, Width = 92, Height = 32, Text = "取消", FlatStyle = FlatStyle.Flat, BackColor = cardBg, ForeColor = Color.White };
            _btnCancel.FlatAppearance.BorderColor = border;
            _btnCancel.Click += delegate
            {
                if (_installing && _cts != null) { _cts.Cancel(); _lblStatus.Text = "正在取消..."; }
                else Close();
            };

            _btnInstall = new Button { Left = 460, Top = 476, Width = 96, Height = 32, Text = "立即安装", FlatStyle = FlatStyle.Flat, BackColor = Color.FromArgb(184, 131, 50), ForeColor = Color.White, Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold) };
            _btnInstall.FlatAppearance.BorderColor = Color.FromArgb(234, 179, 8);
            _btnInstall.Click += async delegate { await StartInstallAsync(); };
            Controls.AddRange(new Control[] { _btnCancel, _btnInstall });
        }

        public void SetPreviewProgress(int pct, string msg)
        {
            _progress.Indeterminate = pct < 0;
            if (pct >= 0) _progress.Value = pct;
            _lblPct.Text = pct < 0 ? "..." : (pct + "%");
            _lblStatus.Text = msg;
        }

        private static Panel MakeCard(int x, int y, int w, int h, Color bg, Color border)
        {
            var p = new Panel { Left = x, Top = y, Width = w, Height = h, BackColor = bg };
            p.Paint += delegate(object s, PaintEventArgs e)
            {
                using (var pen = new Pen(border, 1))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, p.Width - 1, p.Height - 1);
                }
            };
            return p;
        }

        private async Task StartInstallAsync()
        {
            string dir = InstallerCore.NormalizeInstallDir(_txtDir.Text);
            if (string.IsNullOrEmpty(dir))
            {
                MessageBox.Show(this, "请先选择有效的安装目录。", "Jellyfish Tuner 安装向导", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            _txtDir.Text = dir;
            var opt = new SetupOptions
            {
                InstallDir = dir,
                Mode = _rbYouth.Checked ? "youth" : "full",
                Lang = _rbEn.Checked ? "en" : "zh",
                SkipGitHub = _rbGhSkip.Checked,
                CreateShortcut = _chkShortcut.Checked,
                LaunchAfter = _chkLaunch.Checked,
            };

            _installing = true;
            _cts = new CancellationTokenSource();
            _btnInstall.Enabled = false;
            _btnBrowse.Enabled = false;
            _txtDir.Enabled = false;
            _progress.Indeterminate = true;
            _lblPct.Text = "...";

            try
            {
                await Task.Run(() => InstallerCore.RunInstall(opt, _cts.Token, (msg, pct) =>
                {
                    if (IsDisposed) return;
                    BeginInvoke((Action)(() =>
                    {
                        _lblStatus.Text = msg;
                        if (pct < 0)
                        {
                            _progress.Indeterminate = true;
                            _lblPct.Text = "...";
                        }
                        else
                        {
                            _progress.Indeterminate = false;
                            _progress.Value = Math.Max(0, Math.Min(100, pct));
                            _lblPct.Text = _progress.Value + "%";
                        }
                    }));
                }));

                _progress.Indeterminate = false;
                _progress.Value = 100;
                _lblPct.Text = "100%";
                _lblStatus.Text = "安装成功！";
                string exe = Path.Combine(opt.InstallDir, "JellyfishTuner.exe");
                if (opt.LaunchAfter && File.Exists(exe))
                {
                    Process.Start(new ProcessStartInfo(exe) { WorkingDirectory = opt.InstallDir, UseShellExecute = true });
                }
                Close();
            }
            catch (OperationCanceledException)
            {
                _progress.Indeterminate = false;
                _progress.Value = 0;
                _lblPct.Text = "0%";
                _lblStatus.Text = "已取消安装。";
            }
            catch (Exception ex)
            {
                _progress.Indeterminate = false;
                _lblStatus.Text = "安装失败：" + ex.Message.Replace('\n', ' ');
                MessageBox.Show(this, ex.Message, "安装失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                _installing = false;
                _btnInstall.Enabled = true;
                _btnBrowse.Enabled = true;
                _txtDir.Enabled = true;
                if (_cts != null) { _cts.Dispose(); _cts = null; }
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            NativeDpi.Enable();
            if (args != null && Array.IndexOf(args, "--probe-url") >= 0)
            {
                try
                {
                    string name, src;
                    long sz;
                    string url = InstallerCore.FetchLatestAssetUrl(out name, out sz, out src);
                    Console.WriteLine("PROBE_OK src=" + src + " name=" + name + " size=" + sz + " url=" + url);
                    return string.IsNullOrEmpty(url) ? 1 : 0;
                }
                catch (Exception ex)
                {
                    Console.WriteLine("PROBE_ERR " + ex.Message);
                    return 1;
                }
            }
            if (args != null && Array.IndexOf(args, "--headless-install") >= 0)
            {
                var opt = new SetupOptions { LaunchAfter = false, CreateShortcut = false };
                for (int i = 0; i < args.Length; i++)
                {
                    if (args[i] == "--zip" && i + 1 < args.Length) opt.LocalZipOverride = args[++i];
                    else if (args[i] == "--dest" && i + 1 < args.Length) opt.InstallDir = args[++i];
                    else if (args[i] == "--mode" && i + 1 < args.Length) opt.Mode = args[++i];
                    else if (args[i] == "--lang" && i + 1 < args.Length) opt.Lang = args[++i];
                    else if (args[i] == "--skip-gh" && i + 1 < args.Length) opt.SkipGitHub = args[++i] != "0";
                }
                if (string.IsNullOrEmpty(opt.InstallDir)) return 2;
                InstallerCore.RunInstall(opt, CancellationToken.None, (m, p) => Console.WriteLine(p + "% " + m));
                return 0;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm());
            return 0;
        }
    }
}

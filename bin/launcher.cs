// Native Windows desktop launcher for Jellyfish Tuner.
// Starts the local Node.js backend, opens a frameless WebView2 desktop window (Antigravity-style unified title bar)
// with automatic fallback to Edge --app mode, and tears down backend + OpenOCD cleanly on exit.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Management;
using System.Net;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
#if HAS_WEBVIEW2
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
#endif

namespace JellyfishLauncher
{
    internal static class NativeWin
    {
        public const int SW_SHOWMAXIMIZED = 3;
        public const uint SWP_NOZORDER = 0x0004;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const int WM_NCCALCSIZE = 0x0083;
        public const int WM_NCHITTEST = 0x0084;
        public const int WM_NCLBUTTONDOWN = 0x00A1;
        public const int HTCAPTION = 2;
        public const int HTLEFT = 10;
        public const int HTRIGHT = 11;
        public const int HTTOP = 12;
        public const int HTTOPLEFT = 13;
        public const int HTTOPRIGHT = 14;
        public const int HTBOTTOM = 15;
        public const int HTBOTTOMLEFT = 16;
        public const int HTBOTTOMRIGHT = 17;
        public const int WS_CAPTION = 0x00C00000;
        public const int WS_THICKFRAME = 0x00040000;
        public const int WS_MINIMIZEBOX = 0x00020000;
        public const int WS_MAXIMIZEBOX = 0x00010000;
        public const int WS_SYSMENU = 0x00080000;
        public const uint MONITOR_DEFAULTTONEAREST = 0x00000002;
        public static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        public struct NCCALCSIZE_PARAMS
        {
            public RECT rgrc0;
            public RECT rgrc1;
            public RECT rgrc2;
            public IntPtr lppos;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        public struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public int dwFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MARGINS { public int Left, Right, Top, Bottom; }

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] public static extern bool ReleaseCapture();
        [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);
        [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
        [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr hwnd, int dwAttribute, ref int pvAttribute, int cbAttribute);
        [DllImport("dwmapi.dll")] public static extern int DwmExtendFrameIntoClientArea(IntPtr hWnd, ref MARGINS pMarInset);

        public static void EnablePerMonitorDpiAwareness()
        {
            try
            {
                if (SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) return;
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }
    }

#if HAS_WEBVIEW2
    internal sealed class FramelessWebViewForm : Form
    {
        private readonly string _url;
        private readonly string _profileDir;
        private readonly string _wv2Dir;
        private readonly Process _nodeProc;
        private readonly WebView2 _webView;
        private readonly System.Windows.Forms.Timer _watchTimer;
        private bool _closing;

        public FramelessWebViewForm(string url, string profileDir, string wv2Dir, string iconPath, Process nodeProc)
        {
            _url = url;
            _profileDir = profileDir;
            _wv2Dir = wv2Dir;
            _nodeProc = nodeProc;

            Text = "JELLYFISH TUNER";
            FormBorderStyle = FormBorderStyle.None;
            BackColor = Color.FromArgb(11, 12, 16);
            StartPosition = FormStartPosition.Manual;
            MinimumSize = new Size(920, 560);
            DoubleBuffered = true;
            KeyPreview = true;
            if (!string.IsNullOrEmpty(iconPath) && File.Exists(iconPath))
            {
                try { Icon = new Icon(iconPath); } catch { }
            }

            Screen target = Screen.FromPoint(Cursor.Position) ?? Screen.PrimaryScreen;
            Rectangle wa = target != null ? target.WorkingArea : new Rectangle(0, 0, 1280, 720);
            int normW = Math.Min(1480, Math.Max(1040, (int)(wa.Width * 0.88)));
            int normH = Math.Min(900, Math.Max(640, (int)(wa.Height * 0.88)));
            Bounds = new Rectangle(wa.X + (wa.Width - normW) / 2, wa.Y + (wa.Height - normH) / 2, normW, normH);
            Padding = new Padding(0);

            _webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(11, 12, 16),
            };
            Controls.Add(_webView);

            _watchTimer = new System.Windows.Forms.Timer { Interval = 500 };
            _watchTimer.Tick += delegate
            {
                if (!_closing && _nodeProc != null && _nodeProc.HasExited)
                {
                    _closing = true;
                    Close();
                }
            };
            _watchTimer.Start();

            SizeChanged += delegate
            {
                Padding = (WindowState == FormWindowState.Maximized) ? new Padding(0) : new Padding(2);
                PushWindowState();
            };
            Load += async delegate { await InitWebViewAsync(); };
            FormClosing += delegate
            {
                _closing = true;
                try { _watchTimer.Stop(); _watchTimer.Dispose(); } catch { }
            };

            WindowState = FormWindowState.Maximized;
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.Style |= NativeWin.WS_CAPTION | NativeWin.WS_THICKFRAME | NativeWin.WS_MINIMIZEBOX | NativeWin.WS_MAXIMIZEBOX | NativeWin.WS_SYSMENU;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int dark = 1;
                NativeWin.DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int)); // DWMWA_USE_IMMERSIVE_DARK_MODE
                int round = 2;
                NativeWin.DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int)); // DWMWA_WINDOW_CORNER_PREFERENCE = ROUND
                var m = new NativeWin.MARGINS { Left = 1, Right = 1, Top = 1, Bottom = 1 };
                NativeWin.DwmExtendFrameIntoClientArea(Handle, ref m);
            }
            catch { }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeWin.WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
            {
                if (NativeWin.IsZoomed(Handle))
                {
                    var p = (NativeWin.NCCALCSIZE_PARAMS)Marshal.PtrToStructure(m.LParam, typeof(NativeWin.NCCALCSIZE_PARAMS));
                    IntPtr hMon = NativeWin.MonitorFromWindow(Handle, NativeWin.MONITOR_DEFAULTTONEAREST);
                    var mi = new NativeWin.MONITORINFO { cbSize = Marshal.SizeOf(typeof(NativeWin.MONITORINFO)) };
                    if (NativeWin.GetMonitorInfo(hMon, ref mi))
                    {
                        p.rgrc0 = mi.rcWork;
                        Marshal.StructureToPtr(p, m.LParam, false);
                    }
                }
                m.Result = IntPtr.Zero;
                return;
            }
            if (m.Msg == NativeWin.WM_NCHITTEST && WindowState == FormWindowState.Normal)
            {
                int x = unchecked((short)(m.LParam.ToInt64() & 0xFFFF));
                int y = unchecked((short)((m.LParam.ToInt64() >> 16) & 0xFFFF));
                Point pt = PointToClient(new Point(x, y));
                const int grip = 6;
                bool l = pt.X <= grip, r = pt.X >= ClientSize.Width - grip;
                bool t = pt.Y <= grip, b = pt.Y >= ClientSize.Height - grip;
                if (t && l) { m.Result = (IntPtr)NativeWin.HTTOPLEFT; return; }
                if (t && r) { m.Result = (IntPtr)NativeWin.HTTOPRIGHT; return; }
                if (b && l) { m.Result = (IntPtr)NativeWin.HTBOTTOMLEFT; return; }
                if (b && r) { m.Result = (IntPtr)NativeWin.HTBOTTOMRIGHT; return; }
                if (l) { m.Result = (IntPtr)NativeWin.HTLEFT; return; }
                if (r) { m.Result = (IntPtr)NativeWin.HTRIGHT; return; }
                if (t) { m.Result = (IntPtr)NativeWin.HTTOP; return; }
                if (b) { m.Result = (IntPtr)NativeWin.HTBOTTOM; return; }
            }
            base.WndProc(ref m);
        }

        private void PushWindowState()
        {
            try
            {
                if (_webView != null && _webView.CoreWebView2 != null)
                {
                    bool max = (WindowState == FormWindowState.Maximized);
                    _webView.CoreWebView2.PostWebMessageAsJson(max ? "{\"type\":\"winState\",\"maximized\":true}" : "{\"type\":\"winState\",\"maximized\":false}");
                }
            }
            catch { }
        }

        private async System.Threading.Tasks.Task InitWebViewAsync()
        {
            try
            {
                Directory.CreateDirectory(_profileDir);
                var opts = new CoreWebView2EnvironmentOptions("--disable-features=msEdgeAccountConsistency");
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, _profileDir, opts);
                await _webView.EnsureCoreWebView2Async(env);

                var s = _webView.CoreWebView2.Settings;
                s.AreDefaultContextMenusEnabled = true;
                s.IsStatusBarEnabled = false;
                s.IsZoomControlEnabled = false;

                await _webView.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(
                    "window.__JFT_FRAMELESS_HOST__ = true;"
                );

                _webView.CoreWebView2.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    string msg = "";
                    try { msg = e.TryGetWebMessageAsString(); } catch { }
                    switch (msg)
                    {
                        case "win:minimize":
                            BeginInvoke((Action)(() => WindowState = FormWindowState.Minimized));
                            break;
                        case "win:toggleMaximize":
                            BeginInvoke((Action)(() => WindowState = (WindowState == FormWindowState.Maximized) ? FormWindowState.Normal : FormWindowState.Maximized));
                            break;
                        case "win:close":
                            BeginInvoke((Action)Close);
                            break;
                        case "win:drag":
                            BeginInvoke((Action)(() =>
                            {
                                NativeWin.ReleaseCapture();
                                NativeWin.SendMessage(Handle, NativeWin.WM_NCLBUTTONDOWN, (IntPtr)NativeWin.HTCAPTION, IntPtr.Zero);
                            }));
                            break;
                        case "win:queryState":
                            BeginInvoke((Action)PushWindowState);
                            break;
                    }
                };

                _webView.CoreWebView2.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e)
                {
                    try
                    {
                        string uri = e.Uri ?? "";
                        if (uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                        {
                            if (!uri.StartsWith(_url, StringComparison.OrdinalIgnoreCase))
                            {
                                e.Handled = true;
                                Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true });
                            }
                        }
                    }
                    catch { }
                };

                _webView.CoreWebView2.NavigationCompleted += delegate { PushWindowState(); };
                _webView.Source = new Uri(_url);
            }
            catch (Exception ex)
            {
                try
                {
                    string lp = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "logs", "launcher.log");
                    File.AppendAllText(lp, DateTime.Now.ToString("s") + " [WV2-INIT] " + ex.ToString() + Environment.NewLine, Encoding.UTF8);
                }
                catch { }
                MessageBox.Show("WebView2 初始化失败，将尝试回退到 Edge 窗口模式:\n" + ex.Message, "Jellyfish Tuner", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                DialogResult = DialogResult.Retry;
                Close();
            }
        }
    }
#endif

    internal static class Program
    {
        private static string _webview2Dir = "";

        private static string FindNodeExe()
        {
            string bundled = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "bin", "node", "node.exe");
            if (File.Exists(bundled)) return bundled;
            string pf = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            if (File.Exists(pf)) return pf;
            string pfx86 = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe");
            if (File.Exists(pfx86)) return pfx86;
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                string cand = Path.Combine(dir.Trim(), "node.exe");
                if (File.Exists(cand)) return cand;
            }
            return "node.exe";
        }

        private static string FindEdgeExe()
        {
            string[] cands = {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "Edge", "Application", "msedge.exe"),
            };
            foreach (string c in cands) if (File.Exists(c)) return c;
            return null;
        }

        private static List<int> GetEdgeProfilePids(string profileDir)
        {
            var pids = new List<int>();
            try
            {
                using (var searcher = new ManagementObjectSearcher("SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name='msedge.exe'"))
                {
                    foreach (ManagementObject mo in searcher.Get())
                    {
                        try
                        {
                            string cmd = Convert.ToString(mo["CommandLine"]) ?? "";
                            if (cmd.IndexOf(profileDir, StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                pids.Add(Convert.ToInt32(mo["ProcessId"]));
                            }
                        }
                        catch { }
                    }
                }
            }
            catch { }
            return pids;
        }

        private static void KillEdgeProfileProcesses(string profileDir)
        {
            foreach (int pid in GetEdgeProfilePids(profileDir))
            {
                try { Process.GetProcessById(pid).Kill(); } catch { }
            }
        }

        private static void RemoveJsonObjectProperty(string filePath, string propName)
        {
            try
            {
                if (!File.Exists(filePath)) return;
                string raw = File.ReadAllText(filePath, Encoding.UTF8);
                string token = "\"" + propName + "\"";
                int keyIdx = raw.IndexOf(token, StringComparison.Ordinal);
                if (keyIdx < 0) return;
                int colon = raw.IndexOf(':', keyIdx + token.Length);
                if (colon < 0) return;
                int objStart = colon + 1;
                while (objStart < raw.Length && char.IsWhiteSpace(raw[objStart])) objStart++;
                if (objStart >= raw.Length || raw[objStart] != '{') return;
                int depth = 0, objEnd = -1;
                bool inStr = false;
                for (int i = objStart; i < raw.Length; i++)
                {
                    char c = raw[i];
                    if (inStr)
                    {
                        if (c == '\\') { i++; continue; }
                        if (c == '"') inStr = false;
                        continue;
                    }
                    if (c == '"') { inStr = true; continue; }
                    if (c == '{') depth++;
                    else if (c == '}') { depth--; if (depth == 0) { objEnd = i; break; } }
                }
                if (objEnd < 0) return;
                int cutStart = keyIdx, cutEnd = objEnd + 1;
                int after = cutEnd;
                while (after < raw.Length && char.IsWhiteSpace(raw[after])) after++;
                if (after < raw.Length && raw[after] == ',') cutEnd = after + 1;
                else
                {
                    int before = cutStart - 1;
                    while (before >= 0 && char.IsWhiteSpace(raw[before])) before--;
                    if (before >= 0 && raw[before] == ',') cutStart = before;
                }
                File.WriteAllText(filePath, raw.Remove(cutStart, cutEnd - cutStart), Encoding.UTF8);
            }
            catch { }
        }

        private static bool TryMaximizeEdgeWindow(List<int> pids, int targetX, int targetY, int targetW, int targetH)
        {
            var pidSet = new HashSet<uint>();
            foreach (int pid in pids) if (pid > 0) pidSet.Add((uint)pid);
            if (pidSet.Count == 0) return false;

            bool zoomed = false;
            NativeWin.EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
            {
                uint wpid;
                NativeWin.GetWindowThreadProcessId(hwnd, out wpid);
                if (!pidSet.Contains(wpid)) return true;
                if (!NativeWin.IsWindowVisible(hwnd)) return true;
                var cls = new StringBuilder(64);
                NativeWin.GetClassName(hwnd, cls, cls.Capacity);
                if (!string.Equals(cls.ToString(), "Chrome_WidgetWin_1", StringComparison.Ordinal)) return true;
                if (targetW > 200 && targetH > 200)
                {
                    NativeWin.SetWindowPos(hwnd, IntPtr.Zero, targetX, targetY, targetW, targetH, NativeWin.SWP_NOZORDER | NativeWin.SWP_NOACTIVATE);
                }
                NativeWin.ShowWindow(hwnd, NativeWin.SW_SHOWMAXIMIZED);
                if (NativeWin.IsZoomed(hwnd)) zoomed = true;
                return !zoomed;
            }, IntPtr.Zero);
            return zoomed;
        }

        private static void PostShutdown(string url, int timeoutMs)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url + "/api/rpc");
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Proxy = null;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.KeepAlive = false;
                byte[] payload = Encoding.UTF8.GetBytes("{\"method\":\"system.shutdown\",\"params\":{}}");
                req.ContentLength = payload.Length;
                using (Stream s = req.GetRequestStream()) s.Write(payload, 0, payload.Length);
                using (var resp = req.GetResponse()) { }
            }
            catch { }
        }

        private static void KillProcessTree(int pid)
        {
            try
            {
                using (var p = Process.Start(new ProcessStartInfo
                {
                    FileName = "taskkill.exe",
                    Arguments = "/PID " + pid + " /T /F",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                }))
                {
                    if (p != null) p.WaitForExit(3000);
                }
            }
            catch { }
        }

        private static bool HasOtherLauncherInstance()
        {
            int selfPid = Process.GetCurrentProcess().Id;
            try
            {
                foreach (Process p in Process.GetProcessesByName("JellyfishTuner"))
                {
                    if (p.Id != selfPid) return true;
                }
            }
            catch { }
            return false;
        }

        private static Assembly ResolveWebView2Assembly(object sender, ResolveEventArgs args)
        {
            try
            {
                string simpleName = new AssemblyName(args.Name).Name;
                if (simpleName.StartsWith("Microsoft.Web.WebView2.", StringComparison.OrdinalIgnoreCase))
                {
                    string dll = Path.Combine(_webview2Dir, simpleName + ".dll");
                    if (File.Exists(dll)) return Assembly.LoadFrom(dll);
                }
            }
            catch { }
            return null;
        }

        private static bool HasWebView2Host(string wv2Dir)
        {
            return File.Exists(Path.Combine(wv2Dir, "Microsoft.Web.WebView2.Core.dll"))
                && File.Exists(Path.Combine(wv2Dir, "Microsoft.Web.WebView2.WinForms.dll"))
                && File.Exists(Path.Combine(wv2Dir, "WebView2Loader.dll"));
        }

#if HAS_WEBVIEW2
        [MethodImpl(MethodImplOptions.NoInlining)]
        private static bool RunWebView2Host(string rootDir, string url, string iconPath, Process nodeProc)
        {
            string logPath = Path.Combine(rootDir, "logs", "launcher.log");
            Action<string> llog = (msg) =>
            {
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(logPath));
                    File.AppendAllText(logPath, DateTime.Now.ToString("s") + " " + msg + Environment.NewLine, Encoding.UTF8);
                }
                catch { }
            };
            try
            {
                CoreWebView2Environment.SetLoaderDllFolderPath(_webview2Dir);
                string ver = CoreWebView2Environment.GetAvailableBrowserVersionString();
                llog("[WV2] runtime=" + (ver ?? "null"));
                if (string.IsNullOrWhiteSpace(ver)) return false;

                string profileDir = Path.Combine(rootDir, "data", "webview2_profile");
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (var form = new FramelessWebViewForm(url, profileDir, _webview2Dir, iconPath, nodeProc))
                {
                    Application.Run(form);
                    llog("[WV2] closed DialogResult=" + form.DialogResult);
                    if (form.DialogResult == DialogResult.Retry) return false;
                }
                return true;
            }
            catch (Exception ex)
            {
                llog("[WV2] EXCEPTION: " + ex.ToString());
                return false;
            }
        }
#endif

        [STAThread]
        private static int Main()
        {
            NativeWin.EnablePerMonitorDpiAwareness();
            string rootDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            _webview2Dir = Path.Combine(rootDir, "bin", "webview2");
            AppDomain.CurrentDomain.AssemblyResolve += ResolveWebView2Assembly;

            bool createdNew;
            bool ownsMutex = false;
            using (var mutex = new Mutex(true, "Local\\JellyfishTunerSingleInstance", out createdNew))
            {
                ownsMutex = createdNew;
                if (!createdNew)
                {
                    try { ownsMutex = mutex.WaitOne(2500); }
                    catch (AbandonedMutexException) { ownsMutex = true; }
                }
                if (ownsMutex)
                {
                    for (int w = 0; w < 15 && HasOtherLauncherInstance(); w++) Thread.Sleep(100);
                }
                if (!ownsMutex || HasOtherLauncherInstance())
                {
                    if (ownsMutex) { try { mutex.ReleaseMutex(); } catch { } }
                    MessageBox.Show("Jellyfish Tuner 已在运行中，请查看任务栏窗口。", "Jellyfish Tuner", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return 0;
                }

                string serverJs = Path.Combine(rootDir, "backend", "server.js");
                if (!File.Exists(serverJs))
                {
                    MessageBox.Show("未找到后端文件:\n" + serverJs, "Jellyfish Tuner 启动错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }

                string readyFile = Path.Combine(rootDir, "data", "_ready.json");
                try { if (File.Exists(readyFile)) File.Delete(readyFile); } catch { }

                string nodeExe = FindNodeExe();
                var nodePsi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = string.Format("\"{0}\" --port 0 --ready-file \"{1}\"", serverJs, readyFile),
                    WorkingDirectory = rootDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardError = true,
                };

                Process nodeProc = null;
                var stderrBuf = new StringBuilder();
                var stderrLock = new object();
                try
                {
                    nodeProc = Process.Start(nodePsi);
                    nodeProc.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs ev)
                    {
                        if (ev.Data == null) return;
                        lock (stderrLock)
                        {
                            stderrBuf.AppendLine(ev.Data);
                            if (stderrBuf.Length > 8192) stderrBuf.Remove(0, stderrBuf.Length - 4096);
                        }
                    };
                    nodeProc.BeginErrorReadLine();
                }
                catch (Exception ex)
                {
                    try { mutex.ReleaseMutex(); } catch { }
                    MessageBox.Show("无法启动 Node.js 后端 (" + nodeExe + "):\n" + ex.Message, "Jellyfish Tuner", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }

                string url = null;
                for (int i = 0; i < 200; i++)
                {
                    if (nodeProc.HasExited) break;
                    if (File.Exists(readyFile))
                    {
                        try
                        {
                            string json = File.ReadAllText(readyFile, Encoding.UTF8);
                            var m = Regex.Match(json, "\"url\"\\s*:\\s*\"([^\"]+)\"");
                            if (m.Success) { url = m.Groups[1].Value; break; }
                        }
                        catch { }
                    }
                    Thread.Sleep(100);
                }

                if (string.IsNullOrEmpty(url))
                {
                    string err = "";
                    lock (stderrLock) { err = stderrBuf.ToString(); }
                    try { if (!nodeProc.HasExited) KillProcessTree(nodeProc.Id); } catch { }
                    try { if (!nodeProc.HasExited) nodeProc.Kill(); } catch { }
                    try { mutex.ReleaseMutex(); } catch { }
                    MessageBox.Show("后端服务启动超时或异常:\n" + err, "Jellyfish Tuner", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }

                try
                {
                    bool hosted = false;
#if HAS_WEBVIEW2
                    if (HasWebView2Host(_webview2Dir))
                    {
                        string iconPath = Path.Combine(rootDir, "bin", "jellyfish.ico");
                        try { hosted = RunWebView2Host(rootDir, url, iconPath, nodeProc); }
                        catch { hosted = false; }
                    }
#endif
                    if (!hosted)
                    {
                        string edgeExe = FindEdgeExe();
                        if (!string.IsNullOrEmpty(edgeExe))
                        {
                            string profileDir = Path.Combine(rootDir, "data", "edge_profile");
                            Directory.CreateDirectory(profileDir);
                            KillEdgeProfileProcesses(profileDir);
                            Thread.Sleep(350);
                            RemoveJsonObjectProperty(Path.Combine(profileDir, "Default", "Preferences"), "window_placement");
                            var targetScreen = Screen.FromPoint(Cursor.Position) ?? Screen.PrimaryScreen;
                            var wa = targetScreen != null ? targetScreen.WorkingArea : new Rectangle(0, 0, 1280, 720);
                            var uiPsi = new ProcessStartInfo
                            {
                                FileName = edgeExe,
                                Arguments = string.Format(
                                    "--app=\"{0}\" --user-data-dir=\"{1}\" --window-position={2},{3} --window-size={4},{5} --start-maximized --no-first-run --no-default-browser-check --disable-sync --disable-features=msEdgeAccountConsistency,msEdgeFirstRunExperience,msEdgeSSO,msEdgeSyncPromo,msEdgeIdentityFeature,msEdgeFRE,msEdgeEdgeBar",
                                    url, profileDir, wa.X, wa.Y, wa.Width, wa.Height),
                                UseShellExecute = false,
                            };
                            using (Process uiProc = Process.Start(uiPsi))
                            {
                                bool everSawEdge = false, initialMaximized = false;
                                List<int> profilePids = new List<int>();
                                DateTime waitUntil = DateTime.UtcNow.AddSeconds(12);
                                DateTime minWaitAfterLaunch = DateTime.UtcNow.AddSeconds(3);
                                while (DateTime.UtcNow < waitUntil)
                                {
                                    profilePids = GetEdgeProfilePids(profileDir);
                                    if (profilePids.Count > 0) { everSawEdge = true; break; }
                                    bool launchedExited = (uiProc == null) || uiProc.HasExited;
                                    if (launchedExited && DateTime.UtcNow >= minWaitAfterLaunch) break;
                                    Thread.Sleep(150);
                                }

                                if (everSawEdge)
                                {
                                    DateTime maxUntil = DateTime.UtcNow.AddSeconds(8);
                                    int quietTicks = 0;
                                    List<int> curPids = profilePids;
                                    while (true)
                                    {
                                        if (nodeProc != null && nodeProc.HasExited)
                                        {
                                            KillEdgeProfileProcesses(profileDir);
                                            break;
                                        }
                                        if (curPids.Count == 0)
                                        {
                                            quietTicks++;
                                            if (quietTicks >= 2) break;
                                        }
                                        else
                                        {
                                            quietTicks = 0;
                                            if (!initialMaximized && DateTime.UtcNow < maxUntil)
                                            {
                                                initialMaximized = TryMaximizeEdgeWindow(curPids, wa.X, wa.Y, wa.Width, wa.Height);
                                            }
                                        }
                                        Thread.Sleep(200);
                                        curPids = GetEdgeProfilePids(profileDir);
                                    }
                                }
                                else if (uiProc != null && !uiProc.HasExited)
                                {
                                    uiProc.WaitForExit();
                                }
                                else
                                {
                                    MessageBox.Show(
                                        "Edge 窗口启动失败或立即退出。\n请关闭已有的 Jellyfish Tuner / Edge 窗口后重试。",
                                        "Jellyfish Tuner", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                                }
                            }
                        }
                        else
                        {
                            Process.Start(url);
                            nodeProc.WaitForExit();
                        }
                    }
                }
                finally
                {
                    PostShutdown(url, 1500);
                    if (nodeProc != null && !nodeProc.WaitForExit(2000))
                    {
                        try { KillProcessTree(nodeProc.Id); } catch { }
                        try { if (!nodeProc.HasExited) nodeProc.Kill(); } catch { }
                        try { nodeProc.WaitForExit(1000); } catch { }
                    }
                    try { if (File.Exists(readyFile)) File.Delete(readyFile); } catch { }
                    try { mutex.ReleaseMutex(); } catch { }
                }
            }
            return 0;
        }
    }
}

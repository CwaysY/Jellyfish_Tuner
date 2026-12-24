// Native Windows desktop launcher for Jellyfish Tuner.
// Starts the local Node.js backend, opens isolated Edge --app Chromium window styled cleanly,
// and tears down backend + OpenOCD on window exit without leaving orphaned processes.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace JellyfishLauncher
{
    internal static class Program
    {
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

        private const int SW_SHOWMAXIMIZED = 3;
        private const uint SWP_NOZORDER = 0x0004;
        private const uint SWP_NOACTIVATE = 0x0010;
        private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsZoomed(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        private static void EnablePerMonitorDpiAwareness()
        {
            try
            {
                if (SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) return;
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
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
                int depth = 0;
                int objEnd = -1;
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
                    else if (c == '}')
                    {
                        depth--;
                        if (depth == 0) { objEnd = i; break; }
                    }
                }
                if (objEnd < 0) return;
                int cutStart = keyIdx;
                int cutEnd = objEnd + 1;
                int after = cutEnd;
                while (after < raw.Length && char.IsWhiteSpace(raw[after])) after++;
                if (after < raw.Length && raw[after] == ',')
                {
                    cutEnd = after + 1;
                }
                else
                {
                    int before = cutStart - 1;
                    while (before >= 0 && char.IsWhiteSpace(raw[before])) before--;
                    if (before >= 0 && raw[before] == ',') cutStart = before;
                }
                string updated = raw.Remove(cutStart, cutEnd - cutStart);
                File.WriteAllText(filePath, updated, Encoding.UTF8);
            }
            catch { }
        }

        private static bool TryMaximizeEdgeWindow(List<int> pids, int targetX, int targetY, int targetW, int targetH)
        {
            var pidSet = new HashSet<uint>();
            foreach (int pid in pids) if (pid > 0) pidSet.Add((uint)pid);
            if (pidSet.Count == 0) return false;

            bool zoomed = false;
            EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
            {
                uint wpid;
                GetWindowThreadProcessId(hwnd, out wpid);
                if (!pidSet.Contains(wpid)) return true;
                if (!IsWindowVisible(hwnd)) return true;
                var cls = new StringBuilder(64);
                GetClassName(hwnd, cls, cls.Capacity);
                if (!string.Equals(cls.ToString(), "Chrome_WidgetWin_1", StringComparison.Ordinal)) return true;
                // Snap window onto the active target monitor before maximizing so stale multi-monitor bounds never stick.
                if (targetW > 200 && targetH > 200)
                {
                    SetWindowPos(hwnd, IntPtr.Zero, targetX, targetY, targetW, targetH, SWP_NOZORDER | SWP_NOACTIVATE);
                }
                ShowWindow(hwnd, SW_SHOWMAXIMIZED);
                if (IsZoomed(hwnd)) zoomed = true;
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

        [STAThread]
        private static int Main()
        {
            EnablePerMonitorDpiAwareness();
            bool createdNew;
            bool ownsMutex = false;
            using (var mutex = new Mutex(true, "Local\\JellyfishTunerSingleInstance", out createdNew))
            {
                ownsMutex = createdNew;
                if (!createdNew)
                {
                    // Allow a just-closed previous instance up to 2.5s to finish tearing down.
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

                string rootDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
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
                    // Continuously drain stderr asynchronously so the 4 KB Windows pipe can never fill
                    // and deadlock node.exe (or child tools inheriting stderr).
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
                            string txt = File.ReadAllText(readyFile, Encoding.UTF8);
                            Match m = Regex.Match(txt, "\"url\"\\s*:\\s*\"([^\"]+)\"");
                            if (m.Success)
                            {
                                url = m.Groups[1].Value;
                                break;
                            }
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
                    string edgeExe = FindEdgeExe();
                    if (!string.IsNullOrEmpty(edgeExe))
                    {
                        string profileDir = Path.Combine(rootDir, "data", "edge_profile");
                        Directory.CreateDirectory(profileDir);
                        // Clean up stale Edge processes bound to our profile so a new
                        // elevated/normal launch never hands its URL off to an old window.
                        KillEdgeProfileProcesses(profileDir);
                        Thread.Sleep(350);
                        // Clear cached monitor bounds so switching displays/DPIs always fits the current active screen.
                        RemoveJsonObjectProperty(Path.Combine(profileDir, "Default", "Preferences"), "window_placement");
                        var targetScreen = Screen.FromPoint(Cursor.Position) ?? Screen.PrimaryScreen;
                        var wa = targetScreen != null ? targetScreen.WorkingArea : new System.Drawing.Rectangle(0, 0, 1280, 720);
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
                            bool everSawEdge = false;
                            bool initialMaximized = false;
                            List<int> profilePids = new List<int>();
                            DateTime waitUntil = DateTime.UtcNow.AddSeconds(12);
                            DateTime minWaitAfterLaunch = DateTime.UtcNow.AddSeconds(3);
                            while (DateTime.UtcNow < waitUntil)
                            {
                                profilePids = GetEdgeProfilePids(profileDir);
                                if (profilePids.Count > 0)
                                {
                                    everSawEdge = true;
                                    break;
                                }
                                bool launchedExited = (uiProc == null) || uiProc.HasExited;
                                if (launchedExited && DateTime.UtcNow >= minWaitAfterLaunch) break;
                                Thread.Sleep(150);
                            }

                            if (everSawEdge)
                            {
                                // Keep backend alive while any Edge process using our profile is running,
                                // even if the initially spawned msedge.exe exited after handing off.
                                DateTime maxUntil = DateTime.UtcNow.AddSeconds(8);
                                int quietTicks = 0;
                                List<int> curPids = profilePids;
                                while (true)
                                {
                                    if (nodeProc != null && nodeProc.HasExited)
                                    {
                                        // Backend was shut down (e.g. Host_Win auto-update):
                                        // close our Edge window so the new launcher can take over.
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
                                // Fallback if WMI query is unavailable
                                uiProc.WaitForExit();
                            }
                            else
                            {
                                MessageBox.Show(
                                    "Edge 窗口启动失败或立即退出。\n请关闭已有的 Jellyfish Tuner / Edge 窗口后重试。\n" +
                                    "配置系统 PATH 不需要以管理员身份运行整个程序：普通权限运行后选择“系统环境变量”，按提示确认 UAC 授权即可。",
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

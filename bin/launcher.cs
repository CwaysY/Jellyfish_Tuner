// Native Windows desktop launcher for Jellyfish Tuner.
// Starts the local Node.js backend, opens isolated Edge --app Chromium window styled cleanly,
// and tears down backend + OpenOCD on window exit without leaving orphaned processes.
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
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

        [STAThread]
        private static int Main()
        {
            bool createdNew;
            using (var mutex = new Mutex(true, "Local\\JellyfishTunerSingleInstance", out createdNew))
            {
                if (!createdNew)
                {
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
                try
                {
                    nodeProc = Process.Start(nodePsi);
                }
                catch (Exception ex)
                {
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
                    try { err = nodeProc.StandardError.ReadToEnd(); } catch { }
                    try { if (!nodeProc.HasExited) nodeProc.Kill(); } catch { }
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
                        var uiPsi = new ProcessStartInfo
                        {
                            FileName = edgeExe,
                            Arguments = string.Format(
                                "--app=\"{0}\" --user-data-dir=\"{1}\" --window-size=1440,920 --no-first-run --no-default-browser-check",
                                url, profileDir),
                            UseShellExecute = false,
                        };
                        using (Process uiProc = Process.Start(uiPsi))
                        {
                            if (uiProc != null) uiProc.WaitForExit();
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
                    try
                    {
                        using (var wc = new WebClient())
                        {
                            wc.Headers[HttpRequestHeader.ContentType] = "application/json";
                            wc.UploadString(url + "/api/rpc", "{\"method\":\"system.shutdown\",\"params\":{}}");
                        }
                    }
                    catch { }

                    if (!nodeProc.WaitForExit(1500))
                    {
                        try { nodeProc.Kill(); } catch { }
                    }
                    try { if (File.Exists(readyFile)) File.Delete(readyFile); } catch { }
                }
            }
            return 0;
        }
    }
}

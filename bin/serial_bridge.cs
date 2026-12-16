// Native Win32/CLR 4.x JSON-line USB CDC / UART bridge using System.IO.Ports + WMI descriptions.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Ports;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace JellyfishSerialBridge
{
    internal static class Program
    {
        private static readonly object WriteLock = new object();
        private static readonly object PortLock = new object();
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };
        private static SerialPort _port;
        private static volatile bool _reading;
        private static Thread _rxThread;

        private static void Emit(object obj)
        {
            string line = Json.Serialize(obj);
            lock (WriteLock)
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        }

        private static List<Dictionary<string, string>> ListComPorts()
        {
            var names = new HashSet<string>(SerialPort.GetPortNames(), StringComparer.OrdinalIgnoreCase);
            var descMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                using (var searcher = new ManagementObjectSearcher("SELECT Name FROM Win32_PnPEntity WHERE Name LIKE '%(COM%'"))
                {
                    foreach (ManagementObject obj in searcher.Get())
                    {
                        string name = obj["Name"] as string;
                        if (string.IsNullOrEmpty(name)) continue;
                        Match m = Regex.Match(name, @"\((COM\d+)\)");
                        if (m.Success)
                        {
                            descMap[m.Groups[1].Value] = name;
                            names.Add(m.Groups[1].Value);
                        }
                    }
                }
            }
            catch { /* WMI optional */ }

            var list = new List<Dictionary<string, string>>();
            var sorted = new List<string>(names);
            sorted.Sort((a, b) =>
            {
                int na = 0, nb = 0;
                int.TryParse(a.Substring(3), out na);
                int.TryParse(b.Substring(3), out nb);
                return na.CompareTo(nb);
            });
            foreach (string p in sorted)
            {
                string desc;
                descMap.TryGetValue(p, out desc);
                list.Add(new Dictionary<string, string>
                {
                    { "port", p },
                    { "description", desc ?? "Serial Port" }
                });
            }
            return list;
        }

        // Enumerate present USB/HID PnP devices via WMI so the host can discover
        // debug probes locally without depending on PowerShell/Get-PnpDevice.

        [StructLayout(LayoutKind.Sequential)]
        private struct DevPropKey
        {
            public Guid fmtid;
            public uint pid;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SpDevInfoData
        {
            public uint cbSize;
            public Guid ClassGuid;
            public uint DevInst;
            public IntPtr Reserved;
        }

        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr SetupDiGetClassDevs(IntPtr classGuid, string enumerator, IntPtr hwndParent, uint flags);

        [DllImport("setupapi.dll", SetLastError = true)]
        private static extern bool SetupDiEnumDeviceInfo(IntPtr deviceInfoSet, uint memberIndex, ref SpDevInfoData deviceInfoData);

        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool SetupDiGetDeviceInstanceId(IntPtr deviceInfoSet, ref SpDevInfoData deviceInfoData, StringBuilder deviceInstanceId, int deviceInstanceIdSize, out int requiredSize);

        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool SetupDiGetDeviceProperty(IntPtr deviceInfoSet, ref SpDevInfoData deviceInfoData, ref DevPropKey propertyKey, out uint propertyType, byte[] propertyBuffer, uint propertyBufferSize, out uint requiredSize, uint flags);

        [DllImport("setupapi.dll", SetLastError = true)]
        private static extern bool SetupDiDestroyDeviceInfoList(IntPtr deviceInfoSet);

        private static Dictionary<string, string> GetBusReportedDescriptions()
        {
            var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            IntPtr infoSet = IntPtr.Zero;
            try
            {
                infoSet = SetupDiGetClassDevs(IntPtr.Zero, null, IntPtr.Zero, 0x2u | 0x4u);
                if (infoSet == IntPtr.Zero || infoSet == new IntPtr(-1)) return result;
                var key = new DevPropKey { fmtid = new Guid("540b947e-8b40-45bc-a8a2-6a0b894cbda2"), pid = 4 };
                var data = new SpDevInfoData();
                for (uint index = 0; ; index++)
                {
                    data.cbSize = (uint)Marshal.SizeOf(typeof(SpDevInfoData));
                    if (!SetupDiEnumDeviceInfo(infoSet, index, ref data)) break;
                    var idBuilder = new StringBuilder(512);
                    int idLen;
                    if (!SetupDiGetDeviceInstanceId(infoSet, ref data, idBuilder, idBuilder.Capacity, out idLen)) continue;
                    string instanceId = idBuilder.ToString();
                    if (!instanceId.StartsWith("USB\\", StringComparison.OrdinalIgnoreCase) &&
                        !instanceId.StartsWith("HID\\", StringComparison.OrdinalIgnoreCase)) continue;
                    var buffer = new byte[2048];
                    uint propType;
                    uint propSize;
                    if (!SetupDiGetDeviceProperty(infoSet, ref data, ref key, out propType, buffer, (uint)buffer.Length, out propSize, 0)) continue;
                    if (propSize == 0) continue;
                    int chars = (int)Math.Min(propSize, (uint)buffer.Length);
                    string desc = Encoding.Unicode.GetString(buffer, 0, chars).TrimEnd('\0');
                    if (!string.IsNullOrEmpty(desc)) result[instanceId] = desc;
                }
            }
            catch { }
            finally
            {
                if (infoSet != IntPtr.Zero && infoSet != new IntPtr(-1)) SetupDiDestroyDeviceInfoList(infoSet);
            }
            return result;
        }

        private static List<Dictionary<string, object>> ListPnpDevices()
        {
            Dictionary<string, string> busDescMap = GetBusReportedDescriptions();
            var list = new List<Dictionary<string, object>>();
            try
            {
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT Name, Description, PNPDeviceID, Manufacturer, Service, Status, ConfigManagerErrorCode, ClassGuid FROM Win32_PnPEntity"))
                {
                    foreach (ManagementObject obj in searcher.Get())
                    {
                        string pnp = Convert.ToString(obj["PNPDeviceID"]) ?? "";
                        if (pnp.Length == 0) continue;
                        if (!pnp.StartsWith("USB\\", StringComparison.OrdinalIgnoreCase) &&
                            !pnp.StartsWith("HID\\", StringComparison.OrdinalIgnoreCase)) continue;

                        int problem = 0;
                        try
                        {
                            object p = obj["ConfigManagerErrorCode"];
                            if (p != null) problem = Convert.ToInt32(p);
                        }
                        catch { }

                        string busDesc;
                        busDescMap.TryGetValue(pnp, out busDesc);

                        list.Add(new Dictionary<string, object>
                        {
                            { "name", Convert.ToString(obj["Name"]) ?? "" },
                            { "description", Convert.ToString(obj["Description"]) ?? "" },
                            { "pnpId", pnp },
                            { "manufacturer", Convert.ToString(obj["Manufacturer"]) ?? "" },
                            { "service", Convert.ToString(obj["Service"]) ?? "" },
                            { "status", Convert.ToString(obj["Status"]) ?? "" },
                            { "problem", problem },
                            { "classGuid", Convert.ToString(obj["ClassGuid"]) ?? "" },
                            { "busReportedDesc", busDesc ?? "" }
                        });
                    }
                }
            }
            catch (Exception ex)
            {
                throw new InvalidOperationException("WMI 枚举 PnP 设备失败: " + ex.Message);
            }
            return list;
        }

        private static void ClosePort()
        {
            _reading = false;
            lock (PortLock)
            {
                if (_port != null)
                {
                    try { if (_port.IsOpen) _port.Close(); } catch { }
                    try { _port.Dispose(); } catch { }
                    _port = null;
                }
            }
            if (_rxThread != null && _rxThread.IsAlive)
            {
                _rxThread.Join(300);
                _rxThread = null;
            }
        }

        private static void ReaderLoop()
        {
            byte[] buf = new byte[1024];
            while (_reading)
            {
                SerialPort p = _port;
                if (p == null || !p.IsOpen)
                {
                    Thread.Sleep(20);
                    continue;
                }
                try
                {
                    int n = p.Read(buf, 0, buf.Length);
                    if (n > 0)
                    {
                        var sb = new StringBuilder(n * 2);
                        for (int i = 0; i < n; i++) sb.Append(buf[i].ToString("x2"));
                        Emit(new Dictionary<string, object> { { "event", "rx" }, { "hex", sb.ToString() } });
                    }
                }
                catch (TimeoutException) { }
                catch (Exception)
                {
                    if (_reading)
                    {
                        _reading = false;
                        Emit(new Dictionary<string, object> { { "event", "closed" } });
                    }
                    break;
                }
            }
        }

        private static byte[] FromHex(string hex)
        {
            if (string.IsNullOrEmpty(hex) || (hex.Length % 2) != 0) throw new ArgumentException("Invalid hex");
            byte[] bytes = new byte[hex.Length / 2];
            for (int i = 0; i < bytes.Length; i++)
                bytes[i] = Convert.ToByte(hex.Substring(i * 2, 2), 16);
            return bytes;
        }

        [STAThread]
        private static int Main()
        {
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                object idObj = null;
                try
                {
                    var req = Json.Deserialize<Dictionary<string, object>>(line);
                    req.TryGetValue("id", out idObj);
                    string cmd = Convert.ToString(req["cmd"]);

                    if (cmd == "list")
                    {
                        Emit(new Dictionary<string, object> { { "id", idObj }, { "ok", true }, { "result", ListComPorts() } });
                    }
                    else if (cmd == "probes")
                    {
                        Emit(new Dictionary<string, object> { { "id", idObj }, { "ok", true }, { "result", ListPnpDevices() } });
                    }
                    else if (cmd == "open")
                    {
                        string portName = Convert.ToString(req["port"]);
                        int baud = req.ContainsKey("baud") ? Convert.ToInt32(req["baud"]) : 921600;
                        ClosePort();
                        lock (PortLock)
                        {
                            _port = new SerialPort(portName, baud, Parity.None, 8, StopBits.One)
                            {
                                ReadTimeout = 100,
                                WriteTimeout = 500,
                                DtrEnable = true,
                                RtsEnable = true,
                                ReadBufferSize = 16384
                            };
                            _port.Open();
                        }
                        _reading = true;
                        _rxThread = new Thread(ReaderLoop) { IsBackground = true };
                        _rxThread.Start();
                        Emit(new Dictionary<string, object> { { "id", idObj }, { "ok", true }, { "result", new Dictionary<string, object> { { "port", portName }, { "baud", baud } } } });
                    }
                    else if (cmd == "send")
                    {
                        byte[] data = FromHex(Convert.ToString(req["hex"]));
                        lock (PortLock)
                        {
                            if (_port == null || !_port.IsOpen) throw new InvalidOperationException("串口未打开");
                            _port.Write(data, 0, data.Length);
                        }
                        Emit(new Dictionary<string, object> { { "id", idObj }, { "ok", true }, { "result", new Dictionary<string, object> { { "sent", data.Length } } } });
                    }
                    else if (cmd == "close")
                    {
                        ClosePort();
                        Emit(new Dictionary<string, object> { { "id", idObj }, { "ok", true }, { "result", new Dictionary<string, object> { { "open", false } } } });
                    }
                    else
                    {
                        throw new InvalidOperationException("未知指令: " + cmd);
                    }
                }
                catch (Exception ex)
                {
                    Emit(new Dictionary<string, object> { { "id", idObj }, { "ok", false }, { "error", ex.Message } });
                }
            }
            ClosePort();
            return 0;
        }
    }
}

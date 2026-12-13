using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace FlowBridgeTray
{
    static class NativeJob
    {
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        public static IntPtr CreateKillOnCloseJob()
        {
            IntPtr hJob = CreateJobObject(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero) return IntPtr.Zero;

            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ptr, (uint)length);
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
            return hJob;
        }
    }

    public class TrayAppContext : ApplicationContext
    {
        private readonly string appRoot;
        private readonly string nodeExe;
        private readonly bool silentStart;
        private readonly SynchronizationContext uiCtx;

        private NotifyIcon trayIcon;
        private ToolStripMenuItem autostartMenuItem;
        private IntPtr jobHandle = IntPtr.Zero;
        private Process daemonProc;
        private Process bridgeProc;
        private volatile bool exiting = false;

        private int bridgePort = 8788;
        private int flowMcpPort = 8787;
        private int cdpPort = 9333;

        public TrayAppContext(string root, string nodePath, bool silent)
        {
            appRoot = root;
            nodeExe = nodePath;
            silentStart = silent;
            uiCtx = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

            ReadPortsFromConfig();
            InitTrayIcon();
            StartBackendServices();

            if (!silentStart)
            {
                Task.Run(() =>
                {
                    if (WaitForBridgeReady(15000))
                    {
                        uiCtx.Post(_ => OpenControlPanelWindow(), null);
                    }
                });
            }
        }

        private string ConfigFilePath
        {
            get { return Path.Combine(appRoot, "data", "config.json"); }
        }

        private string StartupLnkPath
        {
            get
            {
                string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
                return Path.Combine(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "FlowBridge.lnk");
            }
        }

        private void ReadPortsFromConfig()
        {
            try
            {
                if (!File.Exists(ConfigFilePath)) return;
                string txt = File.ReadAllText(ConfigFilePath, Encoding.UTF8);
                int p;
                if (TryExtractInt(txt, "port", out p)) bridgePort = p;
                if (TryExtractInt(txt, "flowMcpPort", out p)) flowMcpPort = p;
                if (TryExtractInt(txt, "cdpPort", out p)) cdpPort = p;
            }
            catch { }
        }

        private bool ShouldCloseBrowserOnExit()
        {
            try
            {
                if (!File.Exists(ConfigFilePath)) return false;
                string txt = File.ReadAllText(ConfigFilePath, Encoding.UTF8);
                return Regex.IsMatch(txt, "\"closeBrowserOnExit\"\\s*:\\s*true", RegexOptions.IgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        private static bool TryExtractInt(string json, string key, out int value)
        {
            value = 0;
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(\\d+)");
            return m.Success && int.TryParse(m.Groups[1].Value, out value);
        }

        private static string FindChromiumBrowser(string customPath)
        {
            var list = new List<string>();
            if (!string.IsNullOrWhiteSpace(customPath)) list.Add(customPath);
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

            list.Add(Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe"));
            list.Add(Path.Combine(pf86, "Google", "Chrome", "Application", "chrome.exe"));
            list.Add(Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe"));
            list.Add(Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe"));
            list.Add(Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe"));
            list.Add(Path.Combine(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));
            list.Add(Path.Combine(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));

            foreach (var p in list)
            {
                if (!string.IsNullOrWhiteSpace(p) && File.Exists(p)) return p;
            }
            return null;
        }

        private Icon LoadAppIcon()
        {
            try
            {
                string ico = Path.Combine(appRoot, "tray", "app.ico");
                if (File.Exists(ico)) return new Icon(ico);
                return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                return SystemIcons.Application;
            }
        }

        private void InitTrayIcon()
        {
            var menu = new ContextMenuStrip();

            var openItem = new ToolStripMenuItem("打开控制面板");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += (s, e) => OpenControlPanelWindow();

            var openFlowItem = new ToolStripMenuItem("打开 Flow 浏览器 / 去登录");
            openFlowItem.Click += (s, e) => Task.Run(() => PostLocalApi("/api/panel/open-flow"));

            var openOutItem = new ToolStripMenuItem("打开出图文件夹");
            openOutItem.Click += (s, e) => Task.Run(() => PostLocalApi("/api/panel/open-output"));

            autostartMenuItem = new ToolStripMenuItem("开机自动静默启动");
            autostartMenuItem.CheckOnClick = false;
            autostartMenuItem.Click += (s, e) => ToggleAutostart();

            var restartItem = new ToolStripMenuItem("重启后台服务 (8787 + 8788)");
            restartItem.Click += (s, e) => RestartBackendServices();

            var exitItem = new ToolStripMenuItem("彻底退出（关闭所有监听）");
            exitItem.ForeColor = Color.FromArgb(200, 35, 51);
            exitItem.Click += (s, e) => ShutdownAllAndExit();

            menu.Items.Add(openItem);
            menu.Items.Add(openFlowItem);
            menu.Items.Add(openOutItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(autostartMenuItem);
            menu.Items.Add(restartItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            menu.Opening += (s, e) =>
            {
                autostartMenuItem.Checked = File.Exists(StartupLnkPath);
            };

            trayIcon = new NotifyIcon
            {
                Icon = LoadAppIcon(),
                Text = "FlowBridge · NB3 本地网关 (127.0.0.1:" + bridgePort + ")",
                ContextMenuStrip = menu,
                Visible = true,
            };

            trayIcon.MouseClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left) OpenControlPanelWindow();
            };

            if (!silentStart)
            {
                trayIcon.ShowBalloonTip(2500, "FlowBridge 已启动", "本地网关运行于 http://127.0.0.1:" + bridgePort + "/\n左键图标打开面板，右键可彻底退出。", ToolTipIcon.Info);
            }
        }

        private void ToggleAutostart()
        {
            bool next = !File.Exists(StartupLnkPath);
            Task.Run(() =>
            {
                PostLocalApi("/api/panel/autostart", "{\"enabled\":" + (next ? "true" : "false") + "}");
                uiCtx.Post(_ =>
                {
                    autostartMenuItem.Checked = File.Exists(StartupLnkPath);
                    trayIcon.ShowBalloonTip(2000, "FlowBridge", autostartMenuItem.Checked ? "已开启开机自动静默启动" : "已取消开机自启", ToolTipIcon.Info);
                }, null);
            });
        }

        private void StartBackendServices()
        {
            ReadPortsFromConfig();
            if (jobHandle == IntPtr.Zero)
            {
                jobHandle = NativeJob.CreateKillOnCloseJob();
            }

            string daemonScript = Path.Combine(appRoot, "app", "flow-daemon.mjs");
            string serverScript = Path.Combine(appRoot, "app", "server.mjs");

            daemonProc = SpawnManagedNode(daemonScript, false);
            Thread.Sleep(500);
            bridgeProc = SpawnManagedNode(serverScript, true);
        }

        private Process SpawnManagedNode(string scriptPath, bool watchShutdownSignal)
        {
            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + scriptPath + "\"",
                WorkingDirectory = appRoot,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = watchShutdownSignal,
                RedirectStandardError = watchShutdownSignal,
                StandardOutputEncoding = watchShutdownSignal ? Encoding.UTF8 : null,
                StandardErrorEncoding = watchShutdownSignal ? Encoding.UTF8 : null,
            };

            var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            if (watchShutdownSignal)
            {
                proc.OutputDataReceived += (s, e) =>
                {
                    if (e.Data != null && e.Data.Contains("@@FLOWBRIDGE_SHUTDOWN@@"))
                    {
                        uiCtx.Post(_ => ShutdownAllAndExit(), null);
                    }
                };
            }

            proc.Start();
            if (jobHandle != IntPtr.Zero)
            {
                NativeJob.AssignProcessToJobObject(jobHandle, proc.Handle);
            }
            if (watchShutdownSignal)
            {
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
            }
            return proc;
        }

        private void StopManagedProcesses()
        {
            KillProcessSafe(bridgeProc);
            bridgeProc = null;
            KillProcessSafe(daemonProc);
            daemonProc = null;

            if (jobHandle != IntPtr.Zero)
            {
                NativeJob.CloseHandle(jobHandle);
                jobHandle = IntPtr.Zero;
            }
        }

        private static void KillProcessSafe(Process p)
        {
            if (p == null) return;
            try
            {
                if (!p.HasExited)
                {
                    p.Kill();
                    p.WaitForExit(1500);
                }
            }
            catch { }
            finally
            {
                try { p.Dispose(); } catch { }
            }
        }

        private void RestartBackendServices()
        {
            StopManagedProcesses();
            Thread.Sleep(400);
            StartBackendServices();
            trayIcon.ShowBalloonTip(2000, "FlowBridge", "后台服务（8787 + 8788）已重启完成", ToolTipIcon.Info);
        }

        private bool WaitForBridgeReady(int timeoutMs)
        {
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs && !exiting)
            {
                try
                {
                    var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + bridgePort + "/health");
                    req.Timeout = 1200;
                    using (var resp = (HttpWebResponse)req.GetResponse())
                    {
                        if ((int)resp.StatusCode == 200) return true;
                    }
                }
                catch { }
                Thread.Sleep(250);
            }
            return false;
        }

        private void PostLocalApi(string path, string jsonBody = "{}")
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + bridgePort + path);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Timeout = 10000;
                byte[] data = Encoding.UTF8.GetBytes(jsonBody);
                req.ContentLength = data.Length;
                using (var stream = req.GetRequestStream())
                {
                    stream.Write(data, 0, data.Length);
                }
                using (req.GetResponse()) { }
            }
            catch { }
        }

        private void OpenControlPanelWindow()
        {
            string url = "http://127.0.0.1:" + bridgePort + "/";
            string browser = FindChromiumBrowser("");
            if (!string.IsNullOrEmpty(browser))
            {
                try
                {
                    string panelProfile = Path.Combine(appRoot, "data", "panel-window-profile");
                    Directory.CreateDirectory(panelProfile);
                    var psi = new ProcessStartInfo
                    {
                        FileName = browser,
                        Arguments = "--app=" + url + " --window-size=880,780 --user-data-dir=\"" + panelProfile + "\" --no-first-run --no-default-browser-check",
                        UseShellExecute = false,
                    };
                    Process.Start(psi);
                    return;
                }
                catch { }
            }
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch { }
        }

        private void CloseDedicatedFlowBrowserIfConfigured()
        {
            if (!ShouldCloseBrowserOnExit()) return;
            try
            {
                // 仅通过 9333 端口关闭 FlowBridge 专用的独立 Flow 浏览器，绝不误杀用户日常浏览器
                string closer = "const r=await fetch('http://127.0.0.1:" + cdpPort + "/json/version').catch(()=>null);" +
                    "if(r&&r.ok){const d=await r.json();if(d.webSocketDebuggerUrl){const ws=new WebSocket(d.webSocketDebuggerUrl);" +
                    "await new Promise((ok,fail)=>{ws.onopen=ok;ws.onerror=fail;});" +
                    "ws.send(JSON.stringify({id:1,method:'Browser.close'}));await new Promise(x=>setTimeout(x,300));ws.close();}}";
                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "--input-type=module -e \"" + closer + "\"",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                };
                using (var p = Process.Start(psi))
                {
                    p.WaitForExit(3000);
                }
            }
            catch { }
        }

        public void ShutdownAllAndExit()
        {
            if (exiting) return;
            exiting = true;

            try
            {
                if (trayIcon != null)
                {
                    trayIcon.Visible = false;
                    trayIcon.Dispose();
                    trayIcon = null;
                }
            }
            catch { }

            StopManagedProcesses();
            CloseDedicatedFlowBrowserIfConfigured();
            Application.Exit();
        }
    }

    static class Program
    {
        private static string FindNodeExecutable(string appRoot)
        {
            // 1. 便携内置 Node（发给没装 Node 的朋友也能直接跑）
            string bundled = Path.Combine(appRoot, "runtime", "node", "node.exe");
            if (File.Exists(bundled)) return bundled;

            // 2. 系统标准安装路径
            string pfNode = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            if (File.Exists(pfNode)) return pfNode;

            // 3. PATH 环境变量查找
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var dir in pathEnv.Split(';'))
            {
                try
                {
                    string candidate = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            return null;
        }

        private static void OpenPanelDirect(string appRoot)
        {
            string url = "http://127.0.0.1:8788/";
            try
            {
                string cfg = Path.Combine(appRoot, "data", "config.json");
                if (File.Exists(cfg))
                {
                    var m = Regex.Match(File.ReadAllText(cfg, Encoding.UTF8), "\"port\"\\s*:\\s*(\\d+)");
                    if (m.Success) url = "http://127.0.0.1:" + m.Groups[1].Value + "/";
                }
            }
            catch { }

            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string[] browsers = {
                Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
            };
            foreach (var b in browsers)
            {
                if (File.Exists(b))
                {
                    string panelProfile = Path.Combine(appRoot, "data", "panel-window-profile");
                    Directory.CreateDirectory(panelProfile);
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = b,
                        Arguments = "--app=" + url + " --window-size=880,780 --user-data-dir=\"" + panelProfile + "\" --no-first-run --no-default-browser-check",
                        UseShellExecute = false,
                    });
                    return;
                }
            }
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }

        [STAThread]
        static void Main(string[] args)
        {
            string appRoot = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            bool silent = false;
            foreach (var a in args)
            {
                if (string.Equals(a, "--silent", StringComparison.OrdinalIgnoreCase)) silent = true;
            }

            bool createdNew;
            using (var mutex = new Mutex(true, "Local\\FlowBridge_SingleInstance_Mutex_v1", out createdNew))
            {
                if (!createdNew)
                {
                    // 已在后台运行：不再重复起实例，直接唤起控制面板窗口
                    if (!silent) OpenPanelDirect(appRoot);
                    return;
                }

                string nodeExe = FindNodeExecutable(appRoot);
                if (string.IsNullOrEmpty(nodeExe))
                {
                    MessageBox.Show(
                        "未检测到 Node.js 运行环境。\n\n请先安装 Node.js 22+（https://nodejs.org/），或使用包含内置 runtime\\node\\node.exe 的完整绿色分享包。",
                        "FlowBridge 启动失败",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                var ctx = new TrayAppContext(appRoot, nodeExe, silent);
                AppDomain.CurrentDomain.ProcessExit += (s, e) => ctx.ShutdownAllAndExit();
                Application.Run(ctx);
            }
        }
    }
}

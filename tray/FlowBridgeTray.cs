using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace FlowBridgeTray
{
    static class NativeWin32
    {
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        public const int DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 = 19;
        public const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        public const int DWMWA_CAPTION_COLOR = 35;
        public const int DWMWA_TEXT_COLOR = 36;
        public static readonly IntPtr HWND_BROADCAST = new IntPtr(0xFFFF);
        public static readonly uint WM_SHOW_FLOWBRIDGE = RegisterWindowMessage("FLOWBRIDGE_SHOW_PANEL_V1_1");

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

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool SetDllDirectory(string lpPathName);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern uint RegisterWindowMessage(string lpString);

        [DllImport("user32.dll")]
        public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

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

        public static bool IsSystemLightTheme()
        {
            try
            {
                object val = Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 0);
                return val is int && (int)val == 1;
            }
            catch { return false; }
        }

        public static void ApplyWindowTheme(IntPtr handle, bool isDark)
        {
            try
            {
                int enabled = isDark ? 1 : 0;
                DwmSetWindowAttribute(handle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref enabled, sizeof(int));
                DwmSetWindowAttribute(handle, DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1, ref enabled, sizeof(int));
                // Windows 11 精确标题栏色彩 (COLORREF = 0x00BBGGRR)
                // Dark: #0e1117 -> 0x0017110E, Light: #f4f6fa -> 0x00FAF6F4
                int captionColor = isDark ? 0x0017110E : 0x00FAF6F4;
                int textColor = isDark ? 0x00FAF2EE : 0x00261913;
                DwmSetWindowAttribute(handle, DWMWA_CAPTION_COLOR, ref captionColor, sizeof(int));
                DwmSetWindowAttribute(handle, DWMWA_TEXT_COLOR, ref textColor, sizeof(int));
            }
            catch { }
        }
    }

    public enum CloseChoice { Cancel, ExitApp, HideToTray }

    // 精致双主题关闭确认弹窗（A. 彻底退出软件 / B. 隐藏到系统托盘）
    public class ClosePromptDialog : Form
    {
        public CloseChoice Choice { get; private set; }
        public bool RememberChoice { get { return chkRemember.Checked; } }
        private readonly bool isDark;
        private CheckBox chkRemember;

        public ClosePromptDialog(Icon appIcon, bool darkTheme)
        {
            isDark = darkTheme;
            Choice = CloseChoice.Cancel;
            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            Text = "关闭 FlowBridge";
            Icon = appIcon;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterParent;
            ClientSize = new Size(448, 224);
            BackColor = isDark ? Color.FromArgb(18, 22, 31) : Color.FromArgb(247, 249, 252);
            ForeColor = isDark ? Color.FromArgb(238, 242, 250) : Color.FromArgb(19, 25, 38);
            Font = new Font("Microsoft YaHei UI", 9.5f);

            var lblTitle = new Label
            {
                Text = "点击关闭按钮时，你希望执行哪项操作？",
                Location = new Point(22, 18),
                Size = new Size(396, 24),
                Font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Bold),
                ForeColor = isDark ? Color.FromArgb(238, 242, 250) : Color.FromArgb(19, 25, 38),
            };

            var lblSub = new Label
            {
                Text = "选「隐藏到托盘」后软件会继续在右下角后台运行，随时可重新打开；\n选「彻底退出」会立即关闭 8787 / 8788 本地监听与全部子进程。",
                Location = new Point(22, 46),
                Size = new Size(396, 38),
                Font = new Font("Microsoft YaHei UI", 8.5f),
                ForeColor = isDark ? Color.FromArgb(154, 164, 188) : Color.FromArgb(82, 96, 119),
            };

            var btnHide = new Button
            {
                Text = "B. 隐藏到导航栏右下角托盘（推荐）",
                Location = new Point(22, 94),
                Size = new Size(396, 36),
                FlatStyle = FlatStyle.Flat,
                BackColor = isDark ? Color.FromArgb(88, 118, 244) : Color.FromArgb(59, 99, 246),
                ForeColor = Color.White,
                Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold),
                Cursor = Cursors.Hand,
            };
            btnHide.FlatAppearance.BorderSize = 0;
            btnHide.Click += (s, e) => { Choice = CloseChoice.HideToTray; Close(); };

            var btnExit = new Button
            {
                Text = "A. 彻底退出软件（关闭网关与后台服务）",
                Location = new Point(22, 138),
                Size = new Size(396, 34),
                FlatStyle = FlatStyle.Flat,
                BackColor = isDark ? Color.FromArgb(52, 24, 30) : Color.FromArgb(254, 242, 242),
                ForeColor = isDark ? Color.FromArgb(255, 138, 145) : Color.FromArgb(196, 43, 56),
                Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular),
                Cursor = Cursors.Hand,
            };
            btnExit.FlatAppearance.BorderColor = isDark ? Color.FromArgb(150, 62, 70) : Color.FromArgb(245, 183, 188);
            btnExit.FlatAppearance.BorderSize = 1;
            btnExit.Click += (s, e) => { Choice = CloseChoice.ExitApp; Close(); };

            chkRemember = new CheckBox
            {
                Text = "记住本次选择，下次不再提示（可随时在设置页改回）",
                Location = new Point(24, 180),
                Size = new Size(396, 22),
                Font = new Font("Microsoft YaHei UI", 8.5f),
                ForeColor = isDark ? Color.FromArgb(154, 164, 188) : Color.FromArgb(82, 96, 119),
            };

            Controls.Add(lblTitle);
            Controls.Add(lblSub);
            Controls.Add(btnHide);
            Controls.Add(btnExit);
            Controls.Add(chkRemember);

            AcceptButton = btnHide;
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            NativeWin32.ApplyWindowTheme(Handle, isDark);
        }
    }

    // 原生双主题 WebView2 主控面板窗体
    public class MainPanelForm : Form
    {
        private readonly TrayAppContext owner;
        private readonly string appRoot;
        private string panelUrl;
        private WebView2 webView;
        private bool webInitialized = false;
        private bool allowRealClose = false;
        private bool isDarkTheme = true;

        public MainPanelForm(TrayAppContext ctx, string root, string url, Icon appIcon, bool darkTheme)
        {
            owner = ctx;
            appRoot = root;
            panelUrl = url;
            isDarkTheme = darkTheme;

            Text = "FlowBridge · Nano Banana 本地网关";
            Icon = appIcon;
            StartPosition = FormStartPosition.CenterScreen;
            float scale = 1.0f;
            try
            {
                using (var g = CreateGraphics()) scale = Math.Max(1.0f, g.DpiX / 96.0f);
            }
            catch { }
            var work = Screen.PrimaryScreen.WorkingArea;
            int targetW = Math.Min((int)(940 * scale), (int)(work.Width * 0.90));
            int targetH = Math.Min((int)(760 * scale), (int)(work.Height * 0.90));
            ClientSize = new Size(targetW, targetH);
            MinimumSize = new Size(Math.Min((int)(780 * scale), targetW), Math.Min((int)(580 * scale), targetH));
            BackColor = isDarkTheme ? Color.FromArgb(14, 17, 23) : Color.FromArgb(244, 246, 250);
            ForeColor = isDarkTheme ? Color.FromArgb(238, 242, 250) : Color.FromArgb(19, 25, 38);

            webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = isDarkTheme ? Color.FromArgb(255, 14, 17, 23) : Color.FromArgb(255, 244, 246, 250),
            };
            Controls.Add(webView);
        }

        public void SetTheme(bool darkTheme)
        {
            isDarkTheme = darkTheme;
            BackColor = isDarkTheme ? Color.FromArgb(14, 17, 23) : Color.FromArgb(244, 246, 250);
            ForeColor = isDarkTheme ? Color.FromArgb(238, 242, 250) : Color.FromArgb(19, 25, 38);
            try { webView.DefaultBackgroundColor = BackColor; } catch { }
            if (IsHandleCreated) NativeWin32.ApplyWindowTheme(Handle, isDarkTheme);
        }

        public void NavigateToUrl(string url)
        {
            panelUrl = url;
            try
            {
                if (webInitialized && webView.CoreWebView2 != null) webView.CoreWebView2.Navigate(panelUrl);
            }
            catch { }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            NativeWin32.ApplyWindowTheme(Handle, isDarkTheme);
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            NativeWin32.ApplyWindowTheme(Handle, isDarkTheme);
            await EnsureWebViewLoadedAsync();
        }

        public async Task EnsureWebViewLoadedAsync()
        {
            if (webInitialized) return;
            webInitialized = true;
            try
            {
                string userDataDir = Path.Combine(appRoot, "data", "webview2-profile");
                Directory.CreateDirectory(userDataDir);
                var env = await CoreWebView2Environment.CreateAsync(null, userDataDir);
                await webView.EnsureCoreWebView2Async(env);
                webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;
                webView.CoreWebView2.Settings.AreDevToolsEnabled = true;
                webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
                webView.CoreWebView2.Navigate(panelUrl);
            }
            catch (Exception ex)
            {
                webInitialized = false;
                // 若极端环境缺 WebView2 Runtime，回退默认浏览器打开不让软件卡死
                try { Process.Start(new ProcessStartInfo(panelUrl) { UseShellExecute = true }); } catch { }
                MessageBox.Show("内置 WebView2 视图初始化失败，已改为外部浏览器打开控制面板。\n" + ex.Message, "FlowBridge", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        public void ShowAndActivate()
        {
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            NativeWin32.SetForegroundWindow(Handle);
        }

        public void ForceClose()
        {
            allowRealClose = true;
            try { Close(); } catch { }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == (int)NativeWin32.WM_SHOW_FLOWBRIDGE)
            {
                ShowAndActivate();
                return;
            }
            base.WndProc(ref m);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (allowRealClose || e.CloseReason == CloseReason.ApplicationExitCall || e.CloseReason == CloseReason.WindowsShutDown)
            {
                base.OnFormClosing(e);
                return;
            }

            // 拦截用户点击右上角 ×，按配置弹出 A/B 二选一深色弹窗
            e.Cancel = true;
            string action = owner.ReadCloseAction();

            if (action == "hide")
            {
                Hide();
                return;
            }
            if (action == "exit")
            {
                owner.ShutdownAllAndExit();
                return;
            }

            using (var dlg = new ClosePromptDialog(Icon, isDarkTheme))
            {
                dlg.ShowDialog(this);
                if (dlg.Choice == CloseChoice.HideToTray)
                {
                    if (dlg.RememberChoice) owner.SaveCloseActionAsync("hide");
                    Hide();
                    owner.ShowHiddenBalloon();
                }
                else if (dlg.Choice == CloseChoice.ExitApp)
                {
                    if (dlg.RememberChoice) owner.SaveCloseActionAsync("exit");
                    owner.ShutdownAllAndExit();
                }
            }
        }
    }

    public class TrayAppContext : ApplicationContext
    {
        private readonly string appRoot;
        private readonly string nodeExe;
        private readonly bool silentStart;
        private readonly SynchronizationContext uiCtx;
        private readonly Icon appIcon;

        private NotifyIcon trayIcon;
        private ToolStripMenuItem autostartMenuItem;
        private MainPanelForm mainForm;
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
            appIcon = LoadAppIcon();
            InitTrayIcon();
            StartBackendServices();

            // 预创建原生双主题窗口句柄（以便接收单实例唤醒广播消息，哪怕 --silent 静默启动也能响应双击唤醒！）
            mainForm = new MainPanelForm(this, appRoot, "http://127.0.0.1:" + bridgePort + "/", appIcon, ResolveIsDarkTheme());
            var _ensureHandle = mainForm.Handle;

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

        private string ConfigFilePath { get { return Path.Combine(appRoot, "data", "config.json"); } }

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

        public string ReadCloseAction()
        {
            try
            {
                if (!File.Exists(ConfigFilePath)) return "ask";
                string txt = File.ReadAllText(ConfigFilePath, Encoding.UTF8);
                var m = Regex.Match(txt, "\"closeAction\"\\s*:\\s*\"(ask|hide|exit)\"", RegexOptions.IgnoreCase);
                return m.Success ? m.Groups[1].Value.ToLowerInvariant() : "ask";
            }
            catch { return "ask"; }
        }

        public bool ResolveIsDarkTheme(string overrideMode = null)
        {
            string mode = overrideMode;
            if (string.IsNullOrEmpty(mode))
            {
                try
                {
                    if (File.Exists(ConfigFilePath))
                    {
                        string txt = File.ReadAllText(ConfigFilePath, Encoding.UTF8);
                        var m = Regex.Match(txt, "\"theme\"\\s*:\\s*\"(dark|light|system)\"", RegexOptions.IgnoreCase);
                        if (m.Success) mode = m.Groups[1].Value.ToLowerInvariant();
                    }
                }
                catch { }
            }
            if (mode == "light") return false;
            if (mode == "system") return !NativeWin32.IsSystemLightTheme();
            return true;
        }

        public void SaveCloseActionAsync(string action)
        {
            Task.Run(() => PostLocalApi("/api/panel/config", "{\"closeAction\":\"" + action + "\"}"));
        }

        private bool ShouldCloseBrowserOnExit()
        {
            try
            {
                if (!File.Exists(ConfigFilePath)) return false;
                string txt = File.ReadAllText(ConfigFilePath, Encoding.UTF8);
                return Regex.IsMatch(txt, "\"closeBrowserOnExit\"\\s*:\\s*true", RegexOptions.IgnoreCase);
            }
            catch { return false; }
        }

        private static bool TryExtractInt(string json, string key, out int value)
        {
            value = 0;
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(\\d+)");
            return m.Success && int.TryParse(m.Groups[1].Value, out value);
        }

        private Icon LoadAppIcon()
        {
            try
            {
                string ico = Path.Combine(appRoot, "tray", "app.ico");
                if (File.Exists(ico)) return new Icon(ico);
                return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch { return SystemIcons.Application; }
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

            menu.Opening += (s, e) => { autostartMenuItem.Checked = File.Exists(StartupLnkPath); };

            trayIcon = new NotifyIcon
            {
                Icon = appIcon,
                Text = "FlowBridge v1.3 · NB3 本地网关 (:" + bridgePort + ")",
                ContextMenuStrip = menu,
                Visible = true,
            };

            trayIcon.MouseClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left) OpenControlPanelWindow();
            };
        }

        public void ShowHiddenBalloon()
        {
            try
            {
                if (trayIcon != null)
                {
                    trayIcon.ShowBalloonTip(2000, "FlowBridge 已隐藏到右下角托盘", "网关继续在后台运行；左键点击 FB 图标可重新打开，右键可彻底退出。", ToolTipIcon.Info);
                }
            }
            catch { }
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
                    trayIcon.ShowBalloonTip(1800, "FlowBridge", autostartMenuItem.Checked ? "已开启开机自动静默启动" : "已取消开机自启", ToolTipIcon.Info);
                }, null);
            });
        }

        private void StartBackendServices()
        {
            ReadPortsFromConfig();
            if (jobHandle == IntPtr.Zero) jobHandle = NativeWin32.CreateKillOnCloseJob();

            daemonProc = SpawnManagedNode(Path.Combine(appRoot, "app", "flow-daemon.mjs"), false);
            Thread.Sleep(450);
            bridgeProc = SpawnManagedNode(Path.Combine(appRoot, "app", "server.mjs"), true);
        }

        private Process SpawnManagedNode(string scriptPath, bool watchSignals)
        {
            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + scriptPath + "\"",
                WorkingDirectory = appRoot,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = watchSignals,
                RedirectStandardError = watchSignals,
                StandardOutputEncoding = watchSignals ? Encoding.UTF8 : null,
                StandardErrorEncoding = watchSignals ? Encoding.UTF8 : null,
            };

            var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            if (watchSignals)
            {
                proc.OutputDataReceived += (s, e) =>
                {
                    if (e.Data == null) return;
                    if (e.Data.Contains("@@FLOWBRIDGE_SHUTDOWN@@")) uiCtx.Post(_ => ShutdownAllAndExit(), null);
                    else if (e.Data.Contains("@@FLOWBRIDGE_HIDE@@")) uiCtx.Post(_ => { if (mainForm != null) mainForm.Hide(); ShowHiddenBalloon(); }, null);
                    else if (e.Data.Contains("@@FLOWBRIDGE_RESTART@@")) uiCtx.Post(_ => RestartBackendServices(), null);
                    else
                    {
                        var tm = Regex.Match(e.Data, "@@FLOWBRIDGE_THEME:(dark|light|system)@@", RegexOptions.IgnoreCase);
                        if (tm.Success)
                        {
                            string mode = tm.Groups[1].Value.ToLowerInvariant();
                            uiCtx.Post(_ => { if (mainForm != null && !mainForm.IsDisposed) mainForm.SetTheme(ResolveIsDarkTheme(mode)); }, null);
                        }
                    }
                };
            }

            proc.Start();
            if (jobHandle != IntPtr.Zero) NativeWin32.AssignProcessToJobObject(jobHandle, proc.Handle);
            if (watchSignals)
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
                NativeWin32.CloseHandle(jobHandle);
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
            Task.Run(() =>
            {
                if (WaitForBridgeReady(15000))
                {
                    uiCtx.Post(_ =>
                    {
                        if (mainForm != null && !mainForm.IsDisposed)
                        {
                            mainForm.NavigateToUrl("http://127.0.0.1:" + bridgePort + "/");
                        }
                    }, null);
                }
            });
            trayIcon.ShowBalloonTip(2000, "FlowBridge", "后台服务（:" + flowMcpPort + " + :" + bridgePort + "）已重启", ToolTipIcon.Info);
        }

        private bool WaitForBridgeReady(int timeoutMs)
        {
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs && !exiting)
            {
                try
                {
                    var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + bridgePort + "/health");
                    req.Timeout = 1000;
                    using (var resp = (HttpWebResponse)req.GetResponse())
                    {
                        if ((int)resp.StatusCode == 200) return true;
                    }
                }
                catch { }
                Thread.Sleep(220);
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
                using (var stream = req.GetRequestStream()) stream.Write(data, 0, data.Length);
                using (req.GetResponse()) { }
            }
            catch { }
        }

        public void OpenControlPanelWindow()
        {
            if (mainForm == null || mainForm.IsDisposed)
            {
                mainForm = new MainPanelForm(this, appRoot, "http://127.0.0.1:" + bridgePort + "/", appIcon, ResolveIsDarkTheme());
            }
            mainForm.ShowAndActivate();
        }

        private void CloseDedicatedFlowBrowserIfConfigured()
        {
            if (!ShouldCloseBrowserOnExit()) return;
            try
            {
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
                using (var p = Process.Start(psi)) p.WaitForExit(3000);
            }
            catch { }
        }

        public void ShutdownAllAndExit()
        {
            if (exiting) return;
            exiting = true;

            try { if (mainForm != null && !mainForm.IsDisposed) mainForm.ForceClose(); } catch { }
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
            string bundled = Path.Combine(appRoot, "runtime", "node", "node.exe");
            if (File.Exists(bundled)) return bundled;
            string pfNode = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            if (File.Exists(pfNode)) return pfNode;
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

        [STAThread]
        static void Main(string[] args)
        {
            try { NativeWin32.SetProcessDPIAware(); } catch { }

            string appRoot = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            string wvDir = Path.Combine(appRoot, "tray", "webview2");
            if (Directory.Exists(wvDir))
            {
                NativeWin32.SetDllDirectory(wvDir);
                AppDomain.CurrentDomain.AssemblyResolve += (sender, ev) =>
                {
                    string name = new AssemblyName(ev.Name).Name + ".dll";
                    string candidate = Path.Combine(wvDir, name);
                    return File.Exists(candidate) ? Assembly.LoadFrom(candidate) : null;
                };
            }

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
                    // 已在后台运行：发送广播消息唤醒已运行实例的原生深色窗口
                    if (!silent)
                    {
                        NativeWin32.PostMessage(NativeWin32.HWND_BROADCAST, NativeWin32.WM_SHOW_FLOWBRIDGE, IntPtr.Zero, IntPtr.Zero);
                    }
                    return;
                }

                string nodeExe = FindNodeExecutable(appRoot);
                if (string.IsNullOrEmpty(nodeExe))
                {
                    MessageBox.Show(
                        "未检测到 Node.js 运行环境。\n\n请安装 Node.js 22+（https://nodejs.org/），或下载 Releases 中的绿色免装版压缩包。",
                        "FlowBridge 启动失败",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                RunApp(appRoot, nodeExe, silent);
            }
        }

        // 分离加载避免 JIT 在 AssemblyResolve 注册前解析 WebView2 类型
        private static void RunApp(string appRoot, string nodeExe, bool silent)
        {
            var ctx = new TrayAppContext(appRoot, nodeExe, silent);
            AppDomain.CurrentDomain.ProcessExit += (s, e) => ctx.ShutdownAllAndExit();
            Application.Run(ctx);
        }
    }
}

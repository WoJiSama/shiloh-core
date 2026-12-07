using System.ComponentModel;
using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Timer = System.Windows.Forms.Timer;

namespace ShilohCompanion;

internal sealed class CompanionForm : Form
{
    private const int DropShadow = 0x20000;
    private const int WmHotkey = 0x0312;
    private const uint WmNcLeftButtonDown = 0x00a1;
    private const int HtCaption = 2;
    private const int HotkeyId = 1;
    private const uint ModAlt = 0x0001;
    private const uint ModControl = 0x0002;
    private const uint ModNoRepeat = 0x4000;
    private const uint VkSpace = 0x20;
    private const uint VkOem3 = 0xC0;
    private static readonly HotkeyPreset[] HotkeyPresets =
    {
        new("alt_grave", "Alt+`", "Alt + `（Esc 下方波浪键，推荐）", ModAlt, VkOem3),
        new("ctrl_alt_k", "Ctrl+Alt+K", "Ctrl + Alt + K", ModControl | ModAlt, (uint)'K'),
        new("ctrl_alt_s", "Ctrl+Alt+S", "Ctrl + Alt + S", ModControl | ModAlt, (uint)'S'),
        new("alt_q", "Alt+Q", "Alt + Q", ModAlt, (uint)'Q'),
        new("alt_space", "Alt+Space", "Alt + Space", ModAlt, VkSpace),
    };
    private const uint GaRootOwner = 3;
    private const int DwmUseImmersiveDarkMode = 20;
    private const int DwmWindowCornerPreference = 33;
    private const int DwmBorderColor = 34;
    private const int DwmRound = 2;
    private const string FocusScript = "window.__shilohFocusInput && window.__shilohFocusInput()";
    private const string LoadingText = "正在连接本机 Shiloh 节点…";
    private const string LoadingHtml = """
        <!doctype html><html lang="zh-CN"><meta charset="utf-8">
        <style>
        html { color-scheme: dark; background: #0e1118; color: #cbd5e1; font: 14px 'Segoe UI', sans-serif; }
        body { margin: 0; min-height: 100vh; display: grid; place-items: center; }
        </style><body><span role="status">正在连接本机 Shiloh 节点…</span></body></html>
        """;
    private static readonly Color Background = Color.FromArgb(0x0e, 0x11, 0x18);

    private readonly string stateDir;
    private readonly string sessionFile;
    private readonly RegisteredWaitHandle toggleWaitHandle;
    private readonly RegisteredWaitHandle stopWaitHandle;
    private readonly Label status = new()
    {
        Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter,
        Text = LoadingText, ForeColor = Color.FromArgb(0xcb, 0xd5, 0xe1),
    };
    private readonly WebView2 webView = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Background, Visible = false };
    private readonly Timer sessionTimer = new() { Interval = 2500 };
    private readonly Timer hideTimer = new() { Interval = 120 };
    private readonly NotifyIcon tray;
    private readonly Icon trayIcon;
    private readonly ContextMenuStrip trayMenu = new();
    private readonly ToolStripMenuItem summonItem;
    private readonly ToolStripMenuItem hubItem;
    private readonly ToolStripMenuItem hotkeyMenu;
    private readonly Dictionary<string, ToolStripMenuItem> hotkeyItems = new();
    private FileSystemWatcher? sessionWatcher;
    private Session? session;
    private bool hotkeyRegistered;
    private HotkeyPreset? activePreset;
    private string activeHotkey = "Alt+`";
    private bool pinned;
    private bool dragging;
    private bool showingLoading;
    private bool closing;
    private ulong navigationId;

    public CompanionForm(string stateDir, string sessionFile, EventWaitHandle toggleEvent, EventWaitHandle stopEvent)
    {
        this.stateDir = stateDir;
        this.sessionFile = sessionFile;
        toggleWaitHandle = ThreadPool.RegisterWaitForSingleObject(toggleEvent, (_, _) => DispatchUi(ToggleOverlay), null, Timeout.Infinite, executeOnlyOnce: false);
        stopWaitHandle = ThreadPool.RegisterWaitForSingleObject(stopEvent, (_, _) => DispatchUi(ExitCompanion), null, Timeout.Infinite, executeOnlyOnce: true);

        Text = "Shiloh";
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        BackColor = Background;
        StartPosition = FormStartPosition.Manual;
        ClientSize = new Size(720, 540);
        Controls.Add(status);
        Controls.Add(webView);

        summonItem = new ToolStripMenuItem("呼出 Shiloh 悬浮窗", null, (_, _) => ShowOverlay());
        hubItem = new ToolStripMenuItem("打开 Shiloh Hub 控制台", null, (_, _) => OpenHttpUrl(session?.HubConsoleUrl)) { Enabled = false };
        hotkeyMenu = new ToolStripMenuItem("切换快捷键");
        foreach (var preset in HotkeyPresets)
        {
            var captured = preset;
            var item = new ToolStripMenuItem(preset.MenuText, null, (_, _) => SelectHotkey(captured));
            hotkeyItems[preset.Id] = item;
            hotkeyMenu.DropDownItems.Add(item);
        }
        trayMenu.Items.Add(summonItem);
        trayMenu.Items.Add(hubItem);
        trayMenu.Items.Add(hotkeyMenu);
        trayMenu.Items.Add("查看节点日志", null, (_, _) => OpenLog());
        trayMenu.Items.Add("重新加载伴侣界面", null, (_, _) => RefreshSession(reload: true));
        trayMenu.Items.Add(new ToolStripSeparator());
        trayMenu.Items.Add("退出伴侣", null, (_, _) => ExitCompanion());
        trayIcon = CreateTrayIcon();
        tray = new NotifyIcon { Icon = trayIcon, Text = "Shiloh 桌面伴侣", ContextMenuStrip = trayMenu };
        tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) ToggleOverlay(); };

        sessionTimer.Tick += (_, _) => RefreshSession();
        hideTimer.Tick += (_, _) =>
        {
            hideTimer.Stop();
            var foreground = GetForegroundWindow();
            if (Visible && !pinned && !dragging && !ContainsFocus && foreground != Handle &&
                !IsChild(Handle, foreground) && GetAncestor(foreground, GaRootOwner) != Handle)
                HideOverlay();
        };
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            parameters.ClassStyle |= DropShadow;
            return parameters;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        var round = DwmRound;
        var dark = 1;
        var border = ColorTranslator.ToWin32(Color.FromArgb(0x33, 0x3e, 0x54));
        _ = DwmSetWindowAttribute(Handle, DwmWindowCornerPreference, ref round, sizeof(int));
        _ = DwmSetWindowAttribute(Handle, DwmUseImmersiveDarkMode, ref dark, sizeof(int));
        _ = DwmSetWindowAttribute(Handle, DwmBorderColor, ref border, sizeof(int));

        RegisterPreferredHotkey();
    }

    private string HotkeyConfigPath => Path.Combine(stateDir, "companion-hotkey.json");

    private string? ReadSavedHotkeyId()
    {
        try
        {
            if (!File.Exists(HotkeyConfigPath)) return null;
            using var document = JsonDocument.Parse(File.ReadAllText(HotkeyConfigPath));
            return ReadString(document.RootElement, "hotkey");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }

    private void SaveHotkeyId(string id)
    {
        try
        {
            Directory.CreateDirectory(stateDir);
            File.WriteAllText(HotkeyConfigPath, JsonSerializer.Serialize(new { hotkey = id }));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { /* Best-effort preference persistence. */ }
    }

    private void RegisterPreferredHotkey()
    {
        UnregisterGlobalHotkey();
        var savedId = ReadSavedHotkeyId();
        var candidates = savedId is not null
            ? HotkeyPresets.Where(item => item.Id == savedId).Concat(HotkeyPresets.Where(item => item.Id != savedId))
            : HotkeyPresets;

        activePreset = null;
        foreach (var preset in candidates)
        {
            if (RegisterHotKey(Handle, HotkeyId, preset.Modifiers | ModNoRepeat, preset.VirtualKey))
            {
                hotkeyRegistered = true;
                activePreset = preset;
                break;
            }
        }
        UpdateHotkeyUi();
    }

    private void SelectHotkey(HotkeyPreset preset)
    {
        if (closing || !IsHandleCreated) return;
        if (hotkeyRegistered && activePreset?.Id == preset.Id) return;
        var previous = activePreset;
        UnregisterGlobalHotkey();
        if (RegisterHotKey(Handle, HotkeyId, preset.Modifiers | ModNoRepeat, preset.VirtualKey))
        {
            hotkeyRegistered = true;
            activePreset = preset;
            SaveHotkeyId(preset.Id);
            UpdateHotkeyUi();
            tray.ShowBalloonTip(2500, "Shiloh 快捷键已更新", $"现在可以按 {preset.Label} 随时呼出悬浮窗", ToolTipIcon.Info);
            return;
        }
        if (previous is not null && RegisterHotKey(Handle, HotkeyId, previous.Modifiers | ModNoRepeat, previous.VirtualKey))
        {
            hotkeyRegistered = true;
            activePreset = previous;
        }
        else
        {
            activePreset = null;
        }
        UpdateHotkeyUi();
        tray.ShowBalloonTip(3000, "快捷键已被占用", $"{preset.Label} 已被其他程序占用，{(hotkeyRegistered ? $"已保留 {activeHotkey}" : "请尝试其他快捷键")}", ToolTipIcon.Warning);
    }

    private void UpdateHotkeyUi()
    {
        activeHotkey = hotkeyRegistered && activePreset is not null ? activePreset.Label : "点击托盘图标";
        summonItem.Text = $"呼出 Shiloh 悬浮窗 ({(hotkeyRegistered && activePreset is not null ? activePreset.Label : "热键不可用")})";
        foreach (var (id, item) in hotkeyItems)
        {
            item.Checked = hotkeyRegistered && activePreset?.Id == id;
        }
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        UnregisterGlobalHotkey();
        tray.Visible = false;
        base.OnFormClosed(e);
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        UnregisterGlobalHotkey();
        base.OnHandleDestroyed(e);
    }

    private void UnregisterGlobalHotkey()
    {
        if (!hotkeyRegistered) return;
        UnregisterHotKey(Handle, HotkeyId);
        hotkeyRegistered = false;
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == WmHotkey && message.WParam == HotkeyId)
        {
            ToggleOverlay();
            return;
        }
        base.WndProc(ref message);
    }

    private void DispatchUi(Action action)
    {
        if (closing || IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(action); }
        catch (ObjectDisposedException) { }
        catch (InvalidOperationException) { }
    }

    public void Start(bool show)
    {
        if (closing || IsDisposed) return;
        tray.Visible = true;
        sessionTimer.Start();
        RefreshSession();
        if (show) ShowOverlay();
        else tray.ShowBalloonTip(3000, "Shiloh 桌面伴侣已就绪", hotkeyRegistered ? $"按 {activeHotkey} 或点击托盘图标呼出悬浮窗" : "点击系统托盘图标呼出悬浮窗", ToolTipIcon.Info);
        _ = InitializeWebViewAsync();
    }

    private async Task InitializeWebViewAsync()
    {
        try
        {
            Directory.CreateDirectory(stateDir);
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: Path.Combine(stateDir, "webview2-data"));
            if (closing) return;
            _ = webView.Handle;
            await webView.EnsureCoreWebView2Async(environment);
            if (closing || webView.CoreWebView2 is not { } core) return;

            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsBuiltInErrorPageEnabled = false;
            core.NavigationStarting += NavigationStarting;
            core.NavigationCompleted += NavigationCompleted;
            core.FrameNavigationStarting += (_, e) => e.Cancel = !IsCompanionUrl(e.Uri);
            core.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                if (IsCompanionUrl(e.Uri)) core.Navigate(e.Uri);
                else OpenHttpUrl(e.Uri);
            };
            core.WebMessageReceived += ReceiveWebMessage;
            webView.BringToFront();
            webView.Visible = true;
            RefreshSession(reload: true);
        }
        catch (Exception error) when (error is WebView2RuntimeNotFoundException or COMException or IOException or
                                            InvalidOperationException or UnauthorizedAccessException)
        {
            if (!closing) status.Text = "无法启动 WebView2，请检查 Windows 上的 WebView2 运行时。";
        }
    }

    private void RefreshSession(bool reload = false)
    {
        if (closing) return;
        WatchSessionFile();
        var next = ReadSession();
        var changed = session?.Port != next?.Port || session?.Token != next?.Token;
        session = next;
        hubItem.Enabled = session?.HubConsoleUrl is not null;
        if (webView.CoreWebView2 is not { } core) return;

        if (session is null)
        {
            if (reload || !showingLoading) ShowLoadingPage(core);
        }
        else if (reload || changed || showingLoading)
        {
            showingLoading = false;
            pinned = false;
            core.Navigate($"http://127.0.0.1:{session.Port.ToString(CultureInfo.InvariantCulture)}/?token={session.Token}");
        }
    }

    private void WatchSessionFile()
    {
        var directory = Path.GetDirectoryName(sessionFile);
        if (sessionWatcher is not null || !Directory.Exists(directory)) return;
        try
        {
            var watcher = new FileSystemWatcher(directory!, Path.GetFileName(sessionFile))
            {
                NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size,
                SynchronizingObject = this,
            };
            watcher.Changed += (_, _) => RefreshSession();
            watcher.Created += (_, _) => RefreshSession();
            watcher.Deleted += (_, _) => RefreshSession();
            watcher.Renamed += (_, _) => RefreshSession();
            watcher.Error += (_, _) =>
            {
                if (sessionWatcher == watcher) ResetSessionWatcher();
            };
            sessionWatcher = watcher;
            watcher.EnableRaisingEvents = true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or Win32Exception or ArgumentException)
        {
            ResetSessionWatcher();
        }
    }

    private void ResetSessionWatcher()
    {
        sessionWatcher?.Dispose();
        sessionWatcher = null;
    }

    private Session? ReadSession()
    {
        try
        {
            using var stream = new FileStream(sessionFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (stream.Length > 16 * 1024) return null;
            using var document = JsonDocument.Parse(stream);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !ReadInt(root, "schema", out var schema) || schema != 1 ||
                !ReadInt(root, "port", out var port) || port is < 1 or > 65535 ||
                !ReadInt(root, "pid", out var pid) || pid <= 0 ||
                ReadString(root, "token") is not { Length: 64 } token || !token.All(Uri.IsHexDigit)) return null;

            using var process = Process.GetProcessById(pid);
            if (process.HasExited) return null;
            var hubUrl = ReadString(root, "hubConsoleUrl");
            return new Session(port, token, TryHttpUrl(hubUrl, out _) ? hubUrl : null);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or
                                            ArgumentException or InvalidOperationException or Win32Exception)
        {
            return null;
        }
    }

    private static string? ReadString(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static bool ReadInt(JsonElement root, string name, out int number)
    {
        number = 0;
        return root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out number);
    }

    private bool IsCompanionUrl(string url)
    {
        if (session is null) return false;
        var port = session.Port.ToString(CultureInfo.InvariantCulture);
        return url.StartsWith($"http://127.0.0.1:{port}/", StringComparison.Ordinal) ||
               session.Port == 80 && url.StartsWith("http://127.0.0.1/", StringComparison.Ordinal);
    }

    private void NavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (showingLoading && e.Uri == "about:blank") return;
        if (IsCompanionUrl(e.Uri))
        {
            navigationId = e.NavigationId;
            return;
        }
        e.Cancel = true;
        OpenHttpUrl(e.Uri);
    }

    private void NavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (closing || showingLoading || e.NavigationId != navigationId) return;
        if (!e.IsSuccess || e.HttpStatusCode >= 400)
        {
            if (e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled && webView.CoreWebView2 is { } core)
                ShowLoadingPage(core);
            return;
        }
        if (Visible && (ContainsFocus || GetForegroundWindow() == Handle))
        {
            webView.Focus();
            _ = FocusComposerAsync();
        }
    }

    private void ShowLoadingPage(CoreWebView2 core)
    {
        showingLoading = true;
        core.NavigateToString(LoadingHtml);
    }

    private void ReceiveWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (closing || showingLoading || !IsCompanionUrl(e.Source)) return;
        try
        {
            using var message = JsonDocument.Parse(e.WebMessageAsJson);
            var root = message.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return;
            switch (ReadString(root, "type"))
            {
                case "hide":
                    HideOverlay();
                    break;
                case "set_pinned" when root.TryGetProperty("pinned", out var value) &&
                                            value.ValueKind is JsonValueKind.True or JsonValueKind.False:
                    pinned = value.GetBoolean();
                    if (pinned) hideTimer.Stop();
                    break;
                case "drag_start":
                    BeginInvoke(new Action(DragOverlay));
                    break;
                case "open_url":
                    OpenHttpUrl(ReadString(root, "url"));
                    break;
            }
        }
        catch (JsonException) { /* An invalid bridge message has no effect. */ }
    }

    private void DragOverlay()
    {
        if (closing || !Visible || dragging || (Control.MouseButtons & MouseButtons.Left) == 0) return;
        dragging = true;
        hideTimer.Stop();
        try
        {
            ReleaseCapture();
            SendMessage(Handle, WmNcLeftButtonDown, HtCaption, 0);
        }
        finally
        {
            dragging = false;
            if (!closing && !pinned && GetForegroundWindow() != Handle) hideTimer.Start();
        }
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        if (!closing && !pinned) hideTimer.Start();
    }

    protected override void OnActivated(EventArgs e)
    {
        hideTimer.Stop();
        base.OnActivated(e);
    }

    private void ToggleOverlay()
    {
        if (Visible) HideOverlay();
        else ShowOverlay();
    }

    private void ShowOverlay()
    {
        if (closing) return;
        var area = Screen.FromPoint(Cursor.Position).WorkingArea;
        Location = new Point(area.Left + Math.Max(0, (area.Width - Width) / 2),
            area.Top + Math.Clamp((int)(area.Height * 0.18), 0, Math.Max(0, area.Height - Height)));
        hideTimer.Stop();
        Show();
        Activate();
        SetForegroundWindow(Handle);
        webView.Focus();
        _ = FocusComposerAsync();
    }

    private async Task FocusComposerAsync()
    {
        if (webView.CoreWebView2 is null) return;
        try { await webView.ExecuteScriptAsync(FocusScript); }
        catch (Exception error) when (error is InvalidOperationException or COMException) { /* Navigation can replace the document. */ }
    }

    private void ExitCompanion()
    {
        if (closing) return;
        UnregisterGlobalHotkey();
        tray.Visible = false;
        Close();
        Application.ExitThread();
    }

    private void HideOverlay()
    {
        hideTimer.Stop();
        Hide();
    }

    private static bool TryHttpUrl(string? value, out Uri? uri) =>
        Uri.TryCreate(value, UriKind.Absolute, out uri) && uri.Scheme is "http" or "https" && uri.Host.Length > 0;

    private static void OpenHttpUrl(string? url)
    {
        if (TryHttpUrl(url, out var uri)) StartShell(new ProcessStartInfo(uri!.AbsoluteUri) { UseShellExecute = true });
    }

    private void OpenLog()
    {
        var logPath = Path.Combine(stateDir, "pc-node.log");
        if (!File.Exists(logPath)) return;
        var start = new ProcessStartInfo("notepad.exe") { UseShellExecute = true };
        start.ArgumentList.Add(logPath);
        StartShell(start);
    }

    private static void StartShell(ProcessStartInfo start)
    {
        try { Process.Start(start)?.Dispose(); }
        catch (Win32Exception) { /* The shell handler may be unavailable. */ }
    }

    private static Icon CreateTrayIcon()
    {
        using var bitmap = new Bitmap(32, 32);
        using var graphics = Graphics.FromImage(bitmap);
        using var badge = new GraphicsPath();
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        badge.AddArc(1, 1, 12, 12, 180, 90);
        badge.AddArc(19, 1, 12, 12, 270, 90);
        badge.AddArc(19, 19, 12, 12, 0, 90);
        badge.AddArc(1, 19, 12, 12, 90, 90);
        badge.CloseFigure();
        using var fill = new LinearGradientBrush(new Rectangle(1, 1, 30, 30),
            Color.FromArgb(0x5c, 0x7c, 0xfa), Color.FromArgb(0x7c, 0x9c, 0xf5), LinearGradientMode.ForwardDiagonal);
        graphics.FillPath(fill, badge);
        graphics.FillPolygon(Brushes.White, new Point[]
        {
            new(16, 5), new(19, 13), new(27, 16), new(19, 19),
            new(16, 27), new(13, 19), new(5, 16), new(13, 13),
        });
        var handle = bitmap.GetHicon();
        try
        {
            using var borrowed = Icon.FromHandle(handle);
            return (Icon)borrowed.Clone();
        }
        finally { DestroyIcon(handle); }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !closing)
        {
            closing = true;
            toggleWaitHandle.Unregister(null);
            stopWaitHandle.Unregister(null);
            ResetSessionWatcher();
            sessionTimer.Dispose();
            hideTimer.Dispose();
            tray.Dispose();
            trayMenu.Dispose();
            trayIcon.Dispose();
        }
        base.Dispose(disposing);
    }

    private sealed record HotkeyPreset(string Id, string Label, string MenuText, uint Modifiers, uint VirtualKey);
    private sealed record Session(int Port, string Token, string? HubConsoleUrl);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(nint window, int attribute, ref int value, int size);

    [DllImport("user32.dll")]
    private static extern bool RegisterHotKey(nint window, int id, uint modifiers, uint key);

    [DllImport("user32.dll")]
    private static extern bool UnregisterHotKey(nint window, int id);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(nint window);

    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool IsChild(nint parent, nint window);

    [DllImport("user32.dll")]
    private static extern nint GetAncestor(nint window, uint flags);

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll", EntryPoint = "SendMessageW")]
    private static extern nint SendMessage(nint window, uint message, nint wParam, nint lParam);

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(nint icon);
}

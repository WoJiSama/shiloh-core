using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Timer = System.Windows.Forms.Timer;

namespace ShilohCompanion;

internal sealed class CompanionChatForm : Form
{
    private const string LoadingText = "正在连接本机 Hespera 节点…";
    private const string FocusScript = "window.__shilohFocusInput && window.__shilohFocusInput()";
    private const string CancelCaptureScript = "window.__shilohCaptureCancelled && window.__shilohCaptureCancelled()";
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private static readonly Size MinimumDrawerSize = new(360, 440);
    private static readonly Size MaximumDrawerSize = new(960, 920);

    private readonly string stateDir;
    private readonly string avatarsDir;
    private readonly CompanionBridgeClient bridge;
    private readonly SpeechBubbleForm bubble;
    private readonly Func<Rectangle?> getPetBounds;
    private readonly Action<Size> saveSize;
    private readonly Label status = new()
    {
        Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, Text = LoadingText,
        ForeColor = Color.FromArgb(203, 213, 225), BackColor = Color.Transparent,
    };
    private readonly WebView2 webView = new()
    {
        Dock = DockStyle.Fill, DefaultBackgroundColor = Color.Transparent, Visible = false,
    };
    private readonly Timer hideTimer = new() { Interval = 120 };
    private readonly Timer dropRetryTimer = new() { Interval = 750 };
    private readonly Queue<DroppedPayload> pendingDrops = new();
    private Size logicalSize;
    private bool nativeGlass;
    private bool initialized;
    private bool pageReady;
    private bool navigating;
    private bool pinned;
    private bool dragging;
    private bool closing;
    private ulong navigationId;
    private BubbleContext? pendingContext;
    private CompanionSession? dropSession;
    private long nextDropAttempt;
    private long? activeDropAttempt;
    private CancellationTokenSource? captureCancellation;
    private ScreenSnipForm? activeSnip;

    public event Action? ScreenCaptureEnded;
    public bool IsCapturing => captureCancellation is not null;

    public CompanionChatForm(string stateDir, string avatarsDir, CompanionBridgeClient bridge, SpeechBubbleForm bubble,
        Func<Rectangle?> getPetBounds, Action<Size> saveSize, Size savedSize)
    {
        this.stateDir = stateDir;
        this.avatarsDir = avatarsDir;
        this.bridge = bridge;
        this.bubble = bubble;
        this.getPetBounds = getPetBounds;
        this.saveSize = saveSize;
        logicalSize = ClampLogicalSize(savedSize);

        Text = "Hespera";
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        BackColor = Color.FromArgb(15, 19, 28);
        ClientSize = logicalSize;
        Controls.Add(status);
        Controls.Add(webView);

        hideTimer.Tick += (_, _) =>
        {
            hideTimer.Stop();
            var foreground = NativeMethods.GetForegroundWindow();
            if (Visible && !pinned && !dragging && !ContainsFocus && foreground != Handle &&
                !NativeMethods.IsChild(Handle, foreground) && NativeMethods.GetAncestor(foreground, NativeMethods.GA_ROOTOWNER) != Handle)
                HideDrawer();
        };
        dropRetryTimer.Tick += (_, _) =>
        {
            dropRetryTimer.Stop();
            _ = FlushPendingDropAsync();
        };
        dropSession = bridge.Session;
        bridge.SessionChanged += OnSessionChanged;
        bridge.StateReceived += OnStateReceived;
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            parameters.Style |= NativeMethods.WS_THICKFRAME;
            return parameters;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        _ = NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_WINDOW_CORNER_PREFERENCE,
            NativeMethods.DWMWCP_ROUND, sizeof(int));
        _ = NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_USE_IMMERSIVE_DARK_MODE, 1, sizeof(int));
        _ = NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_BORDER_COLOR,
            ColorTranslator.ToWin32(Color.FromArgb(51, 62, 84)), sizeof(int));
        nativeGlass = NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_SYSTEMBACKDROP_TYPE,
            NativeMethods.DWMSBT_TRANSIENTWINDOW, sizeof(int)) >= 0 &&
            NativeMethods.DwmExtendFrameIntoClientArea(Handle, new NativeMethods.Margins(-1, -1, -1, -1)) >= 0;
        ApplyDpiMetrics(DeviceDpi);
    }

    protected override void OnPaintBackground(PaintEventArgs e)
    {
        if (nativeGlass) e.Graphics.Clear(Color.Transparent);
        else base.OnPaintBackground(e);
    }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        ApplyDpiMetrics(e.DeviceDpiNew);
        base.OnDpiChanged(e);
    }

    private void ApplyDpiMetrics(int dpi)
    {
        MinimumSize = Size.Empty;
        MaximumSize = ScaleSize(MaximumDrawerSize, dpi);
        MinimumSize = ScaleSize(MinimumDrawerSize, dpi);
        // The exposed margin receives hit tests even though WebView2 has its own child window.
        Padding = new Padding(WindowPlacement.Scale(6, dpi));
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == NativeMethods.WM_NCCALCSIZE)
        {
            message.Result = 0;
            return;
        }
        if (message.Msg == NativeMethods.WM_NCHITTEST)
        {
            var coordinates = message.LParam.ToInt64();
            var point = PointToClient(new Point(unchecked((short)coordinates), unchecked((short)(coordinates >> 16))));
            var hit = ResizeHit(point);
            if (hit != 0)
            {
                message.Result = hit;
                return;
            }
        }
        base.WndProc(ref message);
    }

    private int ResizeHit(Point point)
    {
        var horizontal = point.X < Padding.Left ? -1 : point.X >= ClientSize.Width - Padding.Right ? 1 : 0;
        var vertical = point.Y < Padding.Top ? -1 : point.Y >= ClientSize.Height - Padding.Bottom ? 1 : 0;
        return (horizontal, vertical) switch
        {
            (-1, -1) => NativeMethods.HTTOPLEFT,
            (1, -1) => NativeMethods.HTTOPRIGHT,
            (-1, 1) => NativeMethods.HTBOTTOMLEFT,
            (1, 1) => NativeMethods.HTBOTTOMRIGHT,
            (-1, 0) => NativeMethods.HTLEFT,
            (1, 0) => NativeMethods.HTRIGHT,
            (0, -1) => NativeMethods.HTTOP,
            (0, 1) => NativeMethods.HTBOTTOM,
            _ => 0,
        };
    }

    protected override void OnResizeEnd(EventArgs e)
    {
        base.OnResizeEnd(e);
        if (closing || !Visible || dragging) return;
        logicalSize = ClampLogicalSize(new Size((int)Math.Round(Width * 96.0 / DeviceDpi),
            (int)Math.Round(Height * 96.0 / DeviceDpi)));
        saveSize(logicalSize);
    }

    private static Size ClampLogicalSize(Size size) =>
        new(Math.Clamp(size.Width, MinimumDrawerSize.Width, MaximumDrawerSize.Width),
            Math.Clamp(size.Height, MinimumDrawerSize.Height, MaximumDrawerSize.Height));

    private static Size ScaleSize(Size size, int dpi) =>
        new(WindowPlacement.Scale(size.Width, dpi), WindowPlacement.Scale(size.Height, dpi));

    public void Reload()
    {
        if (closing) return;
        CancelCapture();
        if (webView.CoreWebView2 is not null) NavigateToSession();
        else _ = InitializeWebViewAsync();
    }

    private async Task InitializeWebViewAsync()
    {
        if (initialized) return;
        initialized = true;
        status.Text = LoadingText;
        try
        {
            Directory.CreateDirectory(stateDir);
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: Path.Combine(stateDir, "webview2-data"));
            if (closing) return;
            if (!IsHandleCreated) PlaceDrawer();
            _ = webView.Handle;
            await webView.EnsureCoreWebView2Async(environment);
            if (closing || webView.CoreWebView2 is not { } core) return;

            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsBuiltInErrorPageEnabled = false;
            core.Settings.IsWebMessageEnabled = true;
            core.NavigationStarting += NavigationStarting;
            core.NavigationCompleted += NavigationCompleted;
            core.FrameNavigationStarting += (_, e) => e.Cancel = !IsCompanionUrl(e.Uri);
            core.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                if (IsCompanionUrl(e.Uri)) core.Navigate(e.Uri);
                else if (e.IsUserInitiated) OpenHttpUrl(e.Uri);
            };
            core.AddWebResourceRequestedFilter("http*://*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            core.WebResourceRequested += (_, e) =>
            {
                if (!IsCompanionUrl(e.Request.Uri))
                    e.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
            };
            core.WebMessageReceived += ReceiveWebMessage;
            NavigateToSession();
        }
        catch (Exception error) when (error is WebView2RuntimeNotFoundException or COMException or IOException or
                                            InvalidOperationException or UnauthorizedAccessException)
        {
            CompanionLogger.Write("WebView2 initialization failed.", error);
            initialized = false;
            if (!closing) status.Text = "无法启动 WebView2，请检查 Windows 上的 WebView2 运行时。";
        }
    }

    private void OnSessionChanged(CompanionSession? session)
    {
        pendingContext = null;
        if (dropSession is not null) pendingDrops.Clear();
        dropSession = session;
        CancelCapture();
        NavigateToSession();
    }

    private void OnStateReceived(CompanionState _)
    {
        if (!pageReady && !navigating && bridge.Session is not null) NavigateToSession();
    }

    private bool IsCompanionUrl(string url) => bridge.IsCompanionUrl(url);

    private void NavigateToSession()
    {
        if (closing || webView.CoreWebView2 is not { } core) return;
        SetLoading();
        if (bridge.Session is { } session)
        {
            navigating = true;
            core.Navigate($"{session.Origin}/?token={session.Token}");
        }
        else core.Navigate("about:blank");
    }

    private void SetLoading()
    {
        ResetDropDelivery();
        navigationId = 0;
        navigating = pageReady = pinned = false;
        status.Text = LoadingText;
        webView.Visible = false;
    }

    private void NavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (IsCompanionUrl(e.Uri))
        {
            ResetDropDelivery();
            navigating = true;
            pageReady = false;
            navigationId = e.NavigationId;
            return;
        }
        if (!navigating && !pageReady && e.Uri == "about:blank") return;

        e.Cancel = true;
        if (e.IsUserInitiated) OpenHttpUrl(e.Uri);
    }

    private void NavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (closing || !navigating || e.NavigationId != navigationId) return;
        navigating = false;
        if (!e.IsSuccess || e.HttpStatusCode >= 400)
        {
            if (e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled && webView.CoreWebView2 is { } core)
            {
                SetLoading();
                core.Navigate("about:blank");
            }
            return;
        }

        pageReady = true;
        webView.Visible = true;
        webView.BringToFront();
        if (Visible) FocusPage(focusInput: ContainsFocus || NativeMethods.GetForegroundWindow() == Handle);
    }

    private void ReceiveWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (closing || !pageReady || !IsCompanionUrl(e.Source)) return;
        try
        {
            using var message = JsonDocument.Parse(e.WebMessageAsJson);
            var root = message.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return;
            switch (CompanionBridgeClient.ReadString(root, "type"))
            {
                case "hide":
                    HideDrawer();
                    break;
                case "set_pinned" when root.TryGetProperty("pinned", out var value) &&
                                            value.ValueKind is JsonValueKind.True or JsonValueKind.False:
                    pinned = value.GetBoolean();
                    if (pinned) hideTimer.Stop();
                    break;
                case "drag_start":
                    BeginInvoke(DragDrawer);
                    break;
                case "open_url":
                    OpenHttpUrl(CompanionBridgeClient.ReadString(root, "url"));
                    break;
                case "open_avatars_dir":
                    OpenAvatarsFolder(avatarsDir);
                    break;
                case "request_screen_capture":
                    var mode = CompanionBridgeClient.ReadString(root, "mode");
                    if (mode is "full" or "region")
                        _ = CaptureScreenAsync(mode);
                    break;
                case "native_drop_result" when root.TryGetProperty("attempt", out var attempt) &&
                                               attempt.ValueKind == JsonValueKind.Number && attempt.TryGetInt64(out var id):
                    CompleteDropAttempt(id, CompanionBridgeClient.ReadString(root, "status"));
                    break;
            }
        }
        catch (JsonException) { /* An invalid bridge message has no effect. */ }
    }

    private void DragDrawer()
    {
        if (closing || !Visible || dragging || (MouseButtons & MouseButtons.Left) == 0) return;
        dragging = true;
        hideTimer.Stop();
        try
        {
            NativeMethods.ReleaseCapture();
            NativeMethods.SendMessageW(Handle, NativeMethods.WM_NCLBUTTONDOWN, NativeMethods.HTCAPTION, 0);
        }
        finally
        {
            dragging = false;
            if (!closing && !pinned && NativeMethods.GetForegroundWindow() != Handle) hideTimer.Start();
        }
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        if (!closing && Visible && !pinned && !IsCapturing) hideTimer.Start();
    }

    protected override void OnActivated(EventArgs e)
    {
        hideTimer.Stop();
        base.OnActivated(e);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!closing && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            HideDrawer();
        }
        base.OnFormClosing(e);
    }

    public void ToggleDrawer()
    {
        if (IsCapturing || closing) return;
        if (Visible) HideDrawer();
        else ShowDrawer();
    }

    public void OpenBubbleContext(string? sessionId, string? commitmentId)
    {
        pendingContext = new BubbleContext(sessionId, commitmentId);
        ShowDrawer();
    }

    public void OpenWithDroppedPayload(DroppedPayload payload)
    {
        if (closing || IsCapturing || payload.Items.Count == 0) return;
        pendingDrops.Enqueue(payload);
        if (payload.SourceWindow is { } window)
            _ = bridge.PostExternalWindowAsync(window);
        ShowDrawer();
    }

    private void ShowDrawer()
    {
        if (closing || IsCapturing) return;
        if (!Visible)
        {
            if ((!pendingDrops.TryPeek(out var drop) || drop.SourceWindow is null) &&
                NativeMethods.CaptureExternalForegroundWindow(Environment.ProcessId) is { } window)
                _ = bridge.PostExternalWindowAsync(new ExternalWindowSnapshot(window.AppName, window.Title, window.Pid, window.CapturedAt));
            PlaceDrawer();
        }
        if (!pageReady && !navigating && bridge.Session is not null) NavigateToSession();
        ActivateDrawer();
        FocusPage();
    }

    private void PlaceDrawer()
    {
        var petBounds = getPetBounds();
        var area = (petBounds is { } pet ? Screen.FromRectangle(pet) : Screen.FromPoint(Cursor.Position)).WorkingArea;
        if (!IsHandleCreated || !area.Contains(Location)) Location = area.Location;
        _ = Handle;
        var desired = ScaleSize(logicalSize, DeviceDpi);
        var size = new Size(Math.Min(desired.Width, Math.Max(area.Width, MinimumSize.Width)),
            Math.Min(desired.Height, Math.Max(area.Height, MinimumSize.Height)));
        var centered = new Point(area.Left + (area.Width - size.Width) / 2, area.Top + (int)(area.Height * 0.18));
        var location = petBounds is { } anchor
            ? WindowPlacement.Beside(anchor, size, area, WindowPlacement.Scale(8, DeviceDpi))
            : WindowPlacement.Clamp(centered, size, area);
        Bounds = new Rectangle(location, size);
    }

    private void ActivateDrawer()
    {
        hideTimer.Stop();
        Show();
        Activate();
        NativeMethods.SetForegroundWindow(Handle);
        if (pageReady) webView.Focus();
    }

    private void HideDrawer()
    {
        hideTimer.Stop();
        dropRetryTimer.Stop();
        Hide();
    }

    private void FocusPage(bool focusInput = true)
    {
        if (!Visible || !pageReady) return;
        if (focusInput) webView.Focus();
        if (pendingDrops.Count > 0)
        {
            _ = FlushPendingDropAsync();
            return;
        }
        if (pendingContext is not { } context)
        {
            if (focusInput) _ = ExecuteHookAsync(FocusScript);
            return;
        }
        pendingContext = null;
        var json = JsonSerializer.Serialize(new { sessionId = context.SessionId, commitmentId = context.CommitmentId });
        _ = ExecuteHookAsync($"window.__shilohOpenBubbleContext && window.__shilohOpenBubbleContext({json})");
    }

    private async Task FlushPendingDropAsync()
    {
        if (closing || !Visible || !pageReady || activeDropAttempt is not null || dropRetryTimer.Enabled ||
            !pendingDrops.TryPeek(out var drop)) return;

        var attempt = ++nextDropAttempt;
        activeDropAttempt = attempt;
        var dropJson = JsonSerializer.Serialize(drop, JsonOptions);
        if (!await ExecuteHookAsync(BuildDropInjectionScript(dropJson, attempt)))
            CompleteDropAttempt(attempt, "retry");
    }

    private void CompleteDropAttempt(long attempt, string? status)
    {
        if (activeDropAttempt != attempt) return;
        activeDropAttempt = null;
        if (status is "accepted" or "failed")
        {
            if (status == "failed") CompanionLogger.Write("The WebView2 drop hook failed.");
            pendingDrops.Dequeue();
            FocusPage(focusInput: false);
        }
        else if (Visible && pageReady)
        {
            dropRetryTimer.Start();
        }
    }

    private void ResetDropDelivery()
    {
        activeDropAttempt = null;
        dropRetryTimer.Stop();
    }

    private static string BuildDropInjectionScript(string payloadJson, long attempt) =>
        $$"""
        (async (payload, attempt) => {
          let status = 'retry';
          try {
            const hook = window.__shilohHandleDrop || window.__shilohInjectDrop;
            if (typeof hook === 'function') {
              status = await hook.call(window, payload) === false ? 'retry' : 'accepted';
              return;
            }
            const items = Array.isArray(payload?.items) ? payload.items : [];
            const files = [];
            const lines = [];
            for (const item of items) {
              if ((item.kind === 'image' || item.kind === 'text_file') && item.base64 && item.mime) {
                const bin = atob(item.base64);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                files.push(new File([bytes], item.name || (item.kind === 'image' ? 'image.png' : 'file.txt'), { type: item.mime }));
              } else if (item.kind === 'text_file' && item.text) {
                lines.push('[文件: ' + (item.name || '文件') + ']\n' + item.text);
              } else if ((item.kind === 'url' || item.kind === 'text') && item.text) {
                lines.push(item.text);
              } else if (item.kind === 'file_ref' && (item.path || item.name)) {
                lines.push('[文件引用: ' + (item.path || item.name) + ']');
              }
            }
            const panel = files.length ? document.querySelector('.shell') : null;
            const input = lines.length ? document.querySelector('textarea') : null;
            if ((files.length && (!panel || typeof DataTransfer !== 'function' || typeof DragEvent !== 'function')) ||
                (lines.length && !input)) return;
            if (panel) {
              const dt = new DataTransfer();
              for (const f of files) dt.items.add(f);
              panel.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
            }
            if (input) {
              const added = lines.join('\n\n');
              input.value = input.value.trim() ? input.value.trimEnd() + '\n\n' + added : added;
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
            if (window.__shilohFocusInput) window.__shilohFocusInput();
            status = 'accepted';
          } catch {
            status = 'failed';
          } finally {
            window.chrome.webview.postMessage({ type: 'native_drop_result', attempt, status });
          }
        })({{payloadJson}}, {{attempt}})
        """;

    private async Task CaptureScreenAsync(string mode)
    {
        if (IsCapturing) return;
        if (!Visible || !bridge.AllowScreenCapture)
        {
            await ExecuteHookAsync(CancelCaptureScript);
            return;
        }

        var session = bridge.Session;
        var document = navigationId;
        var bounds = Screen.FromPoint(Cursor.Position).Bounds;
        using var cancellation = new CancellationTokenSource();
        captureCancellation = cancellation;
        CapturedScreen? capture = null;
        try
        {
            HideDrawer();
            bubble.Dismiss();
            await Task.Delay(mode == "full" ? 180 : 160, cancellation.Token);
            if (!bridge.AllowScreenCapture) return;

            if (mode == "full")
            {
                capture = await Task.Run(() => ScreenSnipForm.CaptureMonitor(bounds), cancellation.Token);
            }
            else
            {
                using var snip = new ScreenSnipForm();
                activeSnip = snip;
                if (snip.ShowDialog() == DialogResult.OK && snip.CapturedPngBytes is { } bytes)
                    capture = new CapturedScreen(bytes, snip.CapturedWidth, snip.CapturedHeight);
            }
        }
        catch (Exception error) when (error is ExternalException or ArgumentException or InvalidOperationException or
                                            OperationCanceledException or OutOfMemoryException)
        {
            if (error is not OperationCanceledException) CompanionLogger.Write("Screen capture failed.", error);
            capture = null;
        }
        finally
        {
            activeSnip = null;
            captureCancellation = null;
            if (!closing)
            {
                ActivateDrawer();
                if (session == bridge.Session && document == navigationId)
                {
                    if (capture is not null && !cancellation.IsCancellationRequested && bridge.AllowScreenCapture)
                    {
                        var json = JsonSerializer.Serialize(new
                        {
                            mime = "image/png",
                            width = capture.Width,
                            height = capture.Height,
                            base64 = Convert.ToBase64String(capture.PngBytes),
                            label = mode == "full" ? "全屏截图.png" : "区域截图.png",
                        });
                        _ = ExecuteHookAsync($"window.__shilohAttachCapture && window.__shilohAttachCapture({json})");
                    }
                    else _ = ExecuteHookAsync(CancelCaptureScript);
                }
                _ = FlushPendingDropAsync();
                ScreenCaptureEnded?.Invoke();
            }
        }
    }

    private void CancelCapture()
    {
        captureCancellation?.Cancel();
        if (activeSnip is { IsDisposed: false } snip) snip.DialogResult = DialogResult.Cancel;
    }

    private async Task<bool> ExecuteHookAsync(string script)
    {
        if (closing || !pageReady) return false;
        try
        {
            if (webView.CoreWebView2 is { } core && IsCompanionUrl(core.Source))
            {
                await webView.ExecuteScriptAsync(script);
                return true;
            }
        }
        catch (Exception error) when (error is InvalidOperationException or COMException)
        {
            if (!closing) CompanionLogger.Write("Executing a WebView2 hook failed.", error);
        }
        return false;
    }

    internal static void OpenHttpUrl(string? url)
    {
        if (CompanionBridgeClient.TryHttpUrl(url, out var uri))
            StartShell(new ProcessStartInfo(uri!.AbsoluteUri) { UseShellExecute = true });
    }

    internal static void OpenAvatarsFolder(string directory)
    {
        try { Directory.CreateDirectory(Path.Combine(directory, "default")); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return; }
        var start = new ProcessStartInfo("explorer.exe") { UseShellExecute = true };
        start.ArgumentList.Add(directory);
        StartShell(start);
    }

    internal static void StartShell(ProcessStartInfo start)
    {
        try { Process.Start(start)?.Dispose(); }
        catch (Win32Exception) { /* The shell handler may be unavailable. */ }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !closing)
        {
            closing = true;
            bridge.SessionChanged -= OnSessionChanged;
            bridge.StateReceived -= OnStateReceived;
            CancelCapture();
            hideTimer.Dispose();
            dropRetryTimer.Dispose();
            pendingDrops.Clear();
            activeDropAttempt = null;
        }
        base.Dispose(disposing);
    }

    private sealed record BubbleContext(string? SessionId, string? CommitmentId);
}

internal sealed record DroppedItem(
    string Kind,
    string? Name = null,
    string? Path = null,
    string? Mime = null,
    string? Base64 = null,
    string? Text = null,
    long? SizeBytes = null);

internal sealed record DroppedPayload(
    IReadOnlyList<DroppedItem> Items,
    ExternalWindowSnapshot? SourceWindow = null);

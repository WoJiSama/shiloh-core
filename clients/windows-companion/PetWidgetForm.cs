using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json;
using Timer = System.Windows.Forms.Timer;

namespace ShilohCompanion;

internal sealed class PetWidgetForm : Form
{
    private const int PetLogicalWidth = 56;
    private const int PetLogicalHeight = 56;
    private const int PeekVisibleWidth = 24;
    private const int MaxDropFiles = 4;
    private const int MaxDropImageBytes = 8 * 1024 * 1024;
    private const int MaxDropTextFileBytes = 64 * 1024;
    private const int MaxDropTextChars = 16_000;
    private const long PresenceHeartbeatMs = 60_000;
    private static readonly Dictionary<string, string> DropImageMimes = new(StringComparer.OrdinalIgnoreCase)
    {
        [".png"] = "image/png",
        [".jpg"] = "image/jpeg",
        [".jpeg"] = "image/jpeg",
        [".gif"] = "image/gif",
        [".webp"] = "image/webp",
        [".bmp"] = "image/bmp",
    };
    private static readonly HashSet<string> DropTextExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".txt", ".md", ".csv", ".tsv", ".log", ".json", ".xml", ".yaml", ".yml",
        ".cs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs",
        ".java", ".c", ".cpp", ".h", ".hpp", ".sql", ".sh", ".ps1", ".html", ".css",
        ".ini", ".toml", ".cfg", ".conf",
    };
    private const int HotkeyId = 1;
    private const uint MOD_ALT = 0x0001;
    private const uint MOD_CONTROL = 0x0002;
    private const uint MOD_NOREPEAT = 0x4000;
    private const uint VK_OEM_3 = 0xC0;
    private static readonly HotkeyPreset[] HotkeyPresets =
    [
        new("alt_grave", "Alt+`", "Alt + `（Esc 下方波浪键，推荐）", MOD_ALT, VK_OEM_3),
        new("ctrl_alt_k", "Ctrl+Alt+K", "Ctrl + Alt + K", MOD_CONTROL | MOD_ALT, (uint)'K'),
        new("ctrl_alt_s", "Ctrl+Alt+S", "Ctrl + Alt + S", MOD_CONTROL | MOD_ALT, (uint)'S'),
        new("alt_q", "Alt+Q", "Alt + Q", MOD_ALT, (uint)'Q'),
        new("alt_space", "Alt+Space", "Alt + Space", MOD_ALT, 0x20),
    ];
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly string stateDir;
    private readonly string avatarsDir;
    private readonly EventWaitHandle toggleEvent;
    private readonly EventWaitHandle stopEvent;
    private readonly CompanionBridgeClient bridge;
    private readonly SpeechBubbleForm bubble;
    private readonly CompanionChatForm chat;
    private readonly Timer animation = new() { Interval = 33 };
    private readonly Timer presenceTimer = new() { Interval = 5000 };
    private readonly Stopwatch animationClock = Stopwatch.StartNew();
    private readonly NotifyIcon tray;
    private readonly Icon trayIcon;
    private readonly ContextMenuStrip trayMenu = new();
    private readonly ToolStripMenuItem summonItem;
    private readonly ToolStripMenuItem showPetItem;
    private readonly ToolStripMenuItem edgeAutoHideItem;
    private readonly ToolStripMenuItem muteItem;
    private readonly ToolStripMenuItem hubItem;
    private readonly Dictionary<string, ToolStripMenuItem> hotkeyItems = new();
    private PetPreferences preferences;
    private RegisteredWaitHandle? toggleWait;
    private RegisteredWaitHandle? stopWait;
    private HotkeyPreset? activeHotkey;
    private bool closing;
    private bool connected;
    private bool streamConnected;
    private string personaId = "default";
    private string mood = "idle";
    private int avatarVersion;
    private (string Persona, string Mood, int Version)? avatarKey;
    private CancellationTokenSource? avatarRequest;
    private Image? avatar;
    private MemoryStream? avatarStream;
    private bool avatarAnimating;
    private CompanionBubble? queuedBubble;
    private Point restingLocation;
    private Point mouseStart;
    private Point dragStart;
    private bool pressing;
    private bool dragging;
    private bool pointerOver;
    private bool dropHovering;
    private string currentFocusState = "normal";
    private string? lastPresenceSentState;
    private long lastPresenceSentTick;
    private bool presenceSyncRequired = true;
    private CancellationTokenSource? presenceRequest;
    private DockEdge dockEdge;
    private int peekOffset;
    private long peekAfter;
    private float gazeX;
    private float gazeY;

    public PetWidgetForm(string stateDir, string sessionFile, EventWaitHandle toggleEvent, EventWaitHandle stopEvent)
    {
        this.stateDir = stateDir;
        avatarsDir = Path.Combine(Path.GetDirectoryName(sessionFile)!, "avatars");
        this.toggleEvent = toggleEvent;
        this.stopEvent = stopEvent;
        preferences = ReadPreference<PetPreferences>("companion-pet.json") ?? new PetPreferences();
        bridge = new CompanionBridgeClient(sessionFile, this);
        bubble = new SpeechBubbleForm(bridge, OpenBubbleContext);
        chat = new CompanionChatForm(stateDir, avatarsDir, bridge, bubble, () => Visible ? RestingBounds : null,
            SaveChatSize, new Size(preferences.ChatWidth, preferences.ChatHeight));
        chat.ScreenCaptureEnded += ShowQueuedBubble;
        chat.VisibleChanged += (_, _) => WakePet();
        bubble.VisibleChanged += (_, _) => WakePet();

        Text = "桌面小希洛";
        AccessibleName = Text;
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        DoubleBuffered = true;
        AllowDrop = true;
        SetStyle(ControlStyles.Selectable, false);
        Cursor = Cursors.Hand;
        ClientSize = new Size(PetLogicalWidth, PetLogicalHeight);
        var saved = preferences.X is { } x && preferences.Y is { } y ? new Point(x, y) : (Point?)null;
        var area = Screen.FromPoint(saved ?? Cursor.Position).WorkingArea;
        var initial = saved ?? new Point(area.Right - Width, area.Top + (int)(area.Height * 0.72));
        restingLocation = Location = WindowPlacement.Clamp(initial, Size, area);

        summonItem = new ToolStripMenuItem("", null, (_, _) => ToggleChat());
        showPetItem = new ToolStripMenuItem("显示桌面小希洛", null, (_, _) => SetPetVisible(!preferences.PetVisible));
        edgeAutoHideItem = new ToolStripMenuItem("贴边自动半隐藏", null, (_, _) => ToggleEdgeAutoHide());
        muteItem = new ToolStripMenuItem("静音普通气泡", null, (_, _) => ToggleMute());
        hubItem = new ToolStripMenuItem("打开 Shiloh Hub 控制台", null,
            (_, _) => CompanionChatForm.OpenHttpUrl(bridge.Session?.HubConsoleUrl)) { Enabled = false };
        var hotkeyMenu = new ToolStripMenuItem("切换快捷键");
        foreach (var preset in HotkeyPresets)
        {
            var item = new ToolStripMenuItem(preset.MenuText, null, (_, _) => SelectHotkey(preset));
            hotkeyItems.Add(preset.Id, item);
            hotkeyMenu.DropDownItems.Add(item);
        }
        trayMenu.Items.AddRange([summonItem, showPetItem, edgeAutoHideItem, muteItem, hotkeyMenu]);
        trayMenu.Items.Add("打开立绘文件夹", null, (_, _) => CompanionChatForm.OpenAvatarsFolder(avatarsDir));
        trayMenu.Items.Add(hubItem);
        trayMenu.Items.Add("查看节点日志", null, (_, _) => OpenLog());
        trayMenu.Items.Add("重新加载伴侣界面", null, (_, _) =>
        {
            bridge.RefreshSession();
            chat.Reload();
        });
        trayMenu.Items.Add(new ToolStripSeparator());
        trayMenu.Items.Add("退出伴侣", null, (_, _) => ExitCompanion());
        trayMenu.Opening += (_, _) => WakePet();
        trayMenu.Closed += (_, _) => WakePet();
        ContextMenuStrip = trayMenu;
        UpdateMenuChecks();

        trayIcon = CreateTrayIcon();
        tray = new NotifyIcon { Icon = trayIcon, Text = "Shiloh 桌面伴侣", ContextMenuStrip = trayMenu };
        tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) ToggleChat(); };

        bridge.SessionChanged += SessionChanged;
        bridge.StateReceived += ApplyState;
        bridge.MoodReceived += ApplyMood;
        bridge.BubbleReceived += ShowBubble;
        bridge.AvatarUpdated += update => ApplyAvatarVersion(update.AvatarVersion);
        bridge.StreamDisconnected += () =>
        {
            if (streamConnected) CompanionLogger.Write("Companion event stream disconnected.");
            streamConnected = false;
            connected = false;
            avatarKey = null;
            RenderLayered();
        };
        animation.Tick += (_, _) => AnimatePet();
        presenceTimer.Tick += (_, _) => PollPresence();
    }

    private int Scale(int value) => WindowPlacement.Scale(value, DeviceDpi);
    private Size PetSize => new(Scale(PetLogicalWidth), Scale(PetLogicalHeight));
    private Rectangle RestingBounds => new(restingLocation, PetSize);

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            parameters.ExStyle |= NativeMethods.WS_EX_NOACTIVATE | NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_LAYERED;
            return parameters;
        }
    }

    public void Start(bool show)
    {
        if (closing) return;
        CompanionLogger.Write("Desktop companion started.");
        toggleWait = ThreadPool.RegisterWaitForSingleObject(toggleEvent, (_, _) => DispatchUi(ToggleChat),
            null, Timeout.Infinite, executeOnlyOnce: false);
        stopWait = ThreadPool.RegisterWaitForSingleObject(stopEvent, (_, _) => DispatchUi(ExitCompanion),
            null, Timeout.Infinite, executeOnlyOnce: true);

        PlacePet(restingLocation, Screen.FromPoint(restingLocation).WorkingArea);
        if (preferences.PetVisible) Show();
        tray.Visible = true;
        bridge.Start();
        chat.Reload();
        PollPresence();
        presenceTimer.Start();
        if (show) ToggleChat();
        else tray.ShowBalloonTip(3000, "Shiloh 桌面伴侣已就绪",
            activeHotkey is { } hotkey ? $"按 {hotkey.Label} 或点击托盘图标打开对话面板" : "点击系统托盘图标打开对话面板",
            ToolTipIcon.Info);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        RegisterPreferredHotkey();
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        UnregisterGlobalHotkey();
        base.OnHandleDestroyed(e);
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == NativeMethods.WM_HOTKEY && message.WParam == HotkeyId)
        {
            ToggleChat();
            return;
        }
        if (message.Msg == NativeMethods.WM_MOUSEACTIVATE)
        {
            message.Result = NativeMethods.MA_NOACTIVATE;
            return;
        }
        base.WndProc(ref message);
    }

    private void RegisterPreferredHotkey()
    {
        var saved = ReadPreference<HotkeyPreference>("companion-hotkey.json")?.Hotkey;
        var preferred = HotkeyPresets.FirstOrDefault(preset => preset.Id == saved);
        if (preferred is not null) TryRegisterHotkey(preferred);
        foreach (var preset in HotkeyPresets)
        {
            if (activeHotkey is not null) break;
            if (preset != preferred) TryRegisterHotkey(preset);
        }
        if (preferred is null && activeHotkey is { } selected)
            SavePreference("companion-hotkey.json", new HotkeyPreference(selected.Id));
        UpdateHotkeyMenu();
    }

    private bool TryRegisterHotkey(HotkeyPreset preset)
    {
        if (!NativeMethods.RegisterHotKey(Handle, HotkeyId, preset.Modifiers | MOD_NOREPEAT, preset.VirtualKey)) return false;
        activeHotkey = preset;
        return true;
    }

    private void UnregisterGlobalHotkey()
    {
        if (activeHotkey is null) return;
        if (IsHandleCreated) NativeMethods.UnregisterHotKey(Handle, HotkeyId);
        activeHotkey = null;
    }

    private void SelectHotkey(HotkeyPreset preset)
    {
        if (closing || !IsHandleCreated || activeHotkey == preset) return;
        var previous = activeHotkey;
        UnregisterGlobalHotkey();
        if (TryRegisterHotkey(preset))
        {
            SavePreference("companion-hotkey.json", new HotkeyPreference(preset.Id));
            tray.ShowBalloonTip(2500, "Shiloh 快捷键已更新", $"按 {preset.Label} 打开对话面板", ToolTipIcon.Info);
        }
        else
        {
            if (previous is not null) TryRegisterHotkey(previous);
            var detail = activeHotkey is { } hotkey ? $"已保留 {hotkey.Label}" : "请尝试其他快捷键";
            tray.ShowBalloonTip(3000, "快捷键已被占用", $"{preset.Label} 已被其他程序占用，{detail}", ToolTipIcon.Warning);
        }
        UpdateHotkeyMenu();
    }

    private void UpdateHotkeyMenu()
    {
        summonItem.Text = $"呼出 / 收起对话面板 ({activeHotkey?.Label ?? "热键不可用"})";
        foreach (var (id, item) in hotkeyItems) item.Checked = activeHotkey?.Id == id;
    }

    private void DispatchUi(Action action)
    {
        if (closing || IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(() => { if (!closing) action(); }); }
        catch (InvalidOperationException) { }
    }

    private void ToggleChat()
    {
        if (closing) return;
        WakePet();
        chat.ToggleDrawer();
    }

    private void OpenBubbleContext(string? sessionId, string? commitmentId)
    {
        WakePet();
        chat.OpenBubbleContext(sessionId, commitmentId);
    }

    private void SetPetVisible(bool visible)
    {
        preferences = preferences with { PetVisible = visible };
        if (visible)
        {
            PlacePet(restingLocation, Screen.FromPoint(restingLocation).WorkingArea);
            Show();
        }
        else Hide();
        SavePetPreferences();
    }

    private void ToggleEdgeAutoHide()
    {
        preferences = preferences with { EdgeAutoHide = !preferences.EdgeAutoHide };
        WakePet();
        SavePetPreferences();
    }

    private void ToggleMute()
    {
        preferences = preferences with { MuteBubbles = !preferences.MuteBubbles };
        if (preferences.MuteBubbles && !bubble.IsPriority) bubble.Dismiss();
        SavePetPreferences();
    }

    private void UpdateMenuChecks()
    {
        showPetItem.Checked = preferences.PetVisible;
        edgeAutoHideItem.Checked = preferences.EdgeAutoHide;
        muteItem.Checked = preferences.MuteBubbles;
    }

    private void SaveChatSize(Size size)
    {
        preferences = preferences with { ChatWidth = size.Width, ChatHeight = size.Height };
        SavePetPreferences();
    }

    private void SavePetPreferences()
    {
        preferences = preferences with { X = restingLocation.X, Y = restingLocation.Y };
        SavePreference("companion-pet.json", preferences);
        UpdateMenuChecks();
    }

    private T? ReadPreference<T>(string name)
    {
        try { return JsonSerializer.Deserialize<T>(File.ReadAllText(Path.Combine(stateDir, name)), JsonOptions); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { return default; }
    }

    private void SavePreference<T>(string name, T preference)
    {
        var path = Path.Combine(stateDir, name);
        var temporary = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            Directory.CreateDirectory(stateDir);
            File.WriteAllText(temporary, JsonSerializer.Serialize(preference, JsonOptions));
            File.Move(temporary, path, overwrite: true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            try { File.Delete(temporary); }
            catch (Exception cleanupError) when (cleanupError is IOException or UnauthorizedAccessException) { }
        }
    }

    private void OpenLog()
    {
        var path = Path.Combine(stateDir, "pc-node.log");
        if (!File.Exists(path)) return;
        var start = new ProcessStartInfo("notepad.exe") { UseShellExecute = true };
        start.ArgumentList.Add(path);
        CompanionChatForm.StartShell(start);
    }

    private void SessionChanged(CompanionSession? session)
    {
        CompanionLogger.Write(session is null ? "Companion session closed." : "Companion session detected.");
        hubItem.Enabled = session is not null;
        connected = false;
        streamConnected = false;
        personaId = "default";
        mood = "idle";
        avatarVersion = 0;
        avatarKey = null;
        avatarRequest?.Cancel();
        SetAvatar(null, null);
        queuedBubble = null;
        bubble.Dismiss();
        ResetPresenceSync();
        if (session is not null) PollPresence();
    }

    private void ApplyState(CompanionState state)
    {
        if (!streamConnected)
        {
            streamConnected = true;
            CompanionLogger.Write("Companion event stream connected.");
            ResetPresenceSync();
            PollPresence();
        }
        connected = state.Connected;
        avatarVersion = Math.Max(avatarVersion, state.AvatarVersion);
        SetMood(state.PersonaId ?? state.Mood?.PersonaId, state.Mood?.Mood);
    }

    private void ApplyMood(CompanionMood update)
    {
        SetMood(update.PersonaId, update.Mood);
        if (update.Mood == "alert") WakePet();
    }

    private void SetMood(string? persona, string? next)
    {
        personaId = string.IsNullOrWhiteSpace(persona) ? "default" : persona;
        var previous = mood;
        mood = MoodPalette.Normalize(next);
        if (mood == "alert" && previous != mood) WakePet();
        RefreshAvatar();
        RenderLayered();
    }

    private void ApplyAvatarVersion(int version)
    {
        avatarVersion = Math.Max(avatarVersion, version);
        RefreshAvatar();
    }

    private void RefreshAvatar()
    {
        var key = (personaId, mood, avatarVersion);
        if (bridge.Session is null || avatarKey == key) return;
        avatarKey = key;
        avatarRequest?.Cancel();
        SetAvatar(null, null);
        avatarRequest = new CancellationTokenSource();
        _ = LoadAvatarAsync(personaId, mood, avatarRequest);
    }

    private async Task LoadAvatarAsync(string persona, string avatarMood, CancellationTokenSource request)
    {
        MemoryStream? stream = null;
        Image? image = null;
        try
        {
            var bytes = await bridge.FetchAvatarBytesAsync(persona, avatarMood, request.Token);
            if (closing || request.IsCancellationRequested || bytes is null) return;
            stream = new MemoryStream(bytes, writable: false);
            image = Image.FromStream(stream, useEmbeddedColorManagement: false, validateImageData: true);
            if (image.RawFormat.Guid != ImageFormat.Png.Guid && image.RawFormat.Guid != ImageFormat.Gif.Guid) return;
            SetAvatar(image, stream);
            image = null;
            stream = null;
        }
        catch (Exception error) when (error is ArgumentException or ExternalException or OutOfMemoryException)
        {
            CompanionLogger.Write("Avatar loading failed.", error);
        }
        finally
        {
            image?.Dispose();
            stream?.Dispose();
            if (ReferenceEquals(avatarRequest, request)) avatarRequest = null;
            request.Dispose();
        }
    }

    private void AvatarFrameChanged(object? sender, EventArgs e) =>
        DispatchUi(() => { if (avatarAnimating && ReferenceEquals(sender, avatar)) RenderLayered(); });

    private void SetAvatar(Image? image, MemoryStream? stream)
    {
        if (avatar is not null)
        {
            if (avatarAnimating) ImageAnimator.StopAnimate(avatar, AvatarFrameChanged);
            avatar.Dispose();
        }
        avatarAnimating = false;
        avatarStream?.Dispose();
        avatar = image;
        avatarStream = stream;
        UpdateAvatarAnimation();
        RenderLayered();
    }

    private void UpdateAvatarAnimation()
    {
        if (avatar is not { } image) return;
        var animate = !closing && animation.Enabled && ImageAnimator.CanAnimate(image);
        if (animate == avatarAnimating) return;
        if (animate) ImageAnimator.Animate(image, AvatarFrameChanged);
        else ImageAnimator.StopAnimate(image, AvatarFrameChanged);
        avatarAnimating = animate;
    }

    private bool PauseAnimation => currentFocusState is "away" or "fullscreen_game";

    private void UpdateAnimation()
    {
        animation.Enabled = Visible && !PauseAnimation;
        UpdateAvatarAnimation();
    }

    private void PollPresence()
    {
        if (closing) return;
        var next = NativeMethods.ClassifyFocusState(Environment.ProcessId, currentFocusState);
        if (next != currentFocusState)
        {
            CompanionLogger.Write($"Flow Guard changed from {currentFocusState} to {next}.");
            currentFocusState = next;
            UpdateAnimation();
        }
        if (currentFocusState == "fullscreen_game" && bubble.Visible && !bubble.IsPriority)
            bubble.Dismiss();
        if (Visible && PauseAnimation) UpdatePeek(animate: false);
        if (bridge.Session is not null && presenceRequest is null &&
            (presenceSyncRequired || next != lastPresenceSentState ||
             Environment.TickCount64 - lastPresenceSentTick >= PresenceHeartbeatMs))
            _ = SendPresenceAsync(next);
    }

    private void ResetPresenceSync()
    {
        presenceSyncRequired = true;
        presenceRequest?.Cancel();
        presenceRequest = null;
    }

    private async Task SendPresenceAsync(string focusState)
    {
        using var request = new CancellationTokenSource();
        presenceRequest = request;
        try
        {
            if (await bridge.SendPresenceAsync(focusState, request.Token) && ReferenceEquals(presenceRequest, request))
            {
                lastPresenceSentState = focusState;
                lastPresenceSentTick = Environment.TickCount64;
                presenceSyncRequired = false;
            }
        }
        finally
        {
            if (ReferenceEquals(presenceRequest, request)) presenceRequest = null;
        }
    }

    private void ShowBubble(CompanionBubble item)
    {
        WakePet();
        if ((preferences.MuteBubbles || currentFocusState == "fullscreen_game") && !item.IsPriority ||
            item.Category == "reply" && chat.Visible) return;
        if (chat.IsCapturing)
        {
            if (queuedBubble?.IsPriority != true || item.IsPriority) queuedBubble = item;
            return;
        }
        bubble.ShowBubble(item, dragging ? Bounds : RestingBounds);
    }

    private void ShowQueuedBubble()
    {
        if (queuedBubble is not { } item) return;
        queuedBubble = null;
        ShowBubble(item);
    }

    protected override void OnVisibleChanged(EventArgs e)
    {
        base.OnVisibleChanged(e);
        if (closing) return;
        UpdateAnimation();
        if (Visible) RenderLayered();
        else
        {
            pressing = dragging = pointerOver = false;
            Capture = false;
        }
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (e.Button != MouseButtons.Left) return;
        pressing = true;
        mouseStart = Cursor.Position;
        dragStart = restingLocation;
        Capture = true;
        WakePet();
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        if (pressing) MovePet(Cursor.Position);
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
        base.OnMouseUp(e);
        if (e.Button == MouseButtons.Left && pressing) FinishPress(Cursor.Position);
    }

    private void MovePet(Point cursor)
    {
        var dx = cursor.X - mouseStart.X;
        var dy = cursor.Y - mouseStart.Y;
        var threshold = Scale(5);
        if (!dragging && (long)dx * dx + (long)dy * dy < threshold * threshold) return;
        dragging = true;
        peekOffset = 0;
        Bounds = new Rectangle(new Point(dragStart.X + dx, dragStart.Y + dy), PetSize);
        RenderLayered();
        bubble.Reanchor(Bounds);
    }

    private void FinishPress(Point cursor)
    {
        MovePet(cursor);
        pressing = false;
        Capture = false;
        if (!dragging)
        {
            ToggleChat();
            return;
        }

        dragging = false;
        PlacePet(Location, Screen.FromPoint(cursor).WorkingArea);
        SavePetPreferences();
    }

    private void PlacePet(Point location, Rectangle area)
    {
        var size = PetSize;
        var point = WindowPlacement.Clamp(location, size, area);
        var rightEdge = Math.Max(area.Left, area.Right - size.Width);
        var snap = Scale(24);
        dockEdge = DockEdge.None;
        if (point.X - area.Left <= snap)
        {
            point.X = area.Left;
            dockEdge = DockEdge.Left;
        }
        else if (rightEdge - point.X <= snap)
        {
            point.X = rightEdge;
            dockEdge = DockEdge.Right;
        }

        restingLocation = point;
        peekOffset = 0;
        UpdatePetBounds();
        WakePet();
        bubble.Reanchor(RestingBounds);
    }

    private void UpdatePetBounds()
    {
        // Keep only the visible strip in the monitor's working area, including at a shared monitor edge.
        var size = PetSize;
        var left = restingLocation.X + (dockEdge == DockEdge.Right ? peekOffset : 0);
        Bounds = new Rectangle(left, restingLocation.Y, size.Width - peekOffset, size.Height);
        RenderLayered();
    }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        e.Cancel = true;
        base.OnDpiChanged(e);
        if (!IsHandleCreated) return;
        BeginInvoke(() =>
        {
            if (closing) return;
            if (dragging) MovePet(Cursor.Position);
            else PlacePet(restingLocation, Screen.FromPoint(restingLocation).WorkingArea);
        });
    }

    protected override void OnMouseEnter(EventArgs e)
    {
        base.OnMouseEnter(e);
        pointerOver = true;
        WakePet();
        RenderLayered();
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        pointerOver = false;
        WakePet();
        RenderLayered();
    }

    protected override void OnDragEnter(DragEventArgs e)
    {
        base.OnDragEnter(e);
        if (closing || e.Data is null ||
            !(e.Data.GetDataPresent(DataFormats.FileDrop) ||
              e.Data.GetDataPresent(DataFormats.UnicodeText) ||
              e.Data.GetDataPresent(DataFormats.Text)))
        {
            e.Effect = DragDropEffects.None;
            return;
        }
        e.Effect = DragDropEffects.Copy;
        dropHovering = true;
        WakePet();
        RenderLayered();
    }

    protected override void OnDragLeave(EventArgs e)
    {
        base.OnDragLeave(e);
        dropHovering = false;
        WakePet();
        RenderLayered();
    }

    protected override void OnDragDrop(DragEventArgs e)
    {
        base.OnDragDrop(e);
        dropHovering = false;
        WakePet();
        RenderLayered();
        if (closing || e.Data is not { } data) return;

        var source = NativeMethods.CaptureExternalForegroundWindow(Environment.ProcessId) is { } w
            ? new ExternalWindowSnapshot(w.AppName, w.Title, w.Pid, w.CapturedAt)
            : null;
        if (data.GetDataPresent(DataFormats.FileDrop) && data.GetData(DataFormats.FileDrop) is string[] files)
        {
            _ = PrepareDroppedFilesAsync(files.Take(MaxDropFiles).ToArray(), source, bridge.Session);
            return;
        }

        string? droppedText = null;
        if (data.GetDataPresent(DataFormats.UnicodeText))
            droppedText = data.GetData(DataFormats.UnicodeText) as string;
        else if (data.GetDataPresent(DataFormats.Text))
            droppedText = data.GetData(DataFormats.Text) as string;

        if (!string.IsNullOrWhiteSpace(droppedText))
        {
            var trimmed = droppedText.Trim();
            if (trimmed.Length > MaxDropTextChars) trimmed = trimmed[..MaxDropTextChars];
            var kind = CompanionBridgeClient.TryHttpUrl(trimmed, out _) ? "url" : "text";
            chat.OpenWithDroppedPayload(new DroppedPayload([new DroppedItem(kind, Text: trimmed)], source));
        }
    }

    private async Task PrepareDroppedFilesAsync(string[] files, ExternalWindowSnapshot? source, CompanionSession? session)
    {
        var items = await Task.Run(() => ExtractDroppedFiles(files)).ConfigureAwait(false);
        if (items.Count == 0) return;
        DispatchUi(() =>
        {
            if (session is null || ReferenceEquals(session, bridge.Session))
                chat.OpenWithDroppedPayload(new DroppedPayload(items, source));
        });
    }

    private static List<DroppedItem> ExtractDroppedFiles(string[] files)
    {
        var items = new List<DroppedItem>(files.Length);
        foreach (var path in files)
        {
            if (string.IsNullOrWhiteSpace(path)) continue;
            var name = Path.GetFileName(path);
            try
            {
                if (Directory.Exists(path))
                {
                    items.Add(new DroppedItem("file_ref", Name: name, Path: path));
                    continue;
                }
                if (!File.Exists(path)) continue;
                var info = new FileInfo(path);
                var length = info.Length;
                if (DropImageMimes.TryGetValue(info.Extension, out var mime) && length is > 0 and <= MaxDropImageBytes &&
                    ReadDropFile(path, MaxDropImageBytes) is { } image)
                {
                    items.Add(new DroppedItem("image", Name: name, Path: path, Mime: mime,
                        Base64: Convert.ToBase64String(image), SizeBytes: image.Length));
                }
                else if (DropTextExtensions.Contains(info.Extension) && length is > 0 and <= MaxDropTextFileBytes &&
                    ReadDropFile(path, MaxDropTextFileBytes) is { } text && Array.IndexOf(text, (byte)0) < 0)
                {
                    items.Add(new DroppedItem("text_file", Name: name, Path: path, Mime: "text/plain",
                        Base64: Convert.ToBase64String(text), Text: System.Text.Encoding.UTF8.GetString(text), SizeBytes: text.Length));
                }
                else items.Add(new DroppedItem("file_ref", Name: name, Path: path, SizeBytes: length));
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
            {
                CompanionLogger.Write("Reading a dropped file failed.", error);
                items.Add(new DroppedItem("file_ref", Name: name, Path: path));
            }
        }
        return items;
    }

    private static byte[]? ReadDropFile(string path, int maxBytes)
    {
        using var stream = File.OpenRead(path);
        var length = stream.Length;
        if (length <= 0 || length > maxBytes) return null;
        var bytes = new byte[(int)length];
        stream.ReadExactly(bytes);
        return bytes;
    }

    private void WakePet()
    {
        peekAfter = Environment.TickCount64 + 3000;
        if (!closing && Visible && PauseAnimation) UpdatePeek(animate: false);
    }

    private void AnimatePet()
    {
        if (pressing)
        {
            // A non-activating window can lose mouse messages once the pointer leaves its bounds.
            var button = SystemInformation.MouseButtonsSwapped ? 0x02 : 0x01;
            if (NativeMethods.GetAsyncKeyState(button) < 0) MovePet(Cursor.Position);
            else FinishPress(Cursor.Position);
        }

        UpdatePeek(animate: true);
    }

    private void UpdatePeek(bool animate)
    {
        var canPeek = preferences.EdgeAutoHide && dockEdge != DockEdge.None && !pressing && !pointerOver && !dropHovering &&
            !chat.Visible && !chat.IsCapturing && !bubble.Visible && !trayMenu.Visible;
        var shouldPeek = currentFocusState == "fullscreen_game" || Environment.TickCount64 >= peekAfter;
        var target = canPeek && shouldPeek ? Math.Max(0, PetSize.Width - Scale(PeekVisibleWidth)) : 0;
        var delta = target - peekOffset;
        if (!dragging && delta != 0)
        {
            peekOffset = animate ? peekOffset + Math.Sign(delta) * (int)Math.Ceiling(Math.Abs(delta) * 0.36) : target;
            UpdatePetBounds();
        }
        else if (animate && avatar is null) RenderLayered();
    }

    protected override void OnPaintBackground(PaintEventArgs e) { }

    protected override void OnPaint(PaintEventArgs e) { }

    private void RenderLayered()
    {
        if (closing || !IsHandleCreated || !Visible) return;
        var width = Math.Max(1, Width);
        var height = Math.Max(1, Height);
        using var surface = new Bitmap(width, height, PixelFormat.Format32bppPArgb);
        using (var graphics = Graphics.FromImage(surface))
        {
            graphics.Clear(Color.Transparent);
            graphics.SmoothingMode = SmoothingMode.AntiAlias;
            graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
            graphics.CompositingQuality = CompositingQuality.HighQuality;
            graphics.TranslateTransform(dockEdge == DockEdge.Left ? -peekOffset : 0, 0);
            graphics.ScaleTransform(DeviceDpi / 96f, DeviceDpi / 96f);
            PaintMinimalWidget(graphics);
        }
        NativeMethods.ApplyLayeredBitmap(Handle, surface, Location);
    }

    private void PaintMinimalWidget(Graphics graphics)
    {
        var displayMood = dropHovering ? "curious" : mood;
        var tint = connected ? MoodPalette.Accent(displayMood) : Color.FromArgb(116, 128, 148);
        if (avatar is { } image)
        {
            try
            {
                PaintCustomAvatar(graphics, image, tint, dropHovering);
                return;
            }
            catch (Exception error) when (error is ArgumentException or ExternalException or OutOfMemoryException)
            {
                SetAvatar(null, null);
            }
        }
        PaintMinimalFace(graphics, tint, displayMood);
    }

    private static void PaintCustomAvatar(Graphics graphics, Image image, Color tint, bool highlight)
    {
        ImageAnimator.UpdateFrames(image);
        var rect = new RectangleF(4f, 4f, 48f, 48f);
        using var framePath = new GraphicsPath();
        framePath.AddEllipse(rect);
        using var shadowBrush = new SolidBrush(Color.FromArgb(62, 0, 0, 0));
        graphics.FillEllipse(shadowBrush, rect.X, rect.Y + 1.5f, rect.Width, rect.Height);

        var previous = graphics.Save();
        try
        {
            graphics.SetClip(framePath);
            graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
            var side = Math.Min(image.Width, image.Height);
            graphics.DrawImage(image, rect,
                new RectangleF((image.Width - side) / 2f, (image.Height - side) / 2f, side, side), GraphicsUnit.Pixel);
        }
        finally
        {
            graphics.Restore(previous);
        }
        using var rim = new Pen(Color.FromArgb(highlight ? 245 : 190, tint), highlight ? 2.0f : 1.3f);
        graphics.DrawEllipse(rim, rect);
    }

    private void PaintMinimalFace(Graphics graphics, Color tint, string displayMood)
    {
        var time = animationClock.Elapsed.TotalSeconds;
        var breathFreq = displayMood switch { "sleepy" => 1.3, "cozy" => 1.15, "amused" => 3.2, _ => 2.1 };
        var breathAmp = displayMood switch { "sleepy" => 0.45f, "cozy" => 0.95f, "amused" => 0.85f, _ => 0.75f };
        var breath = (float)Math.Sin(time * breathFreq) * breathAmp;
        var cx = PetLogicalWidth / 2f;
        var cy = PetLogicalHeight / 2f + breath;
        var radius = 23.5f;
        var faceRect = new RectangleF(cx - radius, cy - radius, radius * 2f, radius * 2f);

        // Smooth natural blink every 4.3 seconds.
        var blinkPhase = time % 4.3;
        var blinkAmount = blinkPhase > 4.13 ? (float)Math.Sin(((blinkPhase - 4.13) / 0.17) * Math.PI) : 0f;

        // Subtle dual-eye cursor gaze tracking with smooth damping.
        var targetX = 0f;
        var targetY = 0f;
        if (displayMood == "thinking")
        {
            targetX = 2.6f + (float)Math.Sin(time * 1.9) * 1.6f;
            targetY = -2.2f + (float)Math.Cos(time * 1.4) * 0.6f;
        }
        else if (displayMood is "idle" or "happy" or "working" or "curious" or "focused")
        {
            var centerScreenX = Location.X + Width / 2f;
            var centerScreenY = Location.Y + Height / 2f;
            var dx = Cursor.Position.X - centerScreenX;
            var dy = Cursor.Position.Y - centerScreenY;
            var dist = MathF.Sqrt(dx * dx + dy * dy);
            if (dist > 1f)
            {
                var strength = MathF.Min(1f, dist / 260f);
                targetX = (dx / dist) * 3.4f * strength;
                targetY = (dy / dist) * 2.4f * strength;
            }
            if (displayMood == "curious")
            {
                targetY -= 0.7f;
            }
        }
        gazeX += (targetX - gazeX) * 0.18f;
        gazeY += (targetY - gazeY) * 0.18f;

        // Soft ambient drop shadow beneath the round face.
        using (var shadowBrush = new SolidBrush(Color.FromArgb(62, 4, 7, 14)))
            graphics.FillEllipse(shadowBrush, cx - radius - 0.5f, cy - radius + 1.8f, (radius + 0.5f) * 2f, (radius + 0.5f) * 2f);

        // Minimalist matte dark round face.
        using (var faceFill = new LinearGradientBrush(faceRect,
            Color.FromArgb(245, 25, 31, 44), Color.FromArgb(248, 13, 17, 25), LinearGradientMode.Vertical))
        {
            graphics.FillEllipse(faceFill, faceRect);
        }

        // Focused mood: cool subtle concentric inner accent ring.
        if (connected && displayMood == "focused")
        {
            var inner = RectangleF.Inflate(faceRect, -3.0f, -3.0f);
            using var focusRing = new Pen(Color.FromArgb(95, tint), 1.0f);
            graphics.DrawEllipse(focusRing, inner);
        }

        // Subtle inner top sheen for soft tactile depth.
        using (var sheenClip = new GraphicsPath())
        {
            sheenClip.AddEllipse(faceRect);
            var saved = graphics.Save();
            try
            {
                graphics.SetClip(sheenClip);
                using var sheenBrush = new SolidBrush(Color.FromArgb(16, 255, 255, 255));
                graphics.FillEllipse(sheenBrush, cx - radius * 0.85f, cy - radius * 1.15f, radius * 1.7f, radius * 1.05f);
            }
            finally { graphics.Restore(saved); }
        }

        // Cute pair of expressive minimalist eyes inside the round face.
        var eyeGap = 7.6f;
        var leftX = cx - eyeGap + gazeX;
        var rightX = cx + eyeGap + gazeX;
        var eyeY = cy + 0.5f + gazeY;
        var pulse = displayMood == "alert" ? (float)(0.78 + 0.22 * Math.Sin(time * 7.2)) : 1f;
        var eyeColor = connected
            ? Color.FromArgb((int)(242 * pulse), BlendLight(tint, 0.35f))
            : Color.FromArgb(175, 132, 144, 165);
        var glowColor = Color.FromArgb((int)(62 * pulse), tint);

        if (!connected)
        {
            // Calm offline resting eyes.
            using var dimPen = new Pen(eyeColor, 2.2f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
            graphics.DrawLine(dimPen, leftX - 3.0f, eyeY, leftX + 3.0f, eyeY);
            graphics.DrawLine(dimPen, rightX - 3.0f, eyeY, rightX + 3.0f, eyeY);
        }
        else if (displayMood == "happy" && blinkAmount < 0.35f)
        {
            // Cute smiling crescent eyes (◠  ◠).
            PaintEyeArc(graphics, leftX, eyeY + 1.5f, 4.1f, -4.6f, eyeColor, glowColor);
            PaintEyeArc(graphics, rightX, eyeY + 1.5f, 4.1f, -4.6f, eyeColor, glowColor);
        }
        else if (displayMood == "amused")
        {
            // Joyful laughing crescent eyes (^  ^) with soft rosy cheeks.
            PaintCheekBlush(graphics, leftX - 3.2f, eyeY + 5.2f, Color.FromArgb(72, 245, 132, 146));
            PaintCheekBlush(graphics, rightX + 3.2f, eyeY + 5.2f, Color.FromArgb(72, 245, 132, 146));
            PaintEyeArc(graphics, leftX, eyeY + 2.2f, 4.0f, -6.2f, eyeColor, glowColor);
            PaintEyeArc(graphics, rightX, eyeY + 2.2f, 4.0f, -6.2f, eyeColor, glowColor);
        }
        else if (displayMood == "sleepy")
        {
            // Relaxed sleepy drooped eyes (◡  ◡).
            PaintEyeArc(graphics, leftX, eyeY - 0.5f, 3.8f, 3.4f, eyeColor, glowColor);
            PaintEyeArc(graphics, rightX, eyeY - 0.5f, 3.8f, 3.4f, eyeColor, glowColor);
        }
        else if (displayMood == "cozy")
        {
            // Soft half-closed relaxed warm eyes with gentle warm cheek tint.
            PaintCheekBlush(graphics, leftX - 3.0f, eyeY + 4.8f, Color.FromArgb(58, 240, 155, 155));
            PaintCheekBlush(graphics, rightX + 3.0f, eyeY + 4.8f, Color.FromArgb(58, 240, 155, 155));
            PaintEyeArc(graphics, leftX, eyeY + 0.6f, 4.0f, -2.0f, eyeColor, glowColor);
            PaintEyeArc(graphics, rightX, eyeY + 0.6f, 4.0f, -2.0f, eyeColor, glowColor);
        }
        else if (displayMood == "curious")
        {
            // Wide bright curious eyes with subtle tilted gaze + small sparkle.
            var open = Math.Max(0.18f, 1f - blinkAmount * 0.85f);
            var eyeW = 6.6f;
            var leftH = 10.2f * open;
            var rightH = 9.4f * open;
            PaintCuteEyeCapsule(graphics, leftX, eyeY - 0.7f, eyeW, leftH, eyeColor, glowColor, open > 0.55f);
            PaintCuteEyeCapsule(graphics, rightX, eyeY + 0.7f, eyeW, rightH, eyeColor, glowColor, open > 0.55f);
            var sparkleAlpha = (int)(175 + 75 * Math.Sin(time * 5.2));
            PaintSparkle(graphics, cx + 15.2f, cy - 13.8f, 3.1f, Color.FromArgb(sparkleAlpha, BlendLight(tint, 0.55f)));
        }
        else
        {
            var open = Math.Max(0.14f, 1f - blinkAmount * 0.88f);
            var eyeW = displayMood == "alert" ? 6.6f : displayMood == "focused" ? 6.4f : 6.0f;
            var leftH = (displayMood == "alert" ? 9.8f : displayMood == "working" ? 7.2f : displayMood == "focused" ? 6.2f : displayMood == "thinking" ? 9.4f : 8.8f) * open;
            var rightH = (displayMood == "alert" ? 9.8f : displayMood == "working" ? 7.2f : displayMood == "focused" ? 6.2f : displayMood == "thinking" ? 6.6f : 8.8f) * open;
            PaintCuteEyeCapsule(graphics, leftX, eyeY, eyeW, leftH, eyeColor, glowColor, open > 0.55f);
            PaintCuteEyeCapsule(graphics, rightX, eyeY, eyeW, rightH, eyeColor, glowColor, open > 0.55f);

            // Working / focused moods: subtle crisp slanted focus trim above the eyes.
            if (displayMood is "working" or "focused" && open > 0.45f)
            {
                var slant = displayMood == "focused" ? 1.0f : 1.4f;
                using var cut = new Pen(Color.FromArgb(245, 19, 24, 35), 2.1f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
                graphics.DrawLine(cut, leftX - 3.5f, eyeY - leftH / 2f - 0.6f, leftX + 3.5f, eyeY - leftH / 2f + slant);
                graphics.DrawLine(cut, rightX - 3.5f, eyeY - rightH / 2f + slant, rightX + 3.5f, eyeY - rightH / 2f - 0.6f);
            }
        }

        // Ultra-thin minimalist hairline rim reflecting mood.
        var rimAlpha = dropHovering ? 245 : pointerOver ? 235 : (displayMood is "alert" or "focused" ? 225 : 145);
        using var outerRim = new Pen(Color.FromArgb(rimAlpha, tint), dropHovering ? 1.9f : pointerOver ? 1.5f : 1.15f);
        graphics.DrawEllipse(outerRim, faceRect);
    }

    private static void PaintCheekBlush(Graphics graphics, float x, float y, Color color)
    {
        using var brush = new SolidBrush(color);
        graphics.FillEllipse(brush, x - 3.2f, y - 1.8f, 6.4f, 3.6f);
    }

    private static void PaintSparkle(Graphics graphics, float x, float y, float radius, Color color)
    {
        var inner = radius * 0.34f;
        var pts = new PointF[]
        {
            new(x, y - radius), new(x + inner, y - inner),
            new(x + radius, y), new(x + inner, y + inner),
            new(x, y + radius), new(x - inner, y + inner),
            new(x - radius, y), new(x - inner, y - inner),
        };
        using var brush = new SolidBrush(color);
        graphics.FillPolygon(brush, pts);
    }

    private static void PaintCuteEyeCapsule(Graphics graphics, float x, float y, float w, float h, Color core, Color glow, bool glint)
    {
        var glowRect = new RectangleF(x - w / 2f - 1.6f, y - h / 2f - 1.6f, w + 3.2f, h + 3.2f);
        var coreRect = new RectangleF(x - w / 2f, y - h / 2f, w, h);
        using (var glowPath = CreateCapsule(glowRect))
        using (var glowBrush = new SolidBrush(glow))
            graphics.FillPath(glowBrush, glowPath);
        using (var corePath = CreateCapsule(coreRect))
        using (var coreBrush = new SolidBrush(core))
            graphics.FillPath(coreBrush, corePath);
        if (glint && h >= 5.2f)
        {
            using var dot = new SolidBrush(Color.FromArgb(230, 255, 255, 255));
            graphics.FillEllipse(dot, x - w * 0.24f, y - h * 0.28f, 2.0f, 2.0f);
        }
    }

    private static void PaintEyeArc(Graphics graphics, float x, float y, float halfW, float curveY, Color core, Color glow)
    {
        using var arc = new GraphicsPath();
        arc.AddBezier(x - halfW, y, x - halfW * 0.45f, y + curveY, x + halfW * 0.45f, y + curveY, x + halfW, y);
        using var glowPen = new Pen(glow, 4.6f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
        using var corePen = new Pen(core, 2.35f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
        graphics.DrawPath(glowPen, arc);
        graphics.DrawPath(corePen, arc);
    }

    private static GraphicsPath CreateCapsule(RectangleF rect)
    {
        var r = Math.Min(rect.Width, rect.Height) / 2f;
        return CreateRoundedRect(rect, Math.Max(0.5f, r));
    }

    private static Color BlendLight(Color color, float amount) => Color.FromArgb(
        (int)(color.R + (255 - color.R) * amount),
        (int)(color.G + (255 - color.G) * amount),
        (int)(color.B + (255 - color.B) * amount));

    private static GraphicsPath CreateRoundedRect(RectangleF bounds, float radius)
    {
        var d = radius * 2f;
        var path = new GraphicsPath();
        path.AddArc(bounds.Left, bounds.Top, d, d, 180, 90);
        path.AddArc(bounds.Right - d, bounds.Top, d, d, 270, 90);
        path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
        path.AddArc(bounds.Left, bounds.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    private static Icon CreateTrayIcon()
    {
        using var bitmap = new Bitmap(32, 32);
        using var graphics = Graphics.FromImage(bitmap);
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using var bgFill = new SolidBrush(Color.FromArgb(252, 16, 21, 31));
        using var bgRim = new Pen(Color.FromArgb(215, 124, 156, 245), 1.6f);
        graphics.FillEllipse(bgFill, 2f, 2f, 28f, 28f);
        graphics.DrawEllipse(bgRim, 2f, 2f, 28f, 28f);

        using var eyeBrush = new SolidBrush(Color.FromArgb(245, 224, 236, 255));
        using var leftEye = CreateCapsule(new RectangleF(9.2f, 11.4f, 4.4f, 8.6f));
        using var rightEye = CreateCapsule(new RectangleF(18.4f, 11.4f, 4.4f, 8.6f));
        graphics.FillPath(eyeBrush, leftEye);
        graphics.FillPath(eyeBrush, rightEye);

        var handle = bitmap.GetHicon();
        try
        {
            using var borrowed = Icon.FromHandle(handle);
            return (Icon)borrowed.Clone();
        }
        finally { NativeMethods.DestroyIcon(handle); }
    }

    private void ExitCompanion()
    {
        if (closing) return;
        Dispose();
        Application.ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !closing)
        {
            closing = true;
            CompanionLogger.Write("Desktop companion stopped.");
            UnregisterGlobalHotkey();
            toggleWait?.Unregister(null);
            stopWait?.Unregister(null);
            animation.Dispose();
            presenceTimer.Dispose();
            ResetPresenceSync();
            avatarRequest?.Cancel();
            SetAvatar(null, null);
            tray.Visible = false;
            tray.Dispose();
            trayMenu.Dispose();
            trayIcon.Dispose();
            chat.Dispose();
            bubble.Dispose();
            bridge.Dispose();
        }
        base.Dispose(disposing);
    }

    private enum DockEdge { None, Left, Right }
    private sealed record HotkeyPreset(string Id, string Label, string MenuText, uint Modifiers, uint VirtualKey);
    private sealed record HotkeyPreference(string Hotkey);
    private sealed record PetPreferences(int? X = null, int? Y = null, bool PetVisible = true, bool EdgeAutoHide = true,
        bool MuteBubbles = false, int ChatWidth = 440, int ChatHeight = 620);
}

internal static class MoodPalette
{
    internal static string Normalize(string? mood) =>
        mood is "happy" or "thinking" or "working" or "alert" or "sleepy" or
                "curious" or "amused" or "cozy" or "focused" ? mood : "idle";

    internal static Color Accent(string? mood) => mood switch
    {
        "happy" => Color.FromArgb(96, 201, 155),
        "thinking" => Color.FromArgb(153, 133, 226),
        "working" => Color.FromArgb(89, 179, 223),
        "alert" => Color.FromArgb(237, 157, 98),
        "sleepy" => Color.FromArgb(156, 163, 213),
        "curious" => Color.FromArgb(92, 214, 214),
        "amused" => Color.FromArgb(247, 178, 103),
        "cozy" => Color.FromArgb(228, 168, 178),
        "focused" => Color.FromArgb(100, 190, 248),
        _ => Color.FromArgb(117, 160, 231),
    };
}

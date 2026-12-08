using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json;
using Timer = System.Windows.Forms.Timer;

namespace ShilohCompanion;

internal sealed class PetWidgetForm : Form
{
    private const int PetLogicalWidth = 64;
    private const int PetLogicalHeight = 44;
    private const int PeekVisibleWidth = 26;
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
    private string personaId = "default";
    private string mood = "idle";
    private int avatarVersion;
    private (string Persona, string Mood, int Version)? avatarKey;
    private CancellationTokenSource? avatarRequest;
    private Image? avatar;
    private MemoryStream? avatarStream;
    private CompanionBubble? queuedBubble;
    private Point restingLocation;
    private Point mouseStart;
    private Point dragStart;
    private bool pressing;
    private bool dragging;
    private bool pointerOver;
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
            connected = false;
            avatarKey = null;
            RenderLayered();
        };
        animation.Tick += (_, _) => AnimatePet();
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
        toggleWait = ThreadPool.RegisterWaitForSingleObject(toggleEvent, (_, _) => DispatchUi(ToggleChat),
            null, Timeout.Infinite, executeOnlyOnce: false);
        stopWait = ThreadPool.RegisterWaitForSingleObject(stopEvent, (_, _) => DispatchUi(ExitCompanion),
            null, Timeout.Infinite, executeOnlyOnce: true);

        PlacePet(restingLocation, Screen.FromPoint(restingLocation).WorkingArea);
        if (preferences.PetVisible) Show();
        tray.Visible = true;
        bridge.Start();
        chat.Reload();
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
        hubItem.Enabled = session is not null;
        connected = false;
        personaId = "default";
        mood = "idle";
        avatarVersion = 0;
        avatarKey = null;
        avatarRequest?.Cancel();
        SetAvatar(null, null);
        queuedBubble = null;
        bubble.Dismiss();
    }

    private void ApplyState(CompanionState state)
    {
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
            if (ImageAnimator.CanAnimate(image)) ImageAnimator.Animate(image, AvatarFrameChanged);
            SetAvatar(image, stream);
            image = null;
            stream = null;
        }
        catch (Exception error) when (error is ArgumentException or ExternalException or OutOfMemoryException)
        {
            // GDI+ uses these errors for malformed images and unsupported codecs.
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
        DispatchUi(() => { if (ReferenceEquals(sender, avatar)) RenderLayered(); });

    private void SetAvatar(Image? image, MemoryStream? stream)
    {
        if (avatar is not null)
        {
            ImageAnimator.StopAnimate(avatar, AvatarFrameChanged);
            avatar.Dispose();
        }
        avatarStream?.Dispose();
        avatar = image;
        avatarStream = stream;
        RenderLayered();
    }

    private void ShowBubble(CompanionBubble item)
    {
        WakePet();
        if (preferences.MuteBubbles && !item.IsPriority || item.Category == "reply" && chat.Visible) return;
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
        if (Visible)
        {
            RenderLayered();
            animation.Start();
        }
        else
        {
            animation.Stop();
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

    private void WakePet() => peekAfter = Environment.TickCount64 + 3000;

    private void AnimatePet()
    {
        if (pressing)
        {
            // A non-activating window can lose mouse messages once the pointer leaves its bounds.
            var button = SystemInformation.MouseButtonsSwapped ? 0x02 : 0x01;
            if (NativeMethods.GetAsyncKeyState(button) < 0) MovePet(Cursor.Position);
            else FinishPress(Cursor.Position);
        }

        var canPeek = preferences.EdgeAutoHide && dockEdge != DockEdge.None && !pressing && !pointerOver &&
            !chat.Visible && !chat.IsCapturing && !bubble.Visible && !trayMenu.Visible;
        var target = canPeek && Environment.TickCount64 >= peekAfter ? Math.Max(0, PetSize.Width - Scale(PeekVisibleWidth)) : 0;
        var delta = target - peekOffset;
        if (!dragging && delta != 0)
        {
            peekOffset += Math.Sign(delta) * (int)Math.Ceiling(Math.Abs(delta) * 0.36);
            UpdatePetBounds();
        }
        else if (avatar is null) RenderLayered();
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
        var tint = connected ? MoodPalette.Accent(mood) : Color.FromArgb(116, 128, 148);
        if (avatar is { } image)
        {
            try
            {
                PaintCustomAvatar(graphics, image, tint);
                return;
            }
            catch (Exception error) when (error is ArgumentException or ExternalException or OutOfMemoryException)
            {
                SetAvatar(null, null);
            }
        }
        PaintMinimalEye(graphics, tint);
    }

    private static void PaintCustomAvatar(Graphics graphics, Image image, Color tint)
    {
        ImageAnimator.UpdateFrames(image);
        var rect = new RectangleF(11f, 1f, 42f, 42f);
        using var framePath = CreateRoundedRect(rect, 13f);
        using var shadowPath = CreateRoundedRect(new RectangleF(rect.X, rect.Y + 1.5f, rect.Width, rect.Height), 13f);
        using var shadow = new SolidBrush(Color.FromArgb(64, 0, 0, 0));
        graphics.FillPath(shadow, shadowPath);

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
        using var rim = new Pen(Color.FromArgb(200, tint), 1.35f);
        graphics.DrawPath(rim, framePath);
    }

    private void PaintMinimalEye(Graphics graphics, Color tint)
    {
        var time = animationClock.Elapsed.TotalSeconds;
        var breath = (float)Math.Sin(time * (mood == "sleepy" ? 1.3 : 2.1)) * (mood == "sleepy" ? 0.55f : 0.9f);
        var cx = PetLogicalWidth / 2f;
        var cy = PetLogicalHeight / 2f + breath;
        var halfW = 24.5f;
        var baseHalfH = mood switch
        {
            "alert" => 15.2f,
            "working" => 12.6f,
            "sleepy" => 12.2f,
            _ => 13.8f,
        };

        // Smooth natural blink curve every 4.6 seconds.
        var blinkPhase = time % 4.6;
        var blinkAmount = blinkPhase > 4.42 ? (float)Math.Sin(((blinkPhase - 4.42) / 0.18) * Math.PI) : 0f;
        var openness = mood == "sleepy" ? 0.42f * (1f - blinkAmount * 0.6f) : Math.Max(0.06f, 1f - blinkAmount * 0.94f);
        var upperH = baseHalfH * openness;
        var lowerH = mood == "happy" ? baseHalfH * 0.25f * openness : baseHalfH * openness;

        // Subtle cursor gaze tracking with smooth damping.
        var targetX = 0f;
        var targetY = 0f;
        if (mood == "thinking")
        {
            targetX = (float)Math.Sin(time * 2.3) * 5.2f;
            targetY = -1.2f + (float)Math.Cos(time * 1.4) * 0.9f;
        }
        else if (mood is "idle" or "happy" or "working")
        {
            var centerScreenX = Location.X + Width / 2f;
            var centerScreenY = Location.Y + Height / 2f;
            var dx = Cursor.Position.X - centerScreenX;
            var dy = Cursor.Position.Y - centerScreenY;
            var dist = MathF.Sqrt(dx * dx + dy * dy);
            if (dist > 1f)
            {
                var strength = MathF.Min(1f, dist / 260f);
                targetX = (dx / dist) * 5.4f * strength;
                targetY = (dy / dist) * 2.6f * strength;
            }
        }
        gazeX += (targetX - gazeX) * 0.18f;
        gazeY += (targetY - gazeY) * 0.18f;

        // Soft ambient drop shadow beneath the eye shell.
        using (var shadowPath = CreateEyePath(cx, cy + 2f, halfW + 1.2f, baseHalfH + 1.2f, baseHalfH + 1.2f))
        using (var shadowBrush = new SolidBrush(Color.FromArgb(62, 4, 7, 14)))
        {
            graphics.FillPath(shadowBrush, shadowPath);
        }

        // Outer minimalist dark obsidian eye body.
        using var outerEye = CreateEyePath(cx, cy, halfW, baseHalfH, baseHalfH);
        using (var shellFill = new LinearGradientBrush(
            new RectangleF(cx - halfW, cy - baseHalfH, halfW * 2f, baseHalfH * 2f),
            Color.FromArgb(242, 22, 27, 38), Color.FromArgb(245, 12, 15, 22), LinearGradientMode.Vertical))
        {
            graphics.FillPath(shellFill, outerEye);
        }

        // Inner aperture clipped to animated eyelid opening.
        var savedClip = graphics.Save();
        try
        {
            if (mood == "happy" && blinkAmount < 0.35f)
            {
                // Minimalist happy crescent eye arc.
                graphics.SetClip(outerEye);
                using var smileGlow = new Pen(Color.FromArgb(72, tint), 5.2f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
                using var smileCore = new Pen(Color.FromArgb(240, tint), 2.1f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
                using var smileArc = new GraphicsPath();
                smileArc.AddBezier(cx - 11f, cy + 2.5f, cx - 5f, cy - 6.8f, cx + 5f, cy - 6.8f, cx + 11f, cy + 2.5f);
                graphics.DrawPath(smileGlow, smileArc);
                graphics.DrawPath(smileCore, smileArc);
            }
            else if (openness > 0.12f)
            {
                using var aperture = CreateEyePath(cx, cy, halfW - 3.6f, upperH, lowerH);
                graphics.SetClip(aperture);

                var irisX = cx + gazeX;
                var irisY = cy + gazeY;
                var irisR = mood == "alert" ? 8.8f : 8.0f;
                var pulse = mood == "alert" ? (float)(0.75 + 0.25 * Math.Sin(time * 7.0)) : 1f;

                // Subtle sclera glow behind iris.
                using (var glowPath = new GraphicsPath())
                {
                    glowPath.AddEllipse(irisX - irisR * 1.9f, irisY - irisR * 1.9f, irisR * 3.8f, irisR * 3.8f);
                    using var glowBrush = new PathGradientBrush(glowPath)
                    {
                        CenterColor = Color.FromArgb((int)(85 * pulse), tint),
                        SurroundColors = [Color.FromArgb(0, tint)],
                    };
                    graphics.FillPath(glowBrush, glowPath);
                }

                // Luminous minimalist iris ring.
                using (var irisFill = new SolidBrush(Color.FromArgb((int)(210 * pulse), tint)))
                    graphics.FillEllipse(irisFill, irisX - irisR, irisY - irisR, irisR * 2f, irisR * 2f);

                // Deep minimalist pupil.
                var pupilR = mood == "alert" ? 3.4f : 4.2f;
                using (var pupilBrush = new SolidBrush(Color.FromArgb(250, 10, 13, 20)))
                    graphics.FillEllipse(pupilBrush, irisX - pupilR, irisY - pupilR, pupilR * 2f, pupilR * 2f);

                // Crisp specular highlight dot.
                using (var glint = new SolidBrush(Color.FromArgb(235, 245, 250, 255)))
                    graphics.FillEllipse(glint, irisX - 3.6f, irisY - 3.9f, 2.5f, 2.5f);

                // Working mode: minimal rotating aperture arc around the iris.
                if (mood == "working")
                {
                    var angle = (float)((time * 160.0) % 360.0);
                    using var arcPen = new Pen(Color.FromArgb(230, 224, 245, 255), 1.35f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
                    graphics.DrawArc(arcPen, irisX - irisR - 2.4f, irisY - irisR - 2.4f, (irisR + 2.4f) * 2f, (irisR + 2.4f) * 2f, angle, 95f);
                }
            }
            else
            {
                // Blink closed hairline.
                using var lidLine = new Pen(Color.FromArgb(190, tint), 1.5f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
                graphics.DrawLine(lidLine, cx - halfW + 7f, cy, cx + halfW - 7f, cy);
            }
        }
        finally
        {
            graphics.Restore(savedClip);
        }

        // Razor-thin minimalist contour rim.
        var rimAlpha = pointerOver ? 235 : (mood == "alert" ? 230 : 165);
        using var outerRim = new Pen(Color.FromArgb(rimAlpha, tint), pointerOver ? 1.55f : 1.25f) { LineJoin = LineJoin.Round };
        graphics.DrawPath(outerRim, outerEye);
    }

    private static GraphicsPath CreateEyePath(float cx, float cy, float halfW, float upperH, float lowerH)
    {
        var path = new GraphicsPath();
        var k = halfW * 0.56f;
        path.AddBezier(cx - halfW, cy, cx - k, cy - upperH * 1.28f, cx + k, cy - upperH * 1.28f, cx + halfW, cy);
        path.AddBezier(cx + halfW, cy, cx + k, cy + lowerH * 1.28f, cx - k, cy + lowerH * 1.28f, cx - halfW, cy);
        path.CloseFigure();
        return path;
    }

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
        using var bg = CreateRoundedRect(new RectangleF(1, 1, 30, 30), 9f);
        using var bgFill = new SolidBrush(Color.FromArgb(250, 15, 20, 30));
        using var bgRim = new Pen(Color.FromArgb(190, 124, 156, 245), 1.4f);
        graphics.FillPath(bgFill, bg);
        graphics.DrawPath(bgRim, bg);

        using var eye = CreateEyePath(16f, 16f, 11.5f, 6.8f, 6.8f);
        using var eyeStroke = new Pen(Color.FromArgb(245, 232, 240, 255), 1.8f);
        graphics.DrawPath(eyeStroke, eye);
        using var iris = new SolidBrush(Color.FromArgb(240, 124, 156, 245));
        graphics.FillEllipse(iris, 12.2f, 12.2f, 7.6f, 7.6f);
        using var pupil = new SolidBrush(Color.FromArgb(255, 13, 18, 28));
        graphics.FillEllipse(pupil, 14.2f, 14.2f, 3.6f, 3.6f);
        graphics.FillEllipse(Brushes.White, 13.7f, 13.4f, 1.8f, 1.8f);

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
            UnregisterGlobalHotkey();
            toggleWait?.Unregister(null);
            stopWait?.Unregister(null);
            animation.Dispose();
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
        mood is "happy" or "thinking" or "working" or "alert" or "sleepy" ? mood : "idle";

    internal static Color Accent(string? mood) => mood switch
    {
        "happy" => Color.FromArgb(96, 201, 155),
        "thinking" => Color.FromArgb(153, 133, 226),
        "working" => Color.FromArgb(89, 179, 223),
        "alert" => Color.FromArgb(237, 157, 98),
        "sleepy" => Color.FromArgb(156, 163, 213),
        _ => Color.FromArgb(117, 160, 231),
    };
}

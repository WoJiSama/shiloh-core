using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json;
using Timer = System.Windows.Forms.Timer;

namespace ShilohCompanion;

internal sealed class PetWidgetForm : Form
{
    private const int PetLogicalSize = 96;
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
    private static readonly Color ChromaKey = Color.FromArgb(1, 2, 3);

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
        BackColor = TransparencyKey = ChromaKey;
        Cursor = Cursors.Hand;
        ClientSize = new Size(PetLogicalSize, PetLogicalSize);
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
            Invalidate();
        };
        animation.Tick += (_, _) => AnimatePet();
    }

    private int Scale(int value) => WindowPlacement.Scale(value, DeviceDpi);
    private Size PetSize => new(Scale(PetLogicalSize), Scale(PetLogicalSize));
    private Rectangle RestingBounds => new(restingLocation, PetSize);

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            parameters.ExStyle |= NativeMethods.WS_EX_NOACTIVATE | NativeMethods.WS_EX_TOOLWINDOW;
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
        Invalidate();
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
        DispatchUi(() => { if (ReferenceEquals(sender, avatar)) Invalidate(); });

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
        Invalidate();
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
        if (Visible) animation.Start();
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
        Invalidate();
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
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        pointerOver = false;
        WakePet();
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
        var target = canPeek && Environment.TickCount64 >= peekAfter ? PetSize.Width - Scale(46) : 0;
        var delta = target - peekOffset;
        if (!dragging && delta != 0)
        {
            peekOffset += Math.Sign(delta) * (int)Math.Ceiling(Math.Abs(delta) * 0.36);
            UpdatePetBounds();
        }
        else if (avatar is null) Invalidate();
    }

    protected override void OnPaintBackground(PaintEventArgs e) => e.Graphics.Clear(ChromaKey);

    protected override void OnPaint(PaintEventArgs e)
    {
        var graphics = e.Graphics;
        graphics.TranslateTransform(dockEdge == DockEdge.Left ? -peekOffset : 0, 0);
        graphics.ScaleTransform(DeviceDpi / 96f, DeviceDpi / 96f);
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        var tint = MoodPalette.Accent(mood);
        var halo = new RectangleF(1, 1, 94, 94);
        using var auraPath = new GraphicsPath();
        auraPath.AddEllipse(halo);
        using var aura = new PathGradientBrush(auraPath)
        {
            CenterColor = Color.FromArgb(188, tint),
            SurroundColors = [Color.FromArgb(0, tint)],
            FocusScales = new PointF(0.76f, 0.76f),
        };
        graphics.FillEllipse(aura, halo);

        var ring = new RectangleF(9, 9, 78, 78);
        var center = new RectangleF(12, 12, 72, 72);
        using var rim = new SolidBrush(tint);
        using var fill = new LinearGradientBrush(center, Color.FromArgb(251, 255, 253), Color.FromArgb(221, 230, 249),
            LinearGradientMode.ForwardDiagonal);
        graphics.FillEllipse(rim, ring);
        graphics.FillEllipse(fill, center);

        if (avatar is { } image)
        {
            try { PaintAvatar(graphics, image, center); }
            catch (Exception error) when (error is ArgumentException or ExternalException or OutOfMemoryException)
            {
                SetAvatar(null, null);
            }
        }
        if (avatar is null) PaintMascot(graphics, tint);

        using var status = new SolidBrush(connected ? Color.FromArgb(53, 173, 133) : Color.FromArgb(132, 147, 174));
        graphics.FillEllipse(Brushes.White, 73, 73, 15, 15);
        graphics.FillEllipse(status, 76, 76, 9, 9);
    }

    private static void PaintAvatar(Graphics graphics, Image image, RectangleF destination)
    {
        ImageAnimator.UpdateFrames(image);
        using var circle = new GraphicsPath();
        circle.AddEllipse(destination);
        var previous = graphics.Save();
        try
        {
            graphics.SetClip(circle);
            graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
            var side = Math.Min(image.Width, image.Height);
            graphics.DrawImage(image, destination,
                new RectangleF((image.Width - side) / 2f, (image.Height - side) / 2f, side, side), GraphicsUnit.Pixel);
        }
        finally
        {
            graphics.Restore(previous);
        }
    }

    private void PaintMascot(Graphics graphics, Color tint)
    {
        var time = animationClock.Elapsed.TotalSeconds;
        var previous = graphics.Save();
        graphics.TranslateTransform(0, (float)Math.Sin(time * 2.15) * (mood == "sleepy" ? 0.9f : 2.2f));
        using var face = new GraphicsPath();
        face.AddBezier(23, 53, 22, 47, 24, 39, 25, 29);
        face.AddBezier(25, 29, 25, 25, 29, 26, 32, 29);
        face.AddLine(32, 29, 39, 34);
        face.AddBezier(39, 34, 45, 32, 51, 32, 57, 34);
        face.AddLine(57, 34, 65, 28);
        face.AddBezier(65, 28, 69, 24, 72, 26, 72, 30);
        face.AddBezier(72, 30, 73, 39, 75, 48, 73, 55);
        face.AddBezier(73, 55, 73, 67, 64, 73, 48, 73);
        face.AddBezier(48, 73, 31, 73, 22, 67, 23, 53);
        face.CloseFigure();
        using var coat = new LinearGradientBrush(new Rectangle(22, 26, 53, 48), Color.White,
            Color.FromArgb(177, 205, 238), LinearGradientMode.Vertical);
        using var outline = new Pen(Color.FromArgb(75, 106, 150), 1.45f) { LineJoin = LineJoin.Round };
        using var blush = new SolidBrush(Color.FromArgb(194, 239, 144, 163));
        graphics.FillPath(coat, face);
        graphics.DrawPath(outline, face);
        graphics.FillPolygon(blush, [new PointF(29, 31), new(35, 36), new(28, 39)]);
        graphics.FillPolygon(blush, [new PointF(67, 31), new(68, 39), new(61, 36)]);
        graphics.FillEllipse(blush, 29, 55, 7, 3.5f);
        graphics.FillEllipse(blush, 60, 55, 7, 3.5f);
        PaintExpression(graphics, tint, time % 4.6 > 4.45);
        graphics.Restore(previous);
    }

    private void PaintExpression(Graphics graphics, Color tint, bool blink)
    {
        using var eyes = new Pen(Color.FromArgb(32, 51, 80), 2.7f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
        using var feature = new Pen(Color.FromArgb(47, 67, 101), 1.65f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
        using var accent = new Pen(tint, 2f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
        if (blink || mood == "sleepy")
        {
            graphics.DrawArc(feature, 33, 47, 9, 7, 10, 160);
            graphics.DrawArc(feature, 54, 47, 9, 7, 10, 160);
        }
        else if (mood == "happy")
        {
            graphics.DrawArc(eyes, 33, 46, 9, 9, 200, 140);
            graphics.DrawArc(eyes, 54, 46, 9, 9, 200, 140);
        }
        else
        {
            var eyeShift = mood == "thinking" ? 2 : 0;
            var eyeTop = mood == "alert" ? 46 : 49;
            graphics.DrawLine(eyes, 37 + eyeShift, eyeTop, 37 + eyeShift, 53);
            graphics.DrawLine(eyes, 59 + eyeShift, eyeTop - eyeShift, 59 + eyeShift, 53 - eyeShift);
        }

        switch (mood)
        {
            case "happy":
                graphics.DrawArc(feature, 42, 53, 12, 10, 5, 170);
                graphics.DrawLine(accent, 74, 34, 82, 34);
                graphics.DrawLine(accent, 78, 30, 78, 38);
                break;
            case "thinking":
                graphics.DrawLine(feature, 44, 59, 49, 58);
                graphics.DrawEllipse(accent, 74, 30, 3, 3);
                graphics.DrawEllipse(accent, 79, 23, 4, 4);
                break;
            case "working":
                graphics.DrawLine(feature, 34, 45, 40, 47);
                graphics.DrawLine(feature, 56, 47, 62, 45);
                graphics.DrawArc(feature, 43, 53, 10, 8, 15, 150);
                graphics.DrawLines(accent, [new Point(79, 28), new(75, 34), new(81, 34), new(77, 40)]);
                break;
            case "alert":
                graphics.DrawEllipse(feature, 45, 55, 6, 7);
                graphics.DrawLine(accent, 79, 25, 79, 32);
                graphics.DrawLine(accent, 79, 36, 79, 37);
                break;
            case "sleepy":
                graphics.DrawArc(feature, 45, 56, 6, 4, 180, 180);
                graphics.DrawLines(accent, [new Point(73, 29), new(80, 29), new(74, 36), new(81, 36)]);
                break;
            default:
                graphics.DrawArc(feature, 43, 53, 10, 8, 15, 150);
                break;
        }
    }

    private static Icon CreateTrayIcon()
    {
        using var bitmap = new Bitmap(32, 32);
        using var graphics = Graphics.FromImage(bitmap);
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using var badge = new LinearGradientBrush(new Rectangle(1, 1, 30, 30),
            Color.FromArgb(92, 124, 250), Color.FromArgb(124, 156, 245), LinearGradientMode.ForwardDiagonal);
        graphics.FillEllipse(badge, 1, 1, 30, 30);
        graphics.FillPolygon(Brushes.White, [new Point(16, 5), new(19, 13), new(27, 16), new(19, 19),
            new(16, 27), new(13, 19), new(5, 16), new(13, 13)]);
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

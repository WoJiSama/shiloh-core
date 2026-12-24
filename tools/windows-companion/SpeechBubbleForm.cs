using System.Drawing.Drawing2D;
using Timer = System.Windows.Forms.Timer;

namespace ShilohCompanion;

internal sealed class SpeechBubbleForm : Form
{
    private static readonly Color Surface = Color.FromArgb(248, 250, 254);
    private static readonly Color Ink = Color.FromArgb(29, 42, 63);
    private static readonly Color SecondaryInk = Color.FromArgb(61, 77, 101);
    private const TextFormatFlags TextFlags = TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix;
    private const TextFormatFlags BodyFlags = TextFlags | TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl;
    private const TextFormatFlags ButtonFlags = TextFlags | TextFormatFlags.HorizontalCenter |
        TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine;
    private readonly CompanionBridgeClient bridge;
    private readonly Action<string?, string?> onOpenContext;
    private readonly Timer expiry = new() { Interval = 100 };
    private CompanionBubble? current;
    private Rectangle anchor;
    private Rectangle titleBounds;
    private Rectangle messageBounds;
    private Rectangle dismissBounds;
    private Rectangle approveBounds;
    private Rectangle rejectBounds;
    private long remainingMs;
    private long lastTick;
    private bool submitting;
    private bool approvalFailed;

    public bool IsPriority => current?.IsPriority == true;
    private bool HasApproval => current is { Category: "approval", CommitmentId.Length: > 0 };
    private string MessageText => approvalFailed ? current?.Message + "\n\n未能提交审批，请重试。" : current?.Message ?? "";

    public SpeechBubbleForm(CompanionBridgeClient bridge, Action<string?, string?> onOpenContext)
    {
        this.bridge = bridge;
        this.onOpenContext = onOpenContext;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;
        BackColor = Surface;
        Cursor = Cursors.Hand;
        expiry.Tick += (_, _) =>
        {
            var now = Environment.TickCount64;
            if (!submitting && !Bounds.Contains(Cursor.Position)) remainingMs -= now - lastTick;
            lastTick = now;
            if (!submitting && remainingMs <= 0) Dismiss();
        };
    }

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

    public void ShowBubble(CompanionBubble bubble, Rectangle petBounds)
    {
        current = bubble;
        approvalFailed = submitting = false;
        remainingMs = bubble.TtlMs is > 0 ? bubble.TtlMs.Value : bubble.IsPriority ? 30000 : 8000;
        Text = bubble.Title;
        Reanchor(petBounds);
        Show();
        lastTick = Environment.TickCount64;
        expiry.Start();
    }

    public void Reanchor(Rectangle petBounds)
    {
        if (current is null) return;
        anchor = petBounds;
        var area = Screen.FromRectangle(anchor).WorkingArea;
        if (!IsHandleCreated)
        {
            Location = anchor.Location;
            _ = Handle;
        }

        using var bodyFont = CreateFont(13);
        using var graphics = CreateGraphics();
        var width = Math.Min(Scale(344), area.Width);
        var left = Scale(21);
        var textWidth = Math.Max(1, width - left - Scale(17));
        var bodyTop = Scale(40);
        var actionsHeight = HasApproval ? Scale(43) : 0;
        var bodyHeight = TextRenderer.MeasureText(graphics, MessageText, bodyFont, new Size(textWidth, 0), BodyFlags).Height;
        bodyHeight = Math.Clamp(bodyHeight, Scale(18), Math.Max(Scale(18), area.Height - bodyTop - actionsHeight - Scale(16)));

        titleBounds = new Rectangle(left, Scale(13), Math.Max(1, textWidth - Scale(22)), Scale(23));
        messageBounds = new Rectangle(left, bodyTop, textWidth, bodyHeight);
        dismissBounds = new Rectangle(width - Scale(35), Scale(8), Scale(27), Scale(27));
        var actionsTop = messageBounds.Bottom + Scale(10);
        approveBounds = new Rectangle(left, actionsTop, Scale(95), Scale(30));
        rejectBounds = new Rectangle(approveBounds.Right + Scale(8), actionsTop, Scale(60), Scale(30));

        var size = new Size(width, messageBounds.Bottom + actionsHeight + Scale(15));
        Bounds = new Rectangle(WindowPlacement.Beside(anchor, size, area, Scale(8)), size);
        Invalidate();
    }

    public void Dismiss()
    {
        expiry.Stop();
        current = null;
        Hide();
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        _ = NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_WINDOW_CORNER_PREFERENCE,
            NativeMethods.DWMWCP_ROUND, sizeof(int));
    }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        e.Cancel = true;
        base.OnDpiChanged(e);
        if (current is not null && IsHandleCreated) BeginInvoke(() => Reanchor(anchor));
    }

    protected override void OnSizeChanged(EventArgs e)
    {
        base.OnSizeChanged(e);
        if (ClientSize.Width <= 0 || ClientSize.Height <= 0) return;
        using var corners = new GraphicsPath();
        corners.AddRoundedRectangle(ClientRectangle, new Size(Scale(12), Scale(12)));
        var next = new Region(corners);
        var previous = Region;
        Region = next;
        previous?.Dispose();
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == NativeMethods.WM_MOUSEACTIVATE)
        {
            message.Result = NativeMethods.MA_NOACTIVATE;
            return;
        }
        base.WndProc(ref message);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        if (current is not { } bubble) return;

        var graphics = e.Graphics;
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using var accent = new SolidBrush(MoodPalette.Accent(bubble.Mood));
        using var titleFont = CreateFont(15, FontStyle.Bold);
        using var bodyFont = CreateFont(13);
        using var closeFont = CreateFont(20);
        using var actionFont = CreateFont(12, FontStyle.Bold);
        var accentBounds = new Rectangle(Scale(7), titleBounds.Top, Scale(4), messageBounds.Bottom - titleBounds.Top);
        graphics.FillRectangle(accent, accentBounds);
        TextRenderer.DrawText(graphics, bubble.Title, titleFont, titleBounds, Ink,
            TextFlags | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis);
        TextRenderer.DrawText(graphics, MessageText, bodyFont, messageBounds, SecondaryInk, BodyFlags);
        TextRenderer.DrawText(graphics, "×", closeFont, dismissBounds, SecondaryInk, ButtonFlags);
        if (!HasApproval) return;

        DrawButton(graphics, approveBounds, submitting ? "提交中…" : "批准执行", actionFont,
            Color.FromArgb(215, 241, 231), Color.FromArgb(24, 82, 68));
        DrawButton(graphics, rejectBounds, "拒绝", actionFont, Color.FromArgb(250, 230, 234), Color.FromArgb(130, 53, 76));
    }

    private void DrawButton(Graphics graphics, Rectangle bounds, string text, Font font, Color fill, Color ink)
    {
        using var path = new GraphicsPath();
        path.AddRoundedRectangle(bounds, new Size(Scale(7), Scale(7)));
        using var brush = new SolidBrush(fill);
        graphics.FillPath(brush, path);
        TextRenderer.DrawText(graphics, text, font, bounds, ink, ButtonFlags);
    }

    protected override void OnMouseClick(MouseEventArgs e)
    {
        base.OnMouseClick(e);
        if (e.Button != MouseButtons.Left || current is not { } bubble) return;
        if (dismissBounds.Contains(e.Location))
        {
            Dismiss();
            return;
        }
        if (HasApproval && (approveBounds.Contains(e.Location) || rejectBounds.Contains(e.Location)))
        {
            if (!submitting) _ = SubmitApprovalAsync(bubble, approveBounds.Contains(e.Location) ? "approve" : "reject");
            return;
        }
        Dismiss();
        onOpenContext(bubble.SessionId, bubble.CommitmentId);
    }

    private async Task SubmitApprovalAsync(CompanionBubble bubble, string action)
    {
        submitting = true;
        Invalidate();
        var sent = await bridge.PostApprovalAsync(bubble.CommitmentId!, action);
        if (IsDisposed || !ReferenceEquals(current, bubble)) return;
        if (sent)
        {
            Dismiss();
            return;
        }

        lastTick = Environment.TickCount64;
        submitting = false;
        approvalFailed = true;
        Reanchor(anchor);
    }

    private int Scale(int value) => WindowPlacement.Scale(value, DeviceDpi);

    private Font CreateFont(int pixels, FontStyle style = FontStyle.Regular) =>
        new("Segoe UI", Scale(pixels), style, GraphicsUnit.Pixel);

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            current = null;
            expiry.Dispose();
        }
        base.Dispose(disposing);
    }
}

using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace ShilohCompanion;

internal sealed record CapturedScreen(byte[] PngBytes, int Width, int Height);

internal sealed class ScreenSnipForm : Form
{
    private const int MaxMonitorPngBytes = 3 * 1024 * 1024;
    private const int MaxRegionPngBytes = 4 * 1024 * 1024;
    private const string Hint = "拖动框选截图 · 右键或 Esc 取消";
    private static readonly Color Scrim = Color.FromArgb(115, 8, 12, 20);
    private static readonly Color SelectionColor = Color.FromArgb(0x7c, 0x9c, 0xf5);
    private const TextFormatFlags PillText = TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine;
    private readonly Rectangle hintArea;
    private readonly Bitmap desktop;
    private Rectangle selection;
    private Point dragStart;
    private bool selecting;

    public ScreenSnipForm()
    {
        var virtualBounds = SystemInformation.VirtualScreen;
        hintArea = Screen.FromPoint(Cursor.Position).Bounds;
        hintArea.Offset(-virtualBounds.X, -virtualBounds.Y);
        desktop = CopyDesktop(virtualBounds);

        Text = "Hespera 截图";
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        TopMost = true;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Bounds = virtualBounds;
        Cursor = Cursors.Cross;
        DoubleBuffered = true;
        SetStyle(ControlStyles.Opaque, true);
    }

    public byte[]? CapturedPngBytes { get; private set; }
    public int CapturedWidth { get; private set; }
    public int CapturedHeight { get; private set; }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        // The frozen bitmap and every selection coordinate are in virtual-screen pixels.
        e.Cancel = true;
        base.OnDpiChanged(e);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var graphics = e.Graphics;
        var pixels = new Rectangle(Point.Empty, desktop.Size);
        graphics.DrawImage(desktop, pixels, pixels, GraphicsUnit.Pixel);
        var previous = graphics.Save();
        graphics.SetClip(selection, CombineMode.Exclude);
        using (var brush = new SolidBrush(Scrim))
            graphics.FillRectangle(brush, ClientRectangle);
        graphics.Restore(previous);

        using var font = new Font("Segoe UI", WindowPlacement.Scale(14, DeviceDpi), FontStyle.Regular, GraphicsUnit.Pixel);
        if (!selection.IsEmpty)
        {
            using var border = new Pen(SelectionColor, 2) { Alignment = PenAlignment.Inset };
            graphics.DrawRectangle(border, selection);
            var dimensions = $"{selection.Width} × {selection.Height}";
            var size = PillSize(graphics, dimensions, font);
            var gap = WindowPlacement.Scale(8, DeviceDpi);
            var y = selection.Bottom + gap;
            if (y + size.Height > ClientSize.Height) y = selection.Bottom - size.Height - gap;
            var location = WindowPlacement.Clamp(new Point(selection.Right - size.Width, y), size, ClientRectangle);
            DrawPill(graphics, new Rectangle(location, size), dimensions, font);
        }

        var hintSize = PillSize(graphics, Hint, font);
        var hintPosition = new Point(hintArea.Left + (hintArea.Width - hintSize.Width) / 2,
            hintArea.Top + WindowPlacement.Scale(20, DeviceDpi));
        DrawPill(graphics, new Rectangle(hintPosition, hintSize), Hint, font);
    }

    private Size PillSize(Graphics graphics, string text, Font font)
    {
        var textSize = TextRenderer.MeasureText(graphics, text, font, Size.Empty, PillText);
        return new Size(textSize.Width + WindowPlacement.Scale(24, DeviceDpi),
            textSize.Height + WindowPlacement.Scale(14, DeviceDpi));
    }

    private static void DrawPill(Graphics graphics, Rectangle bounds, string text, Font font)
    {
        var state = graphics.Save();
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using var path = new GraphicsPath();
        path.AddRoundedRectangle(bounds, new Size(bounds.Height / 2, bounds.Height / 2));
        using var fill = new SolidBrush(Color.FromArgb(238, 16, 22, 35));
        graphics.FillPath(fill, path);
        graphics.Restore(state);
        TextRenderer.DrawText(graphics, text, font, bounds, Color.White, PillText);
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (e.Button == MouseButtons.Right)
        {
            DialogResult = DialogResult.Cancel;
            return;
        }
        if (e.Button != MouseButtons.Left) return;

        dragStart = ClipPoint(e.Location);
        selection = Rectangle.Empty;
        selecting = true;
        Capture = true;
        Invalidate();
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        if (selecting) UpdateSelection(e.Location);
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
        base.OnMouseUp(e);
        if (!selecting || e.Button != MouseButtons.Left) return;

        selecting = false;
        Capture = false;
        UpdateSelection(e.Location);
        if (selection.Width < 8 || selection.Height < 8)
        {
            selection = Rectangle.Empty;
            Invalidate();
            return;
        }

        try
        {
            using var cropped = desktop.Clone(selection, PixelFormat.Format24bppRgb);
            var capture = EncodePng(cropped, MaxRegionPngBytes);
            CapturedPngBytes = capture.PngBytes;
            CapturedWidth = capture.Width;
            CapturedHeight = capture.Height;
            DialogResult = DialogResult.OK;
        }
        catch (Exception error) when (error is ExternalException or ArgumentException or OutOfMemoryException)
        {
            CompanionLogger.Write("Encoding a region snip failed.", error);
            DialogResult = DialogResult.Cancel;
        }
    }

    protected override void OnMouseCaptureChanged(EventArgs e)
    {
        base.OnMouseCaptureChanged(e);
        if (!selecting || Capture) return;
        selecting = false;
        selection = Rectangle.Empty;
        Invalidate();
    }

    protected override bool ProcessCmdKey(ref Message message, Keys keyData)
    {
        if (keyData != Keys.Escape) return base.ProcessCmdKey(ref message, keyData);
        DialogResult = DialogResult.Cancel;
        return true;
    }

    private Point ClipPoint(Point point) => new(Math.Clamp(point.X, 0, desktop.Width), Math.Clamp(point.Y, 0, desktop.Height));

    private void UpdateSelection(Point point)
    {
        var end = ClipPoint(point);
        selection = Rectangle.FromLTRB(Math.Min(dragStart.X, end.X), Math.Min(dragStart.Y, end.Y),
            Math.Max(dragStart.X, end.X), Math.Max(dragStart.Y, end.Y));
        Invalidate();
    }

    internal static CapturedScreen CaptureMonitor(Rectangle bounds)
    {
        using var bitmap = CopyDesktop(bounds);
        return EncodePng(bitmap, MaxMonitorPngBytes);
    }

    private static CapturedScreen EncodePng(Bitmap bitmap, int maxBytes)
    {
        using var png = new MemoryStream();
        var size = bitmap.Size;
        bitmap.Save(png, ImageFormat.Png);
        while (png.Length > maxBytes)
        {
            var ratio = Math.Clamp(Math.Sqrt(maxBytes / (double)png.Length) * 0.95, 0.5, 0.85);
            size = new Size(Math.Max(1, (int)(size.Width * ratio)), Math.Max(1, (int)(size.Height * ratio)));
            using var scaled = new Bitmap(size.Width, size.Height, PixelFormat.Format24bppRgb);
            using (var graphics = Graphics.FromImage(scaled))
            {
                graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                graphics.DrawImage(bitmap, new Rectangle(Point.Empty, size));
            }
            png.SetLength(0);
            scaled.Save(png, ImageFormat.Png);
        }
        return new CapturedScreen(png.ToArray(), size.Width, size.Height);
    }

    private static Bitmap CopyDesktop(Rectangle bounds)
    {
        var bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb);
        try
        {
            using var graphics = Graphics.FromImage(bitmap);
            graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size, CopyPixelOperation.SourceCopy);
            return bitmap;
        }
        catch
        {
            bitmap.Dispose();
            throw;
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) desktop.Dispose();
        base.Dispose(disposing);
    }
}

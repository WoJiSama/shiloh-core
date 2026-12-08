using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace ShilohCompanion;

internal static class NativeMethods
{
    internal const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
    internal const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
    internal const int DWMWA_BORDER_COLOR = 34;
    internal const int DWMWA_SYSTEMBACKDROP_TYPE = 38;
    internal const int DWMWCP_ROUND = 2;
    internal const int DWMSBT_TRANSIENTWINDOW = 3;

    internal const int WS_EX_TOOLWINDOW = 0x00000080;
    internal const int WS_EX_LAYERED = 0x00080000;
    internal const int WS_EX_NOACTIVATE = 0x08000000;
    internal const byte AC_SRC_OVER = 0x00;
    internal const byte AC_SRC_ALPHA = 0x01;
    internal const int ULW_ALPHA = 0x02;
    internal const int WS_THICKFRAME = 0x00040000;
    internal const int WM_MOUSEACTIVATE = 0x0021;
    internal const int WM_NCCALCSIZE = 0x0083;
    internal const int WM_NCHITTEST = 0x0084;
    internal const uint WM_NCLBUTTONDOWN = 0x00a1;
    internal const int WM_HOTKEY = 0x0312;
    internal const int MA_NOACTIVATE = 3;
    internal const int HTCAPTION = 2;
    internal const int HTLEFT = 10;
    internal const int HTRIGHT = 11;
    internal const int HTTOP = 12;
    internal const int HTTOPLEFT = 13;
    internal const int HTTOPRIGHT = 14;
    internal const int HTBOTTOM = 15;
    internal const int HTBOTTOMLEFT = 16;
    internal const int HTBOTTOMRIGHT = 17;
    internal const uint GA_ROOTOWNER = 3;
    internal const int SW_SHOWNOACTIVATE = 4;

    [DllImport("dwmapi.dll", ExactSpelling = true)]
    internal static extern int DwmSetWindowAttribute(nint window, int attribute, in int value, int size);

    [DllImport("dwmapi.dll", ExactSpelling = true)]
    internal static extern int DwmExtendFrameIntoClientArea(nint window, in Margins margins);

    [StructLayout(LayoutKind.Sequential)]
    internal readonly struct Margins(int left, int right, int top, int bottom)
    {
        public readonly int Left = left;
        public readonly int Right = right;
        public readonly int Top = top;
        public readonly int Bottom = bottom;
    }

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool RegisterHotKey(nint window, int id, uint modifiers, uint key);

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool UnregisterHotKey(nint window, int id);

    [DllImport("user32.dll", ExactSpelling = true)]
    internal static extern nint GetForegroundWindow();

    [DllImport("user32.dll", ExactSpelling = true)]
    internal static extern short GetAsyncKeyState(int virtualKey);

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool SetForegroundWindow(nint window);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetWindowTextW", ExactSpelling = true)]
    private static extern int GetWindowText(nint window, StringBuilder title, int capacity);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern uint GetWindowThreadProcessId(nint window, out uint processId);

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool IsChild(nint parent, nint window);

    [DllImport("user32.dll", ExactSpelling = true)]
    internal static extern nint GetAncestor(nint window, uint flags);

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool ReleaseCapture();

    [DllImport("user32.dll", ExactSpelling = true)]
    internal static extern nint SendMessageW(nint window, uint message, nint wParam, nint lParam);

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool DestroyIcon(nint icon);

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool ShowWindow(nint window, int command);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern nint GetDC(nint window);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern int ReleaseDC(nint window, nint dc);

    [DllImport("gdi32.dll", ExactSpelling = true)]
    private static extern nint CreateCompatibleDC(nint dc);

    [DllImport("gdi32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteDC(nint dc);

    [DllImport("gdi32.dll", ExactSpelling = true)]
    private static extern nint SelectObject(nint dc, nint gdiObject);

    [DllImport("gdi32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteObject(nint gdiObject);

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UpdateLayeredWindow(
        nint window, nint hdcDst, in NativePoint pptDst, in NativeSize psize,
        nint hdcSrc, in NativePoint pptSrc, int crKey, in BlendFunction pblend, int dwFlags);

    [StructLayout(LayoutKind.Sequential)]
    private readonly struct NativePoint(int x, int y)
    {
        public readonly int X = x;
        public readonly int Y = y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private readonly struct NativeSize(int cx, int cy)
    {
        public readonly int Cx = cx;
        public readonly int Cy = cy;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private readonly struct BlendFunction(byte op, byte flags, byte sourceConstantAlpha, byte alphaFormat)
    {
        public readonly byte BlendOp = op;
        public readonly byte BlendFlags = flags;
        public readonly byte SourceConstantAlpha = sourceConstantAlpha;
        public readonly byte AlphaFormat = alphaFormat;
    }

    internal static void ApplyLayeredBitmap(nint window, Bitmap bitmap, Point location)
    {
        var screenDc = GetDC(0);
        if (screenDc == 0) return;
        nint memDc = 0;
        nint hBitmap = 0;
        nint previousBitmap = 0;
        try
        {
            memDc = CreateCompatibleDC(screenDc);
            if (memDc == 0) return;
            hBitmap = bitmap.GetHbitmap(Color.FromArgb(0));
            previousBitmap = SelectObject(memDc, hBitmap);
            var dst = new NativePoint(location.X, location.Y);
            var size = new NativeSize(bitmap.Width, bitmap.Height);
            var src = new NativePoint(0, 0);
            var blend = new BlendFunction(AC_SRC_OVER, 0, 255, AC_SRC_ALPHA);
            _ = UpdateLayeredWindow(window, screenDc, dst, size, memDc, src, 0, blend, ULW_ALPHA);
        }
        finally
        {
            if (previousBitmap != 0 && memDc != 0) _ = SelectObject(memDc, previousBitmap);
            if (hBitmap != 0) _ = DeleteObject(hBitmap);
            if (memDc != 0) _ = DeleteDC(memDc);
            _ = ReleaseDC(0, screenDc);
        }
    }

    internal static (string AppName, string Title, int Pid, long CapturedAt)? CaptureExternalForegroundWindow(int selfPid)
    {
        var window = GetForegroundWindow();
        if (window == 0 || GetWindowThreadProcessId(window, out var pid) == 0 ||
            pid == 0 || pid > int.MaxValue || pid == selfPid) return null;

        try
        {
            using var process = Process.GetProcessById((int)pid);
            var appName = process.ProcessName;
            if (string.Equals(appName, "ShilohCompanion", StringComparison.OrdinalIgnoreCase)) return null;
            var title = new StringBuilder(513);
            _ = GetWindowText(window, title, title.Capacity);
            return (appName, title.ToString(), (int)pid, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException or Win32Exception)
        {
            return null;
        }
    }
}

internal static class WindowPlacement
{
    internal static int Scale(int value, int dpi) => (int)Math.Round(value * (dpi / 96.0));

    internal static Point Clamp(Point point, Size size, Rectangle area) =>
        new(Math.Clamp(point.X, area.Left, Math.Max(area.Left, area.Right - size.Width)),
            Math.Clamp(point.Y, area.Top, Math.Max(area.Top, area.Bottom - size.Height)));

    internal static Point Beside(Rectangle anchor, Size size, Rectangle area, int gap)
    {
        var right = anchor.Right + gap;
        var left = anchor.Left - gap - size.Width;
        var preferLeft = anchor.Left + anchor.Width / 2 >= area.Left + area.Width / 2;
        var x = preferLeft ? left : right;
        if (x < area.Left && right + size.Width <= area.Right) x = right;
        else if (x + size.Width > area.Right && left >= area.Left) x = left;
        return Clamp(new Point(x, anchor.Top + (anchor.Height - size.Height) / 2), size, area);
    }
}

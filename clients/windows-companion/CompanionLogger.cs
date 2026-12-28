using System.Text;

namespace ShilohCompanion;

internal static class CompanionLogger
{
    private const int MaxLogBytes = 256 * 1024;
    private static readonly object Gate = new();
    private static readonly string LogDirectory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ShilohCompanion");
    private static readonly string LogPath = Path.Combine(LogDirectory, "companion.log");

    // Callers supply fixed event text or known focus states. Exception messages can contain private data.
    internal static void Write(string message, Exception? error = null)
    {
        var detail = error is null ? "" : $" {error.GetType().Name} (0x{error.HResult:X8})";
        var line = $"{DateTimeOffset.UtcNow:O} {message}{detail}{Environment.NewLine}";
        lock (Gate)
        {
            try
            {
                Directory.CreateDirectory(LogDirectory);
                var file = new FileInfo(LogPath);
                if (file.Exists && file.Length + Encoding.UTF8.GetByteCount(line) > MaxLogBytes)
                    File.Move(LogPath, LogPath + ".1", overwrite: true);
                File.AppendAllText(LogPath, line);
            }
            catch (Exception failure) when (failure is IOException or UnauthorizedAccessException)
            {
                // A missing or locked log must not disrupt the companion.
            }
        }
    }
}

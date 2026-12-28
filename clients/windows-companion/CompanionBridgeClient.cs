using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Timer = System.Windows.Forms.Timer;

namespace ShilohCompanion;

internal sealed record CompanionSession(int Port, string Token, string DeviceId, string HubConsoleUrl, int Pid)
{
    public string Origin => $"http://127.0.0.1:{Port.ToString(CultureInfo.InvariantCulture)}";
}

internal sealed record ExternalWindowSnapshot(string AppName, string Title, int Pid, long CapturedAt);

internal sealed record CompanionState(bool Connected, string? PersonaId, string? PersonaName, string? HubConsoleUrl,
    bool AllowScreenCapture, int AvatarVersion, CompanionMood? Mood);

internal sealed record CompanionMood(string? Mood, string? Activity, string? PersonaId, string? PersonaName, string? Detail, long Ts);

internal sealed record CompanionBubble(string BubbleId, string Category, string Title, string Message, string Mood,
    string Severity, string? SessionId, string? CommitmentId, int? TtlMs, long Ts)
{
    public bool IsPriority => Category == "approval" || Severity == "critical";
}

internal sealed record CompanionAvatarUpdate(string PersonaId, string Mood, string Url, int AvatarVersion);

// The watcher, poll timer and async continuations deliver events on the WinForms thread.
internal sealed class CompanionBridgeClient(string sessionFile, ISynchronizeInvoke ui) : IDisposable
{
    private const int MaxAvatarBytes = 5 * 1024 * 1024 / 2;
    private static readonly TimeSpan StreamIdleTimeout = TimeSpan.FromSeconds(60);
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private static readonly Regex AvatarPersona = new(@"\A[A-Za-z0-9._-]{1,64}\z", RegexOptions.CultureInvariant);
    private static readonly Regex ReservedPersona = new(@"\A(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private readonly HttpClient http = new(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseProxy = false,
        UseCookies = false,
    }) { Timeout = Timeout.InfiniteTimeSpan };
    private readonly Timer poll = new() { Interval = 2500 };
    private FileSystemWatcher? watcher;
    private CancellationTokenSource? sessionCancellation;
    private bool disposed;

    public CompanionSession? Session { get; private set; }
    public bool AllowScreenCapture { get; private set; }
    public event Action<CompanionSession?>? SessionChanged;
    public event Action<CompanionState>? StateReceived;
    public event Action<CompanionMood>? MoodReceived;
    public event Action<CompanionBubble>? BubbleReceived;
    public event Action<CompanionAvatarUpdate>? AvatarUpdated;
    public event Action? StreamDisconnected;

    public void Start()
    {
        poll.Tick += (_, _) => RefreshSession();
        RefreshSession();
        poll.Start();
    }

    public void RefreshSession()
    {
        if (disposed) return;
        WatchSessionFile();
        var next = ReadSession();
        if (next == Session) return;

        CancelSession();
        Session = next;
        AllowScreenCapture = false;
        if (next is not null) sessionCancellation = new CancellationTokenSource();
        SessionChanged?.Invoke(next);
        if (next is not null && sessionCancellation is { } cancellation)
            _ = ListenAsync(next, cancellation.Token);
    }

    private void WatchSessionFile()
    {
        var directory = Path.GetDirectoryName(sessionFile);
        if (watcher is not null || directory is null || !Directory.Exists(directory)) return;

        try
        {
            var current = new FileSystemWatcher(directory, Path.GetFileName(sessionFile))
            {
                NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size,
                SynchronizingObject = ui,
            };
            watcher = current;
            current.Changed += (_, _) => RefreshSession();
            current.Created += (_, _) => RefreshSession();
            current.Deleted += (_, _) => RefreshSession();
            current.Renamed += (_, _) => RefreshSession();
            current.Error += (_, _) =>
            {
                if (watcher != current) return;
                current.Dispose();
                watcher = null;
            };
            current.EnableRaisingEvents = true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or Win32Exception or ArgumentException)
        {
            watcher?.Dispose();
            watcher = null;
        }
    }

    private CompanionSession? ReadSession()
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
                ReadString(root, "token") is not { Length: 64 } token || !token.All(Uri.IsHexDigit) ||
                ReadString(root, "deviceId") is not { Length: > 0 } deviceId ||
                !TryHttpUrl(ReadString(root, "hubConsoleUrl"), out var hubUrl)) return null;

            using var process = Process.GetProcessById(pid);
            return process.HasExited ? null : new CompanionSession(port, token, deviceId, hubUrl!.AbsoluteUri, pid);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or
                                            ArgumentException or InvalidOperationException or Win32Exception)
        {
            return null;
        }
    }

    internal static string? ReadString(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static bool ReadInt(JsonElement root, string name, out int number)
    {
        number = 0;
        return root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out number);
    }

    internal static bool TryHttpUrl(string? value, out Uri? uri) =>
        Uri.TryCreate(value, UriKind.Absolute, out uri) && uri.Scheme is "http" or "https" &&
        uri.Host.Length > 0 && uri.UserInfo.Length == 0;

    public bool IsCompanionUrl(string url)
    {
        if (Session is not { } session ||
            !Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttp ||
            uri.Host != "127.0.0.1" || uri.Port != session.Port || uri.UserInfo.Length != 0) return false;

        // WebView2 omits an explicit default port when reporting the document's URL.
        return url.StartsWith(session.Origin + "/", StringComparison.Ordinal) ||
            session.Port == 80 && url.StartsWith("http://127.0.0.1/", StringComparison.Ordinal);
    }

    private static HttpRequestMessage CreateRequest(CompanionSession session, HttpMethod method, string path)
    {
        var request = new HttpRequestMessage(method, session.Origin + path);
        request.Headers.Add("X-Companion-Token", session.Token);
        return request;
    }

    private async Task ListenAsync(CompanionSession session, CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try { await ReadEventStreamAsync(session, cancellationToken); }
            catch (Exception error) when (error is HttpRequestException or IOException or OperationCanceledException) { }

            if (cancellationToken.IsCancellationRequested) return;
            AllowScreenCapture = false;
            StreamDisconnected?.Invoke();
            try { await Task.Delay(1000, cancellationToken); }
            catch (OperationCanceledException) { return; }
        }
    }

    private async Task ReadEventStreamAsync(CompanionSession session, CancellationToken cancellationToken)
    {
        using var idle = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        idle.CancelAfter(StreamIdleTimeout);
        using var request = CreateRequest(session, HttpMethod.Get, "/api/events");
        using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, idle.Token);
        if (!response.IsSuccessStatusCode || response.Content.Headers.ContentType?.MediaType != "text/event-stream") return;
        using var stream = await response.Content.ReadAsStreamAsync(idle.Token);
        using var reader = new StreamReader(stream, Encoding.UTF8);
        var eventName = "";
        var data = new StringBuilder();
        while (await reader.ReadLineAsync(idle.Token) is { } line)
        {
            cancellationToken.ThrowIfCancellationRequested();
            idle.CancelAfter(StreamIdleTimeout);
            if (line.Length == 0)
            {
                if (data.Length > 0)
                    DispatchEvent(eventName, data.ToString(0, data.Length - 1));
                eventName = "";
                data.Clear();
                continue;
            }

            var separator = line.IndexOf(':');
            if (separator == 0) continue;
            var field = separator < 0 ? line : line[..separator];
            var value = separator < 0 ? "" : line[(separator + 1)..];
            if (value.StartsWith(' ')) value = value[1..];
            if (field == "event") eventName = value;
            else if (field == "data") data.Append(value).Append('\n');
        }
    }

    private void DispatchEvent(string eventName, string json)
    {
        try
        {
            switch (eventName)
            {
                case "state" when JsonSerializer.Deserialize<CompanionState>(json, JsonOptions) is { } state:
                    AllowScreenCapture = state.AllowScreenCapture;
                    StateReceived?.Invoke(state);
                    break;
                case "mood" when JsonSerializer.Deserialize<CompanionMood>(json, JsonOptions) is { } mood:
                    MoodReceived?.Invoke(mood);
                    break;
                case "bubble" when JsonSerializer.Deserialize<CompanionBubble>(json, JsonOptions) is { } bubble:
                    BubbleReceived?.Invoke(bubble);
                    break;
                case "avatar_updated" when JsonSerializer.Deserialize<CompanionAvatarUpdate>(json, JsonOptions) is { } avatar:
                    AvatarUpdated?.Invoke(avatar);
                    break;
            }
        }
        catch (JsonException) { /* A malformed event does not close the stream. */ }
    }

    public Task<bool> PostExternalWindowAsync(ExternalWindowSnapshot window) =>
        PostJsonAsync("/api/context/external-window", window);

    public Task<bool> SendPresenceAsync(string focusState, CancellationToken cancellationToken = default) =>
        focusState is "normal" or "deep_focus" or "fullscreen_game" or "away"
            ? PostJsonAsync("/api/presence", new { focusState }, cancellationToken)
            : Task.FromResult(false);

    public Task<bool> PostApprovalAsync(string commitmentId, string action) =>
        action is "approve" or "reject" && !string.IsNullOrWhiteSpace(commitmentId)
            ? PostJsonAsync("/api/approval", new { commitmentId, action })
            : Task.FromResult(false);

    private async Task<bool> PostJsonAsync<T>(string path, T payload, CancellationToken cancellationToken = default)
    {
        if (Session is not { } session || sessionCancellation is not { } cancellation) return false;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation.Token, cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        using var request = CreateRequest(session, HttpMethod.Post, path);
        request.Content = JsonContent.Create(payload, options: JsonOptions);
        try
        {
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            return response.IsSuccessStatusCode;
        }
        catch (Exception error) when (error is HttpRequestException or IOException or OperationCanceledException)
        {
            return false;
        }
    }

    public async Task<byte[]?> FetchAvatarBytesAsync(string personaId, string mood, CancellationToken cancellationToken = default)
    {
        if (Session is not { } session || sessionCancellation is not { } cancellation ||
            mood is not ("idle" or "happy" or "thinking" or "working" or "alert" or "sleepy" or
                         "curious" or "amused" or "cozy" or "focused")) return null;

        if (!AvatarPersona.IsMatch(personaId) || personaId.Contains("..", StringComparison.Ordinal) ||
            personaId.EndsWith('.') || ReservedPersona.IsMatch(personaId)) personaId = "default";

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation.Token, cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        using var request = CreateRequest(session, HttpMethod.Get, $"/api/avatar/{personaId}/{mood}");
        try
        {
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (!response.IsSuccessStatusCode || response.Content.Headers.ContentLength > MaxAvatarBytes) return null;
            using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
            using var bytes = new MemoryStream();
            var buffer = new byte[16 * 1024];
            int read;
            while ((read = await stream.ReadAsync(buffer, timeout.Token)) != 0)
            {
                if (bytes.Length + read > MaxAvatarBytes) return null;
                bytes.Write(buffer, 0, read);
            }
            return bytes.ToArray();
        }
        catch (Exception error) when (error is HttpRequestException or IOException or OperationCanceledException)
        {
            return null;
        }
    }

    private void CancelSession()
    {
        sessionCancellation?.Cancel();
        sessionCancellation?.Dispose();
        sessionCancellation = null;
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        Session = null;
        AllowScreenCapture = false;
        CancelSession();
        watcher?.Dispose();
        poll.Dispose();
        http.Dispose();
    }
}

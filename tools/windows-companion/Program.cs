namespace ShilohCompanion;

internal static class Program
{
    private const string MutexName = @"Local\ShilohDesktopCompanionMutex";
    private const string ReadyEventName = @"Local\ShilohDesktopCompanionReady";
    private const string ToggleEventName = @"Local\ShilohDesktopCompanionToggle";
    private static string StopEventName(int pid) => $@"Local\ShilohDesktopCompanionStop.{pid}";

    [STAThread]
    private static int Main(string[] args)
    {
        if (args is ["--stop", var pidText] && int.TryParse(pidText, out var pid) && pid > 0)
        {
            // The installer's stop command targets only the companion it launched.
            if (EventWaitHandle.TryOpenExisting(ReadyEventName, out var readyToStop))
            {
                using (readyToStop)
                    readyToStop.WaitOne(2000);
            }
            if (!EventWaitHandle.TryOpenExisting(StopEventName(pid), out var stopSignal)) return 1;
            using (stopSignal)
                return stopSignal.Set() ? 0 : 1;
        }

        var localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA") ??
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var stateDir = Path.Combine(localAppData, "ShilohNode");
        string? sessionFile = null;
        var show = false;
        for (var i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--state-dir" when i + 1 < args.Length:
                    stateDir = args[++i];
                    break;
                case "--session-file" when i + 1 < args.Length:
                    sessionFile = args[++i];
                    break;
                case "--show":
                    show = true;
                    break;
                default:
                    return 2;
            }
        }

        using var mutex = new Mutex(true, MutexName, out var firstInstance);
        using var ready = new EventWaitHandle(false, EventResetMode.ManualReset, ReadyEventName);
        if (!firstInstance)
        {
            ready.WaitOne(2000);
            if (!EventWaitHandle.TryOpenExisting(ToggleEventName, out var toggleSignal)) return 1;
            using (toggleSignal)
                return toggleSignal.Set() ? 0 : 1;
        }

        try
        {
            stateDir = Path.GetFullPath(stateDir);
            sessionFile = Path.GetFullPath(sessionFile ?? Path.Combine(stateDir, "companion-session.json"));
            using var toggleEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ToggleEventName);
            using var stopEvent = new EventWaitHandle(false, EventResetMode.ManualReset, StopEventName(Environment.ProcessId));
            ApplicationConfiguration.Initialize();
            using var form = new CompanionForm(stateDir, sessionFile, toggleEvent, stopEvent);
            form.FormClosed += (_, _) => Application.ExitThread();
            _ = form.Handle;
            ready.Set();
            form.BeginInvoke(new Action(() => form.Start(show)));
            Application.Run();
            return 0;
        }
        finally
        {
            ready.Reset();
            mutex.ReleaseMutex();
        }
    }
}

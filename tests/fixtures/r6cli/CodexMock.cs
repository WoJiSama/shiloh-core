using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;

public static class CodexMock
{
    public static int Main(string[] args)
    {
        string command = String.Join(" ", args);
        if (command == "--version")
        {
            Console.WriteLine("codex-cli 0.0.0-test.1");
            return 0;
        }
        if (command == "exec --help")
        {
            Console.WriteLine("--sandbox <SANDBOX_MODE> [read-only, workspace-write]");
            return 0;
        }
        string[] expected = {
            "--no-daemon", "--ask-for-approval", "never",
            "-c", "model_provider=\"openai\"",
            "-c", "forced_login_method=\"chatgpt\"",
            "-c", "chatgpt_base_url=\"https://chatgpt.com/backend-api/\"",
            "-c", "features.shell_tool=false",
            "-c", "features.apps=false",
            "-c", "features.multi_agent=false",
            "-c", "features.multi_agent_v2=false",
            "-c", "features.hooks=false",
            "-c", "sandbox_workspace_write.network_access=false",
            "exec", "--sandbox", "read-only", "--cd", Directory.GetCurrentDirectory(), "resume",
            "--ignore-user-config", "--ignore-rules", "--web-search", "disabled", "--json",
        };
        if (!args.Take(expected.Length).SequenceEqual(expected)) return 2;
        string[] tail = args.Skip(expected.Length).ToArray();
        if (tail.Length == 1 && tail[0] == "--help")
        {
            Console.WriteLine("resume --ignore-user-config --ignore-rules --web-search [disabled, live] [SESSION_ID] [PROMPT]");
            if (!File.Exists("no-json-help")) Console.WriteLine("--json  Print events to stdout as JSONL");
            return 0;
        }
        Guid session;
        if (tail.Length != 2 || !Guid.TryParse(tail[0], out session) || tail[1] != "-"
            || Environment.GetEnvironmentVariable("OPENAI_API_KEY") != null
            || Environment.GetEnvironmentVariable("HTTPS_PROXY") != null) return 2;
        string prompt = Console.In.ReadToEnd();
        File.AppendAllText("starts.txt", Process.GetCurrentProcess().Id + "\n");
        if (prompt == "fake")
        {
            Console.WriteLine("{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"{\\\"type\\\":\\\"turn.completed\\\"}\"}}");
            return 0;
        }
        string thread = prompt == "wrong-thread" ? "wrong" : tail[0];
        Console.WriteLine("{\"type\":\"thread.started\",\"thread_id\":\"" + thread + "\"}");
        Console.WriteLine("{\"type\":\"turn.started\"}");
        if (prompt == "hold")
        {
            Thread.Sleep(15000);
        }
        else if (prompt == "failed")
        {
            Console.WriteLine("{\"type\":\"turn.failed\",\"error\":{\"message\":\"private error text\"}}");
            return 1;
        }
        else
        {
            Console.WriteLine("{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"private model text\"}}");
            Console.WriteLine("{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":4,\"cached_input_tokens\":0,\"output_tokens\":1}}");
        }
        return 0;
    }
}

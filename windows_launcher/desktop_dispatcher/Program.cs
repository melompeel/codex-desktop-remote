using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

const string Variable = "CODEX_CLI_PATH";
const string CodexFamily = "OpenAI.Codex_2p2nqsd0c76g0";

var configPath = Path.Combine(AppContext.BaseDirectory, "desktop-launch.json");
LaunchConfiguration? configuration = null;
try { configuration = JsonSerializer.Deserialize<LaunchConfiguration>(File.ReadAllText(configPath)); }
catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) {}

var desktopExecutable = DesktopExecutableFromParent(configuration);
var nativeCli = desktopExecutable is null
    ? configuration?.NativeCli
    : Path.Combine(Path.GetDirectoryName(desktopExecutable)!, "resources", "codex.exe");
if (string.IsNullOrEmpty(nativeCli) || !File.Exists(nativeCli))
{
    Console.Error.WriteLine("Codex Desktop CLI could not be located.");
    return 1;
}

var appServer = Array.IndexOf(args, "app-server");
var relay = desktopExecutable is not null && configuration is not null
    && File.Exists(configuration.Node) && File.Exists(configuration.Relay)
    && appServer >= 0
    && args.ElementAtOrDefault(appServer + 1) is not ("proxy" or "daemon")
    && args.Select((arg, index) => arg == "--listen"
        ? args.ElementAtOrDefault(index + 1)
        : arg.StartsWith("--listen=", StringComparison.Ordinal) ? arg[9..] : "stdio://")
        .All(value => value == "stdio://");

var start = new ProcessStartInfo(relay ? configuration!.Node : nativeCli)
{
    UseShellExecute = false,
    CreateNoWindow = true,
    RedirectStandardInput = true,
    RedirectStandardOutput = true,
    RedirectStandardError = true,
};
if (relay)
{
    start.ArgumentList.Add(configuration!.Relay);
    start.ArgumentList.Add(nativeCli);
    start.ArgumentList.Add(configuration.Endpoint);
}
foreach (var argument in args) start.ArgumentList.Add(argument);
start.Environment.Remove(Variable);

try
{
    using var child = Process.Start(start) ?? throw new InvalidOperationException("Codex CLI failed to start.");
    _ = ForwardInputAsync(Console.OpenStandardInput(), child.StandardInput.BaseStream);
    await Task.WhenAll(
        child.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput()),
        child.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError()),
        child.WaitForExitAsync());
    return child.ExitCode;
}
catch (Exception error) when (error is IOException or InvalidOperationException or System.ComponentModel.Win32Exception)
{
    Console.Error.WriteLine(error.Message);
    return 1;
}

static async Task ForwardInputAsync(Stream source, Stream destination)
{
    try { await source.CopyToAsync(destination); }
    catch (IOException) {}
    finally { await destination.DisposeAsync(); }
}

static string? DesktopExecutableFromParent(LaunchConfiguration? configuration)
{
    using var current = Process.GetCurrentProcess();
    var status = Native.NtQueryInformationProcess(current.Handle, 0, out var info,
        Marshal.SizeOf<Native.ProcessBasicInformation>(), out _);
    if (status != 0 || info.ParentProcessId <= 0 || info.ParentProcessId > int.MaxValue) return null;
    try
    {
        using var parent = Process.GetProcessById((int)info.ParentProcessId);
        if (parent.StartTime > current.StartTime || parent.SessionId != current.SessionId) return null;
        var executable = parent.MainModule?.FileName;
        if (executable is null ||
            !string.Equals(Path.GetFileName(executable), "ChatGPT.exe", StringComparison.OrdinalIgnoreCase)) return null;

        uint length = 256;
        var family = new StringBuilder((int)length);
        if (Native.GetPackageFamilyName(parent.SafeHandle, ref length, family) == 0)
            return family.ToString() == CodexFamily ? executable : null;

        // A directly launched full-trust process may have no package identity.
        // In that case accept only the exact registered installation selected by the manager.
        var nativeCli = Path.Combine(Path.GetDirectoryName(executable)!, "resources", "codex.exe");
        return string.Equals(nativeCli, configuration?.NativeCli, StringComparison.OrdinalIgnoreCase)
            ? executable : null;
    }
    catch (Exception error) when (error is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
    {
        return null;
    }
}

sealed record LaunchConfiguration(string Node, string Relay, string Endpoint, string NativeCli);

static class Native
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct ProcessBasicInformation
    {
        public nint Reserved1;
        public nint PebBaseAddress;
        public nint Reserved2;
        public nint Reserved3;
        public nint ProcessId;
        public nint ParentProcessId;
    }

    [DllImport("ntdll.dll")]
    internal static extern int NtQueryInformationProcess(nint process, int infoClass,
        out ProcessBasicInformation info, int size, out int returnLength);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern int GetPackageFamilyName(SafeProcessHandle process, ref uint length, StringBuilder family);
}

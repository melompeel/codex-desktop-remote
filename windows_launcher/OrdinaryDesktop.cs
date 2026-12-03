using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Win32;

namespace CodexRemoteManager;

internal static class OrdinaryDesktop
{
    private const string Variable = "CODEX_CLI_PATH";
    private const string HelperName = "CodexRemoteDesktop.exe";
    private static readonly string DirectoryPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "CodexDesktopRemote", "desktop-launch");

    internal static string EndpointFile => Path.Combine(DirectoryPath, "bridge-endpoint");
    internal static bool IsEnabled => IsOwned(Environment.GetEnvironmentVariable(Variable, EnvironmentVariableTarget.User));

    internal static bool IsOwned(string? path) =>
        !string.IsNullOrEmpty(path) && Path.IsPathFullyQualified(path)
        && Path.GetFullPath(path).StartsWith(DirectoryPath + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
        && string.Equals(Path.GetFileName(path), HelperName, StringComparison.OrdinalIgnoreCase);

    internal static async Task<bool> EnableAsync(string node, string relay, CancellationToken cancellationToken)
    {
        var current = Environment.GetEnvironmentVariable(Variable, EnvironmentVariableTarget.User);
        var machine = Environment.GetEnvironmentVariable(Variable, EnvironmentVariableTarget.Machine);
        if ((!string.IsNullOrWhiteSpace(current) && !IsOwned(current)) || !string.IsNullOrWhiteSpace(machine))
            throw new InvalidOperationException("Windows 已配置其他 Codex CLI，请先在原工具中停用其接入。");

        var source = Path.Combine(AppContext.BaseDirectory, "desktop-dispatcher", HelperName);
        if (!File.Exists(source) || !File.Exists(node) || !File.Exists(relay))
            throw new InvalidOperationException("请使用完整的 Windows 包设置 Codex 自动连接。");
        var nativeCli = await FindNativeCliAsync(cancellationToken);
        if (!File.Exists(nativeCli)) throw new InvalidOperationException("找不到已安装的 Codex Desktop。");

        await using var input = File.OpenRead(source);
        var digest = Convert.ToHexString(await SHA256.HashDataAsync(input, cancellationToken));
        input.Position = 0;
        var installation = Path.Combine(DirectoryPath, digest);
        Directory.CreateDirectory(installation);
        var helper = Path.Combine(installation, HelperName);
        if (!File.Exists(helper))
        {
            var temporary = helper + "." + Guid.NewGuid().ToString("N");
            try
            {
                await using (var output = File.Create(temporary))
                    await input.CopyToAsync(output, cancellationToken);
                File.Move(temporary, helper);
            }
            finally { File.Delete(temporary); }
        }

        var configuration = Path.Combine(installation, "desktop-launch.json");
        var contents = JsonSerializer.Serialize(new
        {
            Node = node, Relay = relay, Endpoint = EndpointFile, NativeCli = nativeCli,
        });
        if (!File.Exists(configuration) ||
            await File.ReadAllTextAsync(configuration, cancellationToken) != contents)
        {
            var temporaryConfig = configuration + "." + Guid.NewGuid().ToString("N");
            try
            {
                await File.WriteAllTextAsync(temporaryConfig, contents, cancellationToken);
                File.Move(temporaryConfig, configuration, overwrite: true);
            }
            finally { File.Delete(temporaryConfig); }
        }

        if (!string.Equals(current, Environment.GetEnvironmentVariable(Variable, EnvironmentVariableTarget.User),
            StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Codex CLI 设置已变化，请重新检查。");
        if (string.Equals(current, helper, StringComparison.OrdinalIgnoreCase)) return false;
        SetOverride(helper);
        return true;
    }

    internal static bool Disable()
    {
        if (!IsEnabled) return false;
        SetOverride(null);
        return true;
    }

    private static async Task<string> FindNativeCliAsync(CancellationToken cancellationToken)
    {
        var info = new ProcessStartInfo("powershell.exe")
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
        };
        foreach (var argument in new[] { "-NoProfile", "-NonInteractive", "-Command",
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $p=Get-AppxPackage OpenAI.Codex | " +
            "Sort-Object Version -Descending | Select-Object -First 1; " +
            "if($p){Join-Path $p.InstallLocation 'app\\resources\\codex.exe'}" })
            info.ArgumentList.Add(argument);
        info.StandardOutputEncoding = System.Text.Encoding.UTF8;
        using var process = Process.Start(info) ?? throw new InvalidOperationException("无法查找 Codex Desktop。");
        return (await process.StandardOutput.ReadToEndAsync(cancellationToken)).Trim();
    }

    private static void SetOverride(string? value)
    {
        using var key = Registry.CurrentUser.CreateSubKey("Environment");
        if (value is null) key.DeleteValue(Variable, throwOnMissingValue: false);
        else key.SetValue(Variable, value, RegistryValueKind.String);
        SendMessageTimeout(new IntPtr(0xffff), 0x1a, IntPtr.Zero, "Environment", 0x2, 1_000, out _);
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam,
        string lParam, uint flags, uint timeout, out IntPtr result);
}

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

    internal static bool IsOwned(string? path)
    {
        if (string.IsNullOrEmpty(path) || !Path.IsPathFullyQualified(path) ||
            !string.Equals(Path.GetFileName(path), HelperName, StringComparison.OrdinalIgnoreCase)) return false;
        var digest = Path.GetFileName(Path.GetDirectoryName(path));
        return digest is { Length: 64 } && digest.All(Uri.IsHexDigit) &&
            string.Equals(path, Path.Combine(DirectoryPath, digest, HelperName), StringComparison.OrdinalIgnoreCase);
    }

    internal const string DirectCli = "检测到官方 CLI 直连，已保留原配置。请在管理器中点击“诊断与修复”。";
    private const string BackupKey = @"Software\CodexDesktopRemote";
    private const string BackupName = "PreviousUserCli";
    internal sealed record CliValue(string? Path, RegistryValueKind Kind = RegistryValueKind.String);

    internal static CliValue ReadUser(RegistryKey key)
    {
        var raw = key.GetValue(Variable, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
        if (raw is null) return new(null);
        if (raw is not string value || key.GetValueKind(Variable) is not (RegistryValueKind.String or RegistryValueKind.ExpandString))
            throw new InvalidOperationException("用户级 CODEX_CLI_PATH 类型未知，已保留原配置。");
        return new(value, key.GetValueKind(Variable));
    }

    private static string? MachineCli => Environment.GetEnvironmentVariable(Variable, EnvironmentVariableTarget.Machine);

    internal static bool NeedsConfirmation(CliValue current, string? machine, string nativeCli)
    {
        if (!string.IsNullOrEmpty(machine))
            throw new InvalidOperationException("系统级 CODEX_CLI_PATH 已设置，请联系管理员检查。未修改配置。");
        if (string.IsNullOrEmpty(current.Path) || IsOwned(current.Path)) return false;
        if (string.Equals(current.Path, nativeCli, StringComparison.OrdinalIgnoreCase)) return true;
        throw new InvalidOperationException("用户级 CODEX_CLI_PATH 指向其他工具或旧版 CLI。请先核对来源，管理器不会替换它。");
    }

    internal static async Task<bool> EnableAsync(string node, string relay, CancellationToken cancellationToken,
        Func<bool>? confirmDirect = null)
    {
        using var user = Registry.CurrentUser.CreateSubKey("Environment");
        var current = ReadUser(user);

        var source = Path.Combine(AppContext.BaseDirectory, "desktop-dispatcher", HelperName);
        if (!File.Exists(source) || !File.Exists(node) || !File.Exists(relay))
            throw new InvalidOperationException("请使用完整的 Windows 包设置 Codex 自动连接。");
        var nativeCli = await FindNativeCliAsync(cancellationToken);
        if (!File.Exists(nativeCli)) throw new InvalidOperationException("找不到已安装的 Codex Desktop。");
        if (NeedsConfirmation(current, MachineCli, nativeCli))
        {
            if (confirmDirect is null) throw new InvalidOperationException(DirectCli);
            if (!confirmDirect()) throw new OperationCanceledException("已保留官方 CLI 直连。");
        }

        await using var input = File.OpenRead(source);
        var digest = Convert.ToHexString(await SHA256.HashDataAsync(input, cancellationToken));
        input.Position = 0;
        var installation = Path.Combine(DirectoryPath, digest);
        Directory.CreateDirectory(installation);
        var helper = Path.Combine(installation, HelperName);
        if (!await MatchesAsync(helper, digest, cancellationToken))
        {
            var temporary = helper + "." + Guid.NewGuid().ToString("N");
            try
            {
                await using (var output = File.Create(temporary))
                    await input.CopyToAsync(output, cancellationToken);
                File.Move(temporary, helper, overwrite: true);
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

        cancellationToken.ThrowIfCancellationRequested();
        CheckUnchanged(user, current);
        if (string.Equals(current.Path, helper, StringComparison.OrdinalIgnoreCase)) return false;
        using var backup = Registry.CurrentUser.CreateSubKey(BackupKey);
        Register(user, backup, current, helper);
        return true;
    }

    internal static void Register(RegistryKey user, RegistryKey backup, CliValue current, string helper)
    {
        CheckUnchanged(user, current);
        if (!IsOwned(current.Path))
            backup.SetValue(BackupName, JsonSerializer.Serialize(current));
        Replace(user, current, new(helper));
    }

    private static async Task<bool> MatchesAsync(string file, string expected, CancellationToken token)
    {
        if (!File.Exists(file)) return false;
        await using var stream = File.OpenRead(file);
        return Convert.ToHexString(await SHA256.HashDataAsync(stream, token)) == expected;
    }

    internal static bool Disable()
    {
        using var user = Registry.CurrentUser.CreateSubKey("Environment");
        using var backup = Registry.CurrentUser.OpenSubKey(BackupKey, writable: true);
        return Restore(user, backup);
    }

    internal static bool Restore(RegistryKey user, RegistryKey? backup)
    {
        var current = ReadUser(user);
        if (!IsOwned(current.Path)) return false;
        var previous = backup?.GetValue(BackupName) is string saved
            ? JsonSerializer.Deserialize<CliValue>(saved) : null;
        // Never put a removed Store version back into the user's environment.
        var expired = !string.IsNullOrEmpty(previous?.Path) && !File.Exists(previous.Path);
        Replace(user, current, expired || previous is null ? new(null) : previous);
        if (!expired) backup?.DeleteValue(BackupName, throwOnMissingValue: false);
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
            "Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' | " +
            "Sort-Object Version -Descending | Select-Object -First 1; " +
            "if($p){Join-Path $p.InstallLocation 'app\\resources\\codex.exe'}" })
            info.ArgumentList.Add(argument);
        info.StandardOutputEncoding = System.Text.Encoding.UTF8;
        using var process = Process.Start(info) ?? throw new InvalidOperationException("无法查找 Codex Desktop。");
        return (await process.StandardOutput.ReadToEndAsync(cancellationToken)).Trim();
    }

    private static void CheckUnchanged(RegistryKey key, CliValue expected)
    {
        if (ReadUser(key) != expected || (IsEnvironment(key) && !string.IsNullOrEmpty(MachineCli)))
            throw new InvalidOperationException("Codex CLI 设置已变化，请重新检查。");
    }

    private static bool IsEnvironment(RegistryKey key) =>
        string.Equals(key.Name, @"HKEY_CURRENT_USER\Environment", StringComparison.OrdinalIgnoreCase);

    private static void Write(RegistryKey key, CliValue value)
    {
        if (value.Path is null) key.DeleteValue(Variable, throwOnMissingValue: false);
        else key.SetValue(Variable, value.Path, value.Kind);
    }

    private static void Replace(RegistryKey key, CliValue expected, CliValue next)
    {
        CheckUnchanged(key, expected);
        Write(key, next);
        try { CheckUnchanged(key, next); }
        catch
        {
            if (ReadUser(key) == next) Write(key, expected);
            throw;
        }
        if (IsEnvironment(key))
            SendMessageTimeout(new IntPtr(0xffff), 0x1a, IntPtr.Zero, "Environment", 0x2, 1_000, out _);
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam,
        string lParam, uint flags, uint timeout, out IntPtr result);
}

using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace CodexRemoteManager;

// Keep extraction and rollback on the installation volume. Only replace files
// present in the release; never rename or remove the user's installation folder.
internal static class UpdateInstaller
{
    private const string Manager = "CodexRemoteManager.exe";
    private const string Helper = "Updater.exe";
    private const string Prefix = ".codex-update-";
    private static readonly string[] Required = [
        Manager, "runtime/node.exe", "desktop-dispatcher/CodexRemoteDesktop.exe",
        "bridge/dist/index.js", "bridge/dist/web/app.js", "bridge/package.json",
        "bridge/node_modules/fastify/package.json"
    ];

    internal static void CheckInstallation()
    {
        var root = AppContext.BaseDirectory;
        if (!string.Equals(Environment.ProcessPath, Path.Combine(root, Manager), StringComparison.OrdinalIgnoreCase)
            || Required.Any(name => !File.Exists(Path.Combine(root, name))))
            throw new InvalidOperationException("当前目录缺少完整的 Windows 安装文件，请先手动下载并完整解压。");
    }

    internal static void ValidateRelease(WindowsUpdateInfo update, Version current)
    {
        var tag = "v" + update.Version;
        if (!Version.TryParse(update.Version, out var version) || version <= current ||
            !Regex.IsMatch(update.AssetName, @"^CodexRemote-Windows-x64-" + Regex.Escape(tag) + @"-[a-f0-9]{7,40}\.zip\z") ||
            update.DownloadUrl != $"https://github.com/melompeel/codex-desktop-remote/releases/download/{tag}/{update.AssetName}" ||
            !Regex.IsMatch(update.Digest ?? "", @"^sha256:[0-9a-f]{64}\z"))
            throw new InvalidDataException("无法核实新版来源或 SHA-256 校验值，请使用「手动下载」。");
    }

    internal static string Prepare(string root, string download, WindowsUpdateInfo update, Version current)
    {
        ValidateRelease(update, current);
        using var input = File.Open(download, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (!Convert.ToHexStringLower(SHA256.HashData(input)).Equals(update.Digest![7..], StringComparison.Ordinal))
            throw new InvalidDataException("安装包 SHA-256 校验失败，请重新下载。");
        input.Position = 0;
        var work = Path.Combine(root, Prefix + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(work);
        try
        {
            var payload = Path.Combine(work, "payload");
            using var zip = new ZipArchive(input, ZipArchiveMode.Read);
            Extract(zip, payload, update.Version);
            var candidate = Path.Combine(payload, Manager);
            var build = FileVersionInfo.GetVersionInfo(candidate).ProductVersion;
            var revision = Path.GetFileNameWithoutExtension(update.AssetName).Split('-')[^1];
            if (build?.StartsWith(update.Version + "+" + revision, StringComparison.Ordinal) != true)
                throw new InvalidDataException("安装包内的管理器版本或提交号不符。");
            using var smoke = Start(candidate, "--smoke-device-list");
            if (!smoke.WaitForExit(60000) || smoke.ExitCode != 0)
                throw new InvalidOperationException("新版管理器启动检查失败，仍在使用原版本。");

            // The active Desktop relay can keep node.exe mapped even after
            // Bridge stops. Leave identical binaries and dependencies untouched.
            foreach (var file in Directory.EnumerateFiles(payload, "*", SearchOption.AllDirectories))
            {
                var existing = Destination(root, Path.GetRelativePath(payload, file));
                if (File.Exists(existing) && SameContents(file, existing)) File.Delete(file);
            }
            File.Copy(Path.Combine(root, Manager), Path.Combine(work, Helper));
            return work;
        }
        catch
        {
            Clean(work);
            throw;
        }
    }

    internal static void Extract(ZipArchive zip, string payload, string version)
    {
        var prefix = $"CodexRemote-Windows-x64-v{version}/";
        long remaining = 1024L * 1024 * 1024;
        foreach (var entry in zip.Entries)
        {
            var name = entry.FullName;
            if (!name.StartsWith(prefix, StringComparison.Ordinal) || (remaining -= entry.Length) < 0)
                throw new InvalidDataException("安装包目录或大小异常。");
            if (name.EndsWith('/')) continue;
            var relative = name[prefix.Length..];
            if (relative.Contains('\\') || relative.Contains(':') ||
                relative.Split('/').Any(s => s is "" or "." or ".." || s.EndsWith('.') || s.EndsWith(' ')) ||
                !(relative is Manager or "WINDOWS_README.txt" or "Open Codex Remote.cmd" or "runtime/node.exe"
                    or "desktop-dispatcher/CodexRemoteDesktop.exe" || relative.StartsWith("bridge/", StringComparison.Ordinal)))
                throw new InvalidDataException("安装包中存在不受支持的路径。");
            var target = Path.Combine(payload, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            entry.ExtractToFile(target, overwrite: false);
        }
        if (Required.Any(name => !File.Exists(Path.Combine(payload, name))))
            throw new InvalidDataException("安装包缺少管理器、Bridge 或运行环境文件。");
    }

    private static string Destination(string root, string relative)
    {
        var path = root;
        foreach (var part in relative.Split(Path.DirectorySeparatorChar))
        {
            path = Path.Combine(path, part);
            if (Path.Exists(path) && File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
                throw new IOException("安装路径包含重定向链接，请手动更新。");
        }
        return path;
    }

    internal static bool SameContents(string a, string b)
    {
        using var first = File.OpenRead(a);
        using var second = File.OpenRead(b);
        return first.Length == second.Length && SHA256.HashData(first).SequenceEqual(SHA256.HashData(second));
    }

    // The parent stays open until the independent helper has pinned its PID.
    internal static void HandOff(string work, bool running)
    {
        using var ready = new EventWaitHandle(false, EventResetMode.AutoReset, Path.GetFileName(work));
        using var helper = Start(Path.Combine(work, Helper), "--apply-update",
            Environment.ProcessId.ToString(), running ? "running" : "stopped");
        if (!ready.WaitOne(TimeSpan.FromSeconds(30)) || helper.HasExited)
            throw new InvalidOperationException("更新程序未就绪，已保留原版本。");
    }

    internal static void RunHelper(int parentId, bool running)
    {
        var work = new DirectoryInfo(AppContext.BaseDirectory);
        var root = work.Parent!.FullName;
        var manager = Path.Combine(root, Manager);
        if (!Regex.IsMatch(work.Name, @"^\.codex-update-[0-9a-f]{32}\z") ||
            Path.GetFileName(Environment.ProcessPath) != Helper) throw new InvalidOperationException("更新目录无效。");
        using var parent = Process.GetProcessById(parentId);
        _ = parent.Handle;
        if (!string.Equals(parent.MainModule?.FileName, manager, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("原管理器路径不符。");
        using var ready = EventWaitHandle.OpenExisting(work.Name);
        ready.Set();
        if (!parent.WaitForExit(45000)) throw new TimeoutException("旧管理器尚未退出，未修改程序文件。");

        void Restart(string result)
        {
            using var app = Start(manager, result, work.Name, running ? "running" : "stopped");
            if (app.WaitForExit(2500)) throw new InvalidOperationException("管理器启动后立即退出。");
        }
        try
        {
            Apply(root, work.FullName, () => Restart("--updated"));
        }
        catch (Exception error) when (error is not AggregateException)
        {
            Clean(Path.Combine(work.FullName, "previous"));
            Restart("--update-rolled-back");
            throw new InvalidOperationException("更新失败，已回退到原版本。请检查文件占用和目录权限。" + error.Message, error);
        }
        finally
        {
            Clean(Path.Combine(work.FullName, "payload"));
        }
        Clean(Path.Combine(work.FullName, "previous"));
    }

    internal static void Apply(string root, string work, Action restart)
    {
        var payload = Path.Combine(work, "payload");
        var installed = new Stack<(string Target, string Backup)>();
        try
        {
            foreach (var file in Directory.GetFiles(payload, "*", SearchOption.AllDirectories)
                .OrderBy(file => Path.GetFileName(file) == Manager))
            {
                var relative = Path.GetRelativePath(payload, file);
                var target = Destination(root, relative);
                var backup = Path.Combine(work, "previous", relative);
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                if (File.Exists(target))
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(backup)!);
                    File.Replace(file, target, backup);
                }
                else File.Move(file, target);
                installed.Push((target, backup));
            }
            restart();
        }
        catch (Exception failure)
        {
            var errors = new List<Exception>();
            foreach (var (target, backup) in installed)
            {
                try
                {
                    if (File.Exists(backup)) File.Move(backup, target, overwrite: true);
                    else File.Delete(target);
                }
                catch (Exception error) { errors.Add(error); }
            }
            if (errors.Count != 0)
                throw new AggregateException($"回退未完成，请保留备份目录 {work}", [failure, .. errors]);
            throw;
        }
    }

    private static Process Start(string path, params string[] args)
    {
        var info = new ProcessStartInfo(path) {
            UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(path)!, CreateNoWindow = true,
        };
        foreach (var arg in args) info.ArgumentList.Add(arg);
        return Process.Start(info) ?? throw new InvalidOperationException("无法启动更新程序。");
    }

    internal static async Task RemoveHelperAsync(string name)
    {
        if (!Regex.IsMatch(name, @"^\.codex-update-[0-9a-f]{32}\z")) return;
        var work = Path.Combine(AppContext.BaseDirectory, name);
        for (var i = 0; i < 60 && Directory.Exists(work); i++)
        {
            await Task.Delay(1000);
            try
            {
                if (File.GetAttributes(work).HasFlag(FileAttributes.ReparsePoint)) return;
                File.Delete(Path.Combine(work, Helper));
                Directory.Delete(work);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }

    internal static void Clean(string path)
    {
        try { Directory.Delete(path, recursive: true); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
}

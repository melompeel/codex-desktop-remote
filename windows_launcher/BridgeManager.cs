using System.Diagnostics;
using System.IO;
using System.Net.NetworkInformation;

namespace CodexRemoteManager;

public sealed class BridgeManager : IDisposable
{
    private readonly LocalBridgeClient _client;
    private readonly string _buildId;
    private Process? _ownedProcess;

    public BridgeManager(LocalBridgeClient client, string buildId)
    {
        _client = client;
        _buildId = buildId;
    }

    public event Action<string>? LogReceived;
    internal string? DesktopSetupIssue { get; private set; }

    public async Task<LocalBridgeStatus> StartAsync(int port, CancellationToken cancellationToken = default)
    {
        var status = await StartBridgeAsync(port, cancellationToken);
        try
        {
            await ConfigureDesktopLaunchAsync(new LauncherSettingsStore().Load().AutoConnectDesktop, cancellationToken);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            DesktopSetupIssue = error is InvalidOperationException ? error.Message : "自动连接设置失败，请检查 Windows 包和文件权限。";
            Log($"Codex 原图标自动连接设置失败：{DesktopSetupIssue}");
        }
        return status;
    }

    private async Task<LocalBridgeStatus> StartBridgeAsync(int port, CancellationToken cancellationToken)
    {
        var existing = await _client.GetStatusAsync(port, cancellationToken);
        if (existing is not null)
        {
            if (!RequiresBridgeRestart(existing.Bridge.BuildId, _buildId))
            {
                Log("已连接到当前版本的 Bridge，手机授权保持不变。");
                return existing;
            }
            Log("检测到旧版 Bridge，正在切换到当前版本；手机授权保持不变。");
            await StopAsync(port, cancellationToken);
        }

        if (IsPortListening(port))
        {
            var recovered = await TryRecoverUnresponsiveBridgeAsync(port, cancellationToken);
            if (!recovered && await _client.GetStatusAsync(port, cancellationToken) is { } responsive)
                return responsive;
            if (!recovered)
                throw new InvalidOperationException($"端口 {port} 已被其他程序占用，未执行强制关闭。");
        }

        var bridgeRoot = FindBridgeRoot();
        await EnsureBridgeBuiltAsync(bridgeRoot, cancellationToken);
        var node = FindNodeExecutable();
        var entry = Path.Combine(bridgeRoot, "dist", "index.js");
        var info = new ProcessStartInfo(node, $"\"{entry}\"")
        {
            WorkingDirectory = bridgeRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        info.Environment["BRIDGE_HOST"] = "0.0.0.0";
        info.Environment["BRIDGE_PORT"] = port.ToString();
        info.Environment["BRIDGE_BUILD_ID"] = _buildId;
        info.Environment["BRIDGE_DATA_DIR"] = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "OneSCodexRemote");
        Directory.CreateDirectory(Path.GetDirectoryName(OrdinaryDesktop.EndpointFile)!);
        info.Environment["BRIDGE_DESKTOP_ENDPOINT_FILE"] = OrdinaryDesktop.EndpointFile;
        if (info.Environment.TryGetValue("CODEX_CLI_PATH", out var cli) && OrdinaryDesktop.IsOwned(cli))
            info.Environment.Remove("CODEX_CLI_PATH");

        var process = new Process { StartInfo = info, EnableRaisingEvents = true };
        process.OutputDataReceived += (_, e) => { if (!string.IsNullOrWhiteSpace(e.Data)) Log(e.Data); };
        process.ErrorDataReceived += (_, e) => { if (!string.IsNullOrWhiteSpace(e.Data)) Log(e.Data); };
        process.Exited += (_, _) => HandleBridgeExited(process);
        _ownedProcess = process;
        if (!process.Start()) throw new InvalidOperationException("无法启动 Bridge 进程。");
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        Log($"正在启动 Bridge，监听 0.0.0.0:{port} ...");

        var deadline = DateTimeOffset.UtcNow.AddSeconds(20);
        while (DateTimeOffset.UtcNow < deadline)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (process.HasExited)
                throw new InvalidOperationException($"Bridge 启动失败，退出代码 {process.ExitCode}。");
            var status = await _client.GetStatusAsync(port, cancellationToken);
            if (status is not null) return status;
            await Task.Delay(350, cancellationToken);
        }
        throw new TimeoutException("Bridge 在 20 秒内没有开始响应。");
    }

    public async Task<bool> StopForUpdateAsync(int port)
    {
        var status = await _client.GetStatusAsync(port);
        if (status is null)
        {
            if (IsPortListening(port) || _ownedProcess is { HasExited: false })
                throw new InvalidOperationException("Bridge 暂时没有响应，未停止服务。请稍后重试。");
            return false;
        }
        using var process = Process.GetProcessById(status.Bridge.Pid);
        _ = process.Handle;
        if (!string.Equals(process.MainModule?.FileName, FindNodeExecutable(), StringComparison.OrdinalIgnoreCase)
            || RequiresBridgeRestart(status.Bridge.BuildId, _buildId))
            throw new InvalidOperationException("Bridge 来自其他版本或安装目录，已暂停更新。");
        try { await _client.StopForUpdateAsync(port, process.Id); }
        catch (Exception error) when (error is System.Net.Http.HttpRequestException or TaskCanceledException)
        {
            // The listener may close before the shutdown response reaches us.
            if (await Task.Run(() => process.WaitForExit(3000))) return true;
            throw;
        }
        if (!await Task.Run(() => process.WaitForExit(15000)))
            throw new TimeoutException("Bridge 尚未退出，已暂停更新。");
        return true;
    }

    public async Task StopAsync(int port, CancellationToken cancellationToken = default)
    {
        var status = await _client.GetStatusAsync(port, cancellationToken);
        if (status is null)
        {
            Log("Bridge 当前没有运行。");
            return;
        }

        await _client.RequestShutdownAsync(port, cancellationToken);
        var deadline = DateTimeOffset.UtcNow.AddSeconds(10);
        while (DateTimeOffset.UtcNow < deadline && await _client.GetStatusAsync(port, cancellationToken) is not null)
            await Task.Delay(250, cancellationToken);
        Log("Bridge 已停止。已有手机授权仍保存在电脑中。");
    }

    public static void OpenCodexDesktop()
    {
        Process.Start(new ProcessStartInfo("explorer.exe",
            AutostartService.ChatGptTarget) { UseShellExecute = true });
    }

    internal async Task ConfigureDesktopLaunchAsync(bool autoConnect, CancellationToken cancellationToken = default,
        Func<bool>? confirmDirect = null)
    {
        if (!autoConnect)
        {
            if (OrdinaryDesktop.Disable())
                Log("已关闭自动连接。下次打开 Codex 时将使用原配置或系统默认方式。");
            DesktopSetupIssue = null;
            return;
        }

        var bridgeRoot = FindBridgeRoot();
        var enabled = await OrdinaryDesktop.EnableAsync(FindNodeExecutable(),
            Path.Combine(bridgeRoot, "dist", "runtime", "native-desktop-relay.js"), cancellationToken, confirmDirect);
        DesktopSetupIssue = null;
        if (enabled)
            Log("已设置 Codex 原图标自动连接。若 Codex 已经打开，请等任务结束后完全退出，再从原图标打开。");
    }

    public async Task<LocalBridgeStatus> OpenRemoteDesktopAsync(
        int port, bool allowBridgeStart = true, CancellationToken cancellationToken = default)
    {
        var status = await _client.GetStatusAsync(port, cancellationToken);
        if (status?.Ipc == "connected")
        {
            OpenCodexDesktop();
            return status;
        }
        if (IsCodexDesktopRunning())
            throw new InvalidOperationException(DesktopSetupIssue ?? "请等任务结束后完全退出 Codex Desktop，再重新打开。");

        if (status is null && !allowBridgeStart)
            throw new InvalidOperationException("Bridge 尚未运行，请先在托盘管理器中启动 Bridge。");
        if (allowBridgeStart)
            await StartAsync(port, cancellationToken);
        else if (new LauncherSettingsStore().Load().AutoConnectDesktop)
            await ConfigureDesktopLaunchAsync(true, cancellationToken);
        if (DesktopSetupIssue is not null) throw new InvalidOperationException(DesktopSetupIssue);
        if (OrdinaryDesktop.IsEnabled) OpenCodexDesktop();
        else await _client.OpenSharedDesktopAsync(port, cancellationToken);
        var deadline = DateTimeOffset.UtcNow.AddSeconds(25);
        while (DateTimeOffset.UtcNow < deadline)
        {
            var current = await _client.GetStatusAsync(port, cancellationToken);
            if (current?.Ipc == "connected") return current;
            await Task.Delay(350, cancellationToken);
        }
        throw new TimeoutException("Codex Desktop 尚未接入远控。若正在更新或等待 Windows 设置，请完成后重新使用远控入口。");
    }

    public static bool IsCodexDesktopRunning()
    {
        foreach (var process in Process.GetProcessesByName("ChatGPT"))
        {
            using (process)
            {
                try
                {
                    if (process.MainModule?.FileName.Contains(
                        @"\OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) == true)
                        return true;
                }
                catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception)
                {
                    // This process may have exited during enumeration.
                }
            }
        }
        return false;
    }

    private async Task<bool> TryRecoverUnresponsiveBridgeAsync(int port, CancellationToken cancellationToken)
    {
        var expectedEntries = FindKnownBridgeEntries();
        if (expectedEntries.Count == 0) return false;
        var commandLineMatches = string.Join(" -or ", expectedEntries.Select(entry =>
            "$w.CommandLine -like '*" + entry.Replace("'", "''") + "*'"));
        var command = "$p=(Get-NetTCPConnection -State Listen -LocalPort " + port +
            " -ErrorAction SilentlyContinue|Select-Object -First 1).OwningProcess;" +
            "if($p){$w=Get-CimInstance Win32_Process -Filter \"ProcessId = $p\";" +
            "if($w.Name -eq 'node.exe' -and (" + commandLineMatches + ")){Write-Output $p}}";
        var info = new ProcessStartInfo("powershell.exe")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
        };
        info.ArgumentList.Add("-NoProfile");
        info.ArgumentList.Add("-NonInteractive");
        info.ArgumentList.Add("-Command");
        info.ArgumentList.Add(command);
        async Task<int?> FindOwnerAsync()
        {
            using var lookup = Process.Start(info);
            if (lookup is null) return null;
            var output = await lookup.StandardOutput.ReadToEndAsync(cancellationToken);
            await lookup.WaitForExitAsync(cancellationToken);
            return int.TryParse(output.Trim(), out var owner) ? owner : null;
        }

        if (await FindOwnerAsync() is not int pid) return false;
        using var process = Process.GetProcessById(pid);
        // Pin the process identity while checking for a slow response or port takeover.
        _ = process.Handle;
        if (await _client.GetStatusAsync(port, cancellationToken) is not null ||
            await FindOwnerAsync() != pid || process.HasExited) return false;
        cancellationToken.ThrowIfCancellationRequested();
        // A detached Desktop started by the Bridge can still be its descendant.
        process.Kill();
        Log($"已恢复无响应的 Bridge（旧进程 {pid}）。");
        for (var i = 0; i < 40 && IsPortListening(port); i++)
            await Task.Delay(250, cancellationToken);
        return !IsPortListening(port);
    }

    private async Task EnsureBridgeBuiltAsync(string bridgeRoot, CancellationToken cancellationToken)
    {
        if (File.Exists(Path.Combine(bridgeRoot, "dist", "index.js"))) return;
        if (!File.Exists(Path.Combine(bridgeRoot, "package.json")))
            throw new FileNotFoundException("安装包中缺少 Bridge 文件。请重新下载完整的 Windows 版本。");

        Log("首次运行，正在准备 Bridge ...");
        await RunToolAsync("npm.cmd", "run", "build", bridgeRoot, cancellationToken);
    }

    private static async Task RunToolAsync(string fileName, string argument1, string argument2,
        string workingDirectory, CancellationToken cancellationToken)
    {
        var info = new ProcessStartInfo(fileName)
        {
            WorkingDirectory = workingDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
        };
        info.ArgumentList.Add(argument1);
        info.ArgumentList.Add(argument2);
        using var process = Process.Start(info) ?? throw new InvalidOperationException($"无法运行 {fileName}。");
        var error = await process.StandardError.ReadToEndAsync(cancellationToken);
        await process.WaitForExitAsync(cancellationToken);
        if (process.ExitCode != 0) throw new InvalidOperationException($"Bridge 构建失败：{error.Trim()}");
    }

    private static string FindBridgeRoot()
    {
        var direct = Path.Combine(AppContext.BaseDirectory, "bridge");
        if (File.Exists(Path.Combine(direct, "dist", "index.js"))) return direct;

        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        for (var i = 0; i < 8 && directory is not null; i++, directory = directory.Parent)
        {
            var candidate = Path.Combine(directory.FullName, "desktop_bridge");
            if (File.Exists(Path.Combine(candidate, "package.json"))) return candidate;
        }
        throw new DirectoryNotFoundException("找不到 desktop_bridge。请使用完整 Windows 安装包。");
    }

    private static IReadOnlyList<string> FindKnownBridgeEntries()
    {
        var entries = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var packaged = Path.Combine(AppContext.BaseDirectory, "bridge", "dist", "index.js");
        if (File.Exists(packaged)) entries.Add(Path.GetFullPath(packaged));

        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        for (var i = 0; i < 8 && directory is not null; i++, directory = directory.Parent)
        {
            var development = Path.Combine(directory.FullName, "desktop_bridge", "dist", "index.js");
            if (File.Exists(development)) entries.Add(Path.GetFullPath(development));
        }
        return entries.ToArray();
    }

    private static string FindNodeExecutable()
    {
        var bundled = Path.Combine(AppContext.BaseDirectory, "runtime", "node.exe");
        if (File.Exists(bundled)) return bundled;
        var known = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            "node-win-x64", "node.exe");
        if (File.Exists(known)) return known;
        return "node.exe";
    }

    private static bool IsPortListening(int port) =>
        IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(endpoint => endpoint.Port == port);

    internal static bool RequiresBridgeRestart(string? runningBuildId, string expectedBuildId) =>
        !string.Equals(runningBuildId, expectedBuildId, StringComparison.Ordinal);

    private void HandleBridgeExited(Process process)
    {
        try
        {
            string message;
            try
            {
                process.WaitForExit();
                message = $"Bridge 已退出（代码 {process.ExitCode}）。";
            }
            catch (ObjectDisposedException)
            {
                message = "Bridge 已退出。";
            }
            catch (InvalidOperationException)
            {
                message = "Bridge 已退出（无法读取退出代码）。";
            }
            Log(message);
        }
        catch
        {
            // Process exit notifications must never terminate the tray manager.
        }
    }

    private void Log(string message) => LogReceived?.Invoke($"{DateTime.Now:HH:mm:ss}  {message}");

    public void Dispose()
    {
        var process = Interlocked.Exchange(ref _ownedProcess, null);
        if (process is null) return;
        try { process.EnableRaisingEvents = false; }
        catch (ObjectDisposedException) { }
        catch (InvalidOperationException) { }
        process.Dispose();
    }
}

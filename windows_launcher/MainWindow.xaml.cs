using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Navigation;
using System.Windows.Threading;
using Forms = System.Windows.Forms;
using Button = System.Windows.Controls.Button;
using Clipboard = System.Windows.Clipboard;
using Color = System.Windows.Media.Color;
using ColorConverter = System.Windows.Media.ColorConverter;
using MessageBox = System.Windows.MessageBox;

namespace CodexRemoteManager;

public partial class MainWindow : Window
{
    private static readonly string VersionLabel = BuildVersionLabel();
    private static readonly Version CurrentVersion = BuildVersion();
    private readonly LauncherSettingsStore _settingsStore = new();
    private readonly LocalBridgeClient _client = new();
    private readonly GitHubUpdateService _updateService = new();
    private readonly BridgeManager _manager;
    private readonly DispatcherTimer _pollTimer = new() { Interval = TimeSpan.FromSeconds(2) };
    private readonly DispatcherTimer _countdownTimer = new() { Interval = TimeSpan.FromSeconds(1) };
    private readonly ObservableCollection<BridgeAddress> _addresses = [];
    private readonly ObservableCollection<DeviceInfo> _devices = [];
    private readonly Forms.NotifyIcon _trayIcon;
    private LauncherSettings _settings;
    private LocalBridgeStatus? _status;
    private bool _allowExit;
    private bool _initializing = true;
    private bool _busy;
    private bool _statusCheckInProgress;
    private bool _restartWhenMissing;
    private int _missingHealthChecks;
    private DateTimeOffset _nextAutomaticRestartAt = DateTimeOffset.MinValue;
    private WindowsUpdateInfo? _availableUpdate;
    private string? _downloadedUpdatePath;
    private bool _checkingUpdate;
    private bool _installing;

    public MainWindow(bool smokeMode = false, bool openCodex = false, bool? resumeBridge = null)
    {
        InitializeComponent();
        ManagerVersionText.Text = VersionLabel;
        UpdateStatusText.Text = $"当前版本 v{CurrentVersion.ToString(3)}";
        Title = $"Codex Remote 管理器 {VersionLabel}";
        _settings = _settingsStore.Load();
        _restartWhenMissing = resumeBridge ?? _settings.StartBridgeOnLaunch;
        PortTextBox.Text = _settings.Port.ToString();
        CloseToTrayCheckBox.IsChecked = _settings.CloseToTray;
        AutostartCheckBox.IsChecked = AutostartService.IsEnabled();
        ChatGptAutostartCheckBox.IsChecked = AutostartService.IsChatGptEnabled();
        AutoConnectDesktopCheckBox.IsChecked = _settings.AutoConnectDesktop;
        AddressItems.ItemsSource = _addresses;
        DeviceItems.ItemsSource = _devices;

        _manager = new BridgeManager(_client, VersionLabel);
        _manager.LogReceived += AppendLog;
        AppendLog($"Windows 管理器 {VersionLabel}");
        _pollTimer.Tick += async (_, _) => await RefreshAndRecoverAsync();
        _countdownTimer.Tick += (_, _) => UpdateCountdown();
        _trayIcon = CreateTrayIcon();
        _initializing = false;

        if (!smokeMode) Loaded += async (_, _) =>
        {
            _pollTimer.Start();
            _countdownTimer.Start();
            if (openCodex)
                await OpenRemoteDesktopAsync();
            else if (_restartWhenMissing)
                await RunOperationAsync(() => _manager.StartAsync(CurrentPort));
            else
                await RefreshStatusAsync();
            if (resumeBridge is null) _ = CheckForUpdatesAsync(interactive: false);
            else if (Environment.GetCommandLineArgs().Contains("--updated"))
                UpdateStatusText.Text = $"已成功更新到 v{CurrentVersion.ToString(3)}";
            if (openCodex || Environment.GetCommandLineArgs().Contains("--minimized", StringComparer.OrdinalIgnoreCase))
                HideToTray(showNotice: false);
        };
    }

    private int CurrentPort
    {
        get
        {
            if (!int.TryParse(PortTextBox.Text, out var port) || port is < 1 or > 65535)
                throw new InvalidOperationException("端口必须是 1 到 65535 之间的数字。");
            return port;
        }
    }

    private async Task RefreshStatusAsync()
    {
        if (_busy || _statusCheckInProgress) return;
        _statusCheckInProgress = true;
        try
        {
            int port;
            try { port = CurrentPort; }
            catch { return; }
            var status = await _client.GetStatusAsync(port);
            ApplyStatus(status);
        }
        finally
        {
            _statusCheckInProgress = false;
        }
    }

    private async Task RefreshAndRecoverAsync()
    {
        if (_busy || _statusCheckInProgress) return;
        _statusCheckInProgress = true;
        try
        {
            int port;
            try { port = CurrentPort; }
            catch { return; }
            var status = await _client.GetStatusAsync(port);
            if (_installing) return;
            ApplyStatus(status);
            if (status is not null)
            {
                _missingHealthChecks = 0;
                _nextAutomaticRestartAt = DateTimeOffset.MinValue;
                return;
            }
            if (!_restartWhenMissing || DateTimeOffset.UtcNow < _nextAutomaticRestartAt) return;
            _missingHealthChecks += 1;
            if (_missingHealthChecks < 3) return;

            _missingHealthChecks = 0;
            try
            {
                SetBusy(true);
                AppendLog("Bridge 连续三次未响应，正在自动恢复...");
                var recovered = await _manager.StartAsync(port);
                ApplyStatus(recovered);
                AppendLog("Bridge 已自动恢复，手机授权保持不变。");
            }
            catch (Exception error)
            {
                _nextAutomaticRestartAt = DateTimeOffset.UtcNow.AddSeconds(15);
                AppendLog($"Bridge 自动恢复失败，15 秒后重试：{error.Message}");
                ApplyStatus(null);
            }
            finally
            {
                SetBusy(false);
            }
        }
        finally
        {
            _statusCheckInProgress = false;
        }
    }

    private void ApplyStatus(LocalBridgeStatus? status)
    {
        _status = status;
        var running = status is not null;
        OverallDot.Fill = new SolidColorBrush((Color)ColorConverter.ConvertFromString(
            running && status!.Ipc == "connected" ? "#19A974" : running ? "#E09F3E" : "#9AA3A0"));
        OverallStatusText.Text = running
            ? status!.Ipc == "connected"
                ? status.Bridge.DesktopSandboxSetup == "failed"
                    ? "桌面已连接，Windows 设置未完成"
                    : "运行正常"
                : "Bridge 在线，桌面连接尚未就绪"
            : "Bridge 未运行";
        BridgeStatusText.Text = running ? $"运行中  PID {status!.Bridge.Pid}" : "未运行";
        IpcStatusText.Text = status?.Bridge.DesktopTransport == "app-server"
            ? "已连接 · App Server"
            : running ? IpcLabel(status!.Ipc) : "--";
        DesktopVersionText.Text = status?.Bridge.DesktopVersion ?? "--";
        DesktopIssueText.Text = _manager.DesktopSetupIssue ?? "";
        DesktopIssueText.Visibility = _manager.DesktopSetupIssue is null ? Visibility.Collapsed : Visibility.Visible;
        DeviceCountText.Text = running ? $"{status!.Devices.Count} 台" : "--";
        _devices.Clear();
        foreach (var device in status?.Devices ?? []) _devices.Add(device);
        DeviceExpander.IsEnabled = _devices.Count > 0;
        if (_devices.Count == 0) DeviceExpander.IsExpanded = false;
        PairingCodeText.Text = status?.Pairing.Code ?? "------";
        ListenIpText.Text = status?.Bridge.Host ?? "0.0.0.0";
        FooterText.Text = running
            ? $"监听 {status!.Bridge.Host}:{status.Bridge.Port} · Codex CLI {status.Bridge.RuntimeVersion ?? "--"}"
            : "Bridge 未运行";

        _addresses.Clear();
        foreach (var address in status?.Bridge.Addresses ?? []) _addresses.Add(address);
        NoAddressText.Visibility = _addresses.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        StartButton.IsEnabled = !running && !_busy;
        StopButton.IsEnabled = running && !_busy;
        RestartButton.IsEnabled = running && !_busy;
        PortTextBox.IsEnabled = !running && !_busy;
        PhoneButton.IsEnabled = status?.Bridge.WebPort == 18766 && !_enablingPhone;
        if (status?.Bridge.WebPort != 18766) PhonePanel.Visibility = Visibility.Collapsed;
        UpdateCountdown();
    }

    private void UpdateCountdown()
    {
        if (_status is null)
        {
            PairingExpiryText.Text = "启动后显示";
            return;
        }
        var remaining = DateTimeOffset.FromUnixTimeMilliseconds(_status.Pairing.ExpiresAt) - DateTimeOffset.Now;
        PairingExpiryText.Text = remaining > TimeSpan.Zero
            ? $"{remaining.Minutes:00}:{remaining.Seconds:00} 后过期"
            : "已过期，请换一个配对码";
    }

    private async Task RunOperationAsync(Func<Task<LocalBridgeStatus>> operation)
    {
        if (_busy) return;
        try
        {
            SetBusy(true);
            var status = await operation();
            ApplyStatus(status);
        }
        catch (Exception error)
        {
            AppendLog(error.Message);
            MessageBox.Show(this, error.Message, "Codex Remote", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            SetBusy(false);
            await RefreshStatusAsync();
        }
    }

    private void SetBusy(bool busy)
    {
        _busy = busy;
        AutoConnectDesktopCheckBox.IsEnabled = !busy;
        RepairButton.IsEnabled = !busy;
        StartButton.IsEnabled = !busy && _status is null;
        StopButton.IsEnabled = !busy && _status is not null;
        RestartButton.IsEnabled = !busy && _status is not null;
        PortTextBox.IsEnabled = !busy && _status is null;
        if (busy) OverallStatusText.Text = "正在处理";
    }

    private async void Start_Click(object sender, RoutedEventArgs e)
    {
        SavePort();
        _restartWhenMissing = true;
        await RunOperationAsync(() => _manager.StartAsync(CurrentPort));
    }

    private async void Stop_Click(object sender, RoutedEventArgs e)
    {
        if (_busy) return;
        _restartWhenMissing = false;
        try
        {
            SetBusy(true);
            await _manager.StopAsync(CurrentPort);
            ApplyStatus(null);
        }
        catch (Exception error)
        {
            MessageBox.Show(this, error.Message, "Codex Remote", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally { SetBusy(false); }
    }

    private async void Restart_Click(object sender, RoutedEventArgs e)
    {
        if (_busy) return;
        _restartWhenMissing = true;
        try
        {
            SetBusy(true);
            await _manager.StopAsync(CurrentPort);
            var status = await _manager.StartAsync(CurrentPort);
            ApplyStatus(status);
        }
        catch (Exception error)
        {
            AppendLog(error.Message);
            MessageBox.Show(this, error.Message, "Codex Remote", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally { SetBusy(false); }
    }

    private async void RotatePairing_Click(object sender, RoutedEventArgs e)
    {
        if (_status is null) return;
        try
        {
            var pairing = await _client.RotatePairingAsync(CurrentPort);
            _status = _status with { Pairing = pairing };
            PairingCodeText.Text = pairing.Code;
            UpdateCountdown();
            AppendLog("已生成新的临时配对码，现有手机授权没有变化。");
        }
        catch (Exception error)
        {
            MessageBox.Show(this, error.Message, "Codex Remote", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
    }

    private void CopyPairing_Click(object sender, RoutedEventArgs e)
    {
        if (_status is null) return;
        if (TryCopyToClipboard(_status.Pairing.Code)) FooterText.Text = "配对码已复制";
    }

    private bool _enablingPhone;

    private async void Phone_Click(object sender, RoutedEventArgs e)
    {
        _enablingPhone = true;
        PhoneButton.IsEnabled = false;
        PhonePanel.Visibility = Visibility.Collapsed;
        try
        {
            var url = await PhoneWeb.EnableAsync();
            if (_status?.Bridge.WebPort != 18766) return;
            PhoneUrl.Text = url;
            CopyPhoneUrl.Tag = url;
            PhoneQr.Source = PhoneWeb.Qr(url);
            PhonePanel.Visibility = Visibility.Visible;
            PhonePanel.BringIntoView();
        }
        catch (Exception error)
        {
            MessageBox.Show(this, error.Message, "iPhone 连接", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            _enablingPhone = false;
            PhoneButton.IsEnabled = _status?.Bridge.WebPort == 18766;
        }
    }

    private void CopyAddress_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: string url })
        {
            if (TryCopyToClipboard(url)) FooterText.Text = $"已复制 {url}";
        }
    }

    private bool TryCopyToClipboard(string text)
    {
        for (var attempt = 0; attempt < 5; attempt += 1)
        {
            try
            {
                Clipboard.SetText(text);
                return true;
            }
            catch (COMException) when (attempt < 4)
            {
                Thread.Sleep(20 * (attempt + 1));
            }
            catch (COMException)
            {
                break;
            }
        }
        FooterText.Text = "剪贴板正被其他程序占用，请稍后重试";
        AppendLog("复制失败：Windows 剪贴板正被其他程序占用。");
        return false;
    }

    private async void RevokeDevice_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not Button { Tag: DeviceInfo device } || _busy) return;
        var confirmed = MessageBox.Show(this,
            $"确定删除“{device.Name}”的授权吗？\n\n该设备会立即断开，下次连接需要重新输入配对码。其他设备不受影响。",
            "删除授权设备", MessageBoxButton.YesNo, MessageBoxImage.Warning,
            MessageBoxResult.No);
        if (confirmed != MessageBoxResult.Yes) return;

        try
        {
            SetBusy(true);
            await _client.RevokeDeviceAsync(CurrentPort, device.DeviceId);
            AppendLog($"已删除授权设备：{device.Name}");
        }
        catch (Exception error)
        {
            MessageBox.Show(this, error.Message, "Codex Remote",
                MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            SetBusy(false);
            await RefreshStatusAsync();
        }
    }

    private async void OpenCodex_Click(object sender, RoutedEventArgs e) => await OpenRemoteDesktopAsync();

    private bool ConfirmDirectCli() => MessageBox.Show(this,
        "检测到用户级 CODEX_CLI_PATH 直接指向当前商店版官方 CLI，远控无法随桌面启动。\n\n" +
        "是否在本机备份该设置并改用远控启动器？取消勾选自动连接时将恢复原设置。若旧版已移除，则使用系统默认方式。\n\n" +
        "选择“否”可保留现有配置。",
        "Codex Remote · 恢复自动连接", MessageBoxButton.YesNo, MessageBoxImage.Question,
        MessageBoxResult.No) == MessageBoxResult.Yes;

    private async void RepairDesktop_Click(object sender, RoutedEventArgs e)
    {
        if (_busy) return;
        try
        {
            SetBusy(true);
            var status = await _client.GetStatusAsync(CurrentPort);
            string result;
            if (!_settings.AutoConnectDesktop)
                result = "自动连接已关闭。若需从原图标接入，请先勾选“从 Codex 原图标启动时自动连接”。";
            else if (status?.Ipc == "connected" && _manager.DesktopSetupIssue is null && OrdinaryDesktop.IsEnabled)
                result = "Bridge 和桌面已连接。若手机仍无法连接，请检查手机网络、连接地址及授权。";
            else
            {
                await _manager.ConfigureDesktopLaunchAsync(true, confirmDirect: ConfirmDirectCli);
                result = "已检查自动连接配置。" + (status is null ? "请启动 Bridge。" : "") +
                    (BridgeManager.IsCodexDesktopRunning()
                        ? "请等任务结束后完全退出 Codex Desktop，再从原图标打开。"
                        : "请从原图标打开 Codex Desktop。") +
                    "\n若仍提示无法加载组织设置，请检查官方桌面更新、登录状态和网络。";
            }
            MessageBox.Show(this, result, "Codex Remote · 诊断与修复");
        }
        catch (OperationCanceledException) { AppendLog("已取消修复，保留原配置。"); }
        catch (Exception error)
        {
            MessageBox.Show(this, error.Message, "Codex Remote · 诊断与修复", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally { SetBusy(false); await RefreshStatusAsync(); }
    }

    private async Task OpenRemoteDesktopAsync()
    {
        if (_busy) return;
        try
        {
            SetBusy(true);
            _restartWhenMissing = true;
            ApplyStatus(await _manager.OpenRemoteDesktopAsync(CurrentPort));
        }
        catch (Exception error)
        {
            AppendLog($"管理器打开 Codex Desktop 失败：{error.Message}");
            MessageBox.Show(this, error.Message, "Codex Remote · 打开 Codex Desktop");
        }
        finally { SetBusy(false); await RefreshStatusAsync(); }
    }

    private async void CheckUpdate_Click(object sender, RoutedEventArgs e) =>
        await CheckForUpdatesAsync(interactive: true);

    private async Task CheckForUpdatesAsync(bool interactive)
    {
        if (_checkingUpdate) return;
        _checkingUpdate = true;
        CheckUpdateButton.IsEnabled = false;
        UpdateStatusText.Text = "正在检查 GitHub 最新版本...";
        try
        {
            _availableUpdate = await _updateService.CheckAsync(CurrentVersion);
            DownloadUpdateButton.Content = "一键更新";
            ManualUpdateLink.Visibility = Visibility.Collapsed;
            _downloadedUpdatePath = null;
            OpenUpdateButton.Visibility = Visibility.Collapsed;
            if (_availableUpdate is null)
            {
                DownloadUpdateButton.Visibility = Visibility.Collapsed;
                UpdateStatusText.Text = $"当前已是最新版本 v{CurrentVersion.ToString(3)}";
                if (interactive)
                    MessageBox.Show(this, "当前已经是最新版本。", "软件更新",
                        MessageBoxButton.OK, MessageBoxImage.Information);
                return;
            }
            DownloadUpdateButton.Visibility = Visibility.Visible;
            DownloadUpdateButton.IsEnabled = true;
            UpdateStatusText.Text = $"发现 v{_availableUpdate.Version} · 更新时管理器会自动重启，手机将短暂断开";
        }
        catch (Exception error)
        {
            UpdateStatusText.Text = "暂时无法检查更新";
            ManualUpdateLink.Visibility = Visibility.Visible;
            AppendLog($"检查更新失败：{error.Message}");
            if (interactive)
                MessageBox.Show(this, error.Message, "软件更新",
                    MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            _checkingUpdate = false;
            CheckUpdateButton.IsEnabled = true;
        }
    }

    private async void DownloadUpdate_Click(object sender, RoutedEventArgs e)
    {
        var update = _availableUpdate;
        if (update is null || _checkingUpdate || _busy) return;
        _checkingUpdate = true;
        _installing = true;
        SetBusy(true);
        var downloading = !File.Exists(_downloadedUpdatePath);
        var stopped = false;
        string? work = null;
        DownloadUpdateButton.IsEnabled = false;
        CheckUpdateButton.IsEnabled = false;
        UpdateProgressBar.Value = 0;
        UpdateProgressBar.Visibility = Visibility.Visible;
        try
        {
            var progress = new Progress<int>(value =>
            {
                if (!downloading) return;
                UpdateProgressBar.Value = value;
                UpdateStatusText.Text = $"正在下载 v{update.Version} · {value}%";
            });
            UpdateInstaller.CheckInstallation();
            UpdateInstaller.ValidateRelease(update, CurrentVersion);
            if (downloading)
            {
                UpdateStatusText.Text = $"正在下载 v{update.Version}…";
                _downloadedUpdatePath = await _updateService.DownloadAsync(update, progress);
            }
            downloading = false;
            ManualUpdateLink.Visibility = Visibility.Collapsed;
            UpdateProgressBar.IsIndeterminate = true;
            UpdateStatusText.Text = "正在校验、解压并检查新版管理器…";
            work = await Task.Run(() => UpdateInstaller.Prepare(
                AppContext.BaseDirectory, _downloadedUpdatePath!, update, CurrentVersion));
            UpdateStatusText.Text = "正在确认手机队列，随后将自动重启管理器…";
            stopped = await _manager.StopForUpdateAsync(_settings.Port);
            await Task.Run(() => UpdateInstaller.HandOff(work, stopped));
            work = null; // The helper now owns the staging directory.
            _installing = false;
            ExitApplication();
        }
        catch (Exception error)
        {
            if (work is not null) await Task.Run(() => UpdateInstaller.Clean(work));
            if (stopped)
            {
                try { ApplyStatus(await _manager.StartAsync(_settings.Port)); }
                catch (Exception restart) { AppendLog($"恢复 Bridge 失败：{restart.Message}"); }
            }
            if (error is InvalidDataException) _downloadedUpdatePath = null;
            var saved = File.Exists(_downloadedUpdatePath);
            UpdateStatusText.Text = saved ? "安装暂停，已保留下载的更新包。" : "更新失败，可重试。";
            ManualUpdateLink.Visibility = Visibility.Visible;
            OpenUpdateButton.Visibility = saved ? Visibility.Visible : Visibility.Collapsed;
            AppendLog($"更新失败 v{update.Version} · {error.GetType().Name} 0x{error.HResult:X8}");
            DownloadUpdateButton.Content = saved ? "继续安装" : "一键更新";
            DownloadUpdateButton.IsEnabled = true;
            MessageBox.Show(this, error.Message, "软件更新",
                MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            downloading = false;
            _checkingUpdate = false;
            _installing = false;
            SetBusy(false);
            UpdateProgressBar.IsIndeterminate = false;
            UpdateProgressBar.Visibility = Visibility.Collapsed;
            CheckUpdateButton.IsEnabled = true;
        }
    }

    private void OpenUpdate_Click(object sender, RoutedEventArgs e)
    {
        if (_downloadedUpdatePath is not { } path || !File.Exists(path)) return;
        Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{path}\"")
        {
            UseShellExecute = true,
        });
    }

    private void Link_RequestNavigate(object sender, RequestNavigateEventArgs e)
    {
        try
        {
            Process.Start(new ProcessStartInfo(e.Uri.AbsoluteUri) { UseShellExecute = true });
        }
        catch (Exception error)
        {
            AppendLog($"打开链接失败：{error.Message}");
            MessageBox.Show(this, "无法打开系统默认应用。", "Codex Remote",
                MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        e.Handled = true;
    }

    private void Autostart_Changed(object sender, RoutedEventArgs e)
    {
        if (_initializing) return;
        try { AutostartService.SetEnabled(AutostartCheckBox.IsChecked == true); }
        catch (Exception error)
        {
            MessageBox.Show(this, error.Message, "Codex Remote", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
    }

    private void ChatGptAutostart_Changed(object sender, RoutedEventArgs e)
    {
        if (_initializing) return;
        var enabled = ChatGptAutostartCheckBox.IsChecked == true;
        try { AutostartService.SetChatGptEnabled(enabled); }
        catch (Exception error)
        {
            _initializing = true;
            try { ChatGptAutostartCheckBox.IsChecked = !enabled; }
            finally { _initializing = false; }
            MessageBox.Show(this, error.Message, "ChatGPT 自动启动", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
    }

    private void CloseToTray_Changed(object sender, RoutedEventArgs e)
    {
        if (_initializing) return;
        _settings = _settings with { CloseToTray = CloseToTrayCheckBox.IsChecked == true };
        _settingsStore.Save(_settings);
    }

    private async void AutoConnectDesktop_Changed(object sender, RoutedEventArgs e)
    {
        if (_initializing || _busy) return;
        try
        {
            SetBusy(true);
            var settings = _settings with { AutoConnectDesktop = AutoConnectDesktopCheckBox.IsChecked == true };
            await _manager.ConfigureDesktopLaunchAsync(settings.AutoConnectDesktop, confirmDirect: ConfirmDirectCli);
            _settingsStore.Save(settings);
            _settings = settings;
        }
        catch (OperationCanceledException) { AutoConnectDesktopCheckBox.IsChecked = _settings.AutoConnectDesktop; }
        catch (Exception error)
        {
            AutoConnectDesktopCheckBox.IsChecked = _settings.AutoConnectDesktop;
            MessageBox.Show(this, error.Message, "Codex Remote", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally { SetBusy(false); }
    }

    private void SavePort()
    {
        _settings = _settings with { Port = CurrentPort };
        _settingsStore.Save(_settings);
    }

    private Forms.NotifyIcon CreateTrayIcon()
    {
        var menu = new Forms.ContextMenuStrip();
        menu.Items.Add("打开管理器", null, (_, _) => Dispatcher.Invoke(ShowFromTray));
        menu.Items.Add("启动 Bridge", null, async (_, _) => await Dispatcher.InvokeAsync(
            async () =>
            {
                _restartWhenMissing = true;
                await RunOperationAsync(() => _manager.StartAsync(CurrentPort));
            }));
        menu.Items.Add("停止 Bridge", null, (_, _) => Dispatcher.Invoke(
            () => Stop_Click(this, new RoutedEventArgs())));
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("退出管理器", null, (_, _) => Dispatcher.Invoke(ExitApplication));
        var icon = new Forms.NotifyIcon
        {
            Text = "Codex Remote 管理器",
            Icon = Environment.ProcessPath is { } executable
                ? System.Drawing.Icon.ExtractAssociatedIcon(executable)
                    ?? System.Drawing.SystemIcons.Application
                : System.Drawing.SystemIcons.Application,
            Visible = true,
            ContextMenuStrip = menu,
        };
        icon.DoubleClick += (_, _) => Dispatcher.Invoke(ShowFromTray);
        return icon;
    }

    private void Window_Closing(object? sender, CancelEventArgs e)
    {
        if (_installing) { e.Cancel = true; HideToTray(showNotice: false); return; }
        if (_allowExit) return;
        if (CloseToTrayCheckBox.IsChecked == true)
        {
            e.Cancel = true;
            HideToTray(showNotice: true);
        }
    }

    private void HideToTray(bool showNotice)
    {
        Hide();
        if (showNotice)
            _trayIcon.ShowBalloonTip(2500, "Codex Remote 仍在运行",
                "手机连接不会中断。双击托盘图标可重新打开。", Forms.ToolTipIcon.Info);
    }

    private void ShowFromTray()
    {
        Show();
        WindowState = WindowState.Normal;
        Activate();
    }

    private void ExitApplication()
    {
        if (_installing) { ShowFromTray(); return; }
        _allowExit = true;
        _trayIcon.Visible = false;
        Close();
    }

    private void AppendLog(string message)
    {
        Dispatcher.Invoke(() =>
        {
            LogTextBox.AppendText(message + Environment.NewLine);
            LogTextBox.ScrollToEnd();
            try
            {
                var directory = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    "CodexDesktopRemote");
                Directory.CreateDirectory(directory);
                File.AppendAllText(Path.Combine(directory, "manager.log"),
                    message + Environment.NewLine);
            }
            catch
            {
                // The in-window log remains available if the optional file log cannot be written.
            }
        });
    }

    protected override void OnClosed(EventArgs e)
    {
        _pollTimer.Stop();
        _countdownTimer.Stop();
        _trayIcon.Dispose();
        _manager.Dispose();
        _client.Dispose();
        _updateService.Dispose();
        base.OnClosed(e);
    }

    internal void RunDeviceListSmokeTest()
    {
        if (ChatGptAutostartCheckBox.IsChecked != AutostartService.IsChatGptEnabled())
            throw new InvalidOperationException("chatgpt-autostart-state-mismatch");
        // Verify both directions without changing the user's actual login items.
        var scratch = $@"Software\CodexDesktopRemote\StartupTest-{Guid.NewGuid():N}";
        using (var testKey = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(scratch, true))
        {
            try
            {
                testKey.SetValue("CodexDesktopRemoteManager", "unchanged");
                VerifyDesktopRepair(testKey);
                AutostartService.SetChatGptEnabled(testKey, true);
                var loginCommand = testKey.GetValue("CodexRemoteOpenChatGPT") as string;
                if (loginCommand == null || !loginCommand.EndsWith(@"explorer.exe"" shell:AppsFolder\OpenAI.Codex_2p2nqsd0c76g0!App", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("chatgpt-autostart-command-mismatch");
                AutostartService.SetChatGptEnabled(testKey, false);
                if (testKey.GetValue("CodexRemoteOpenChatGPT") != null ||
                    testKey.GetValue("CodexDesktopRemoteManager") as string != "unchanged")
                    throw new InvalidOperationException("chatgpt-autostart-disable-failed");
            }
            finally { Microsoft.Win32.Registry.CurrentUser.DeleteSubKey(scratch); }
        }
        if (!ManagerVersionText.Text.StartsWith("v", StringComparison.Ordinal))
            throw new InvalidOperationException("manager-version-label-missing");
        if (!BridgeManager.RequiresBridgeRestart(null, VersionLabel) ||
            BridgeManager.RequiresBridgeRestart(VersionLabel, VersionLabel))
            throw new InvalidOperationException("bridge-build-comparison-smoke-failed");
        if (!GitHubUpdateService.IsNewerVersion(new Version(0, 5, 3), "v0.5.4") ||
            GitHubUpdateService.IsNewerVersion(new Version(0, 5, 4), "v0.5.4"))
            throw new InvalidOperationException("windows-update-version-comparison-smoke-failed");
        var updateAsset = GitHubUpdateService.SelectWindowsAsset([
            new GitHubReleaseAsset("CodexRemote-Android-v0.5.4-debug.apk", "https://example.invalid/android", 1),
            new GitHubReleaseAsset("CodexRemote-Windows-x64-v0.5.4.zip", "https://example.invalid/windows", 2),
        ]);
        if (updateAsset?.Name != "CodexRemote-Windows-x64-v0.5.4.zip")
            throw new InvalidOperationException("windows-update-asset-selection-smoke-failed");
        if (PhoneWeb.Qr("https://example.ts.net:10443/").PixelWidth < 100)
            throw new InvalidOperationException("phone-qr-smoke-failed");
        var command = PhoneWeb.TailscaleStartInfo("tailscale.exe", "status", "--json");
        var sample = "{\"DisplayName\":\"测试\"\n}"u8;
        var decoded = command.StandardOutputEncoding?.GetString(sample) ?? "{}";
        using var parsed = System.Text.Json.JsonDocument.Parse(decoded);
        if (parsed.RootElement.GetProperty("DisplayName").GetString() != "测试")
            throw new InvalidOperationException("phone-utf8-smoke-failed");
        var device = new DeviceInfo(
            "smoke-device", "Smoke Android", "android", DateTimeOffset.Now.ToUnixTimeMilliseconds());
        var run = new System.Windows.Documents.Run { DataContext = device };
        run.SetBinding(System.Windows.Documents.Run.TextProperty,
            new System.Windows.Data.Binding(nameof(DeviceInfo.KindLabel)) {
                Mode = System.Windows.Data.BindingMode.OneWay,
            });
        run.GetBindingExpression(System.Windows.Documents.Run.TextProperty)?.UpdateTarget();
        if (run.Text != "Android") throw new InvalidOperationException("device-binding-smoke-failed");
        _devices.Add(device);
        DeviceExpander.IsEnabled = true;
        DeviceExpander.IsExpanded = true;
        Show();
        Dispatcher.Invoke(System.Windows.Threading.DispatcherPriority.ApplicationIdle, () => { });
    }

    private static void VerifyDesktopRepair(Microsoft.Win32.RegistryKey testKey)
    {
        const string official = @"C:\WindowsApps\OpenAI.Codex_test\app\resources\codex.exe";
        const string id = "a628d4cf-df63-4adb-ab6a-14f4de4c6909";
        var message = LocalBridgeClient.DesktopError(503,
            """{"error":"desktop-launch-denied","requestId":"a628d4cf-df63-4adb-ab6a-14f4de4c6909"}"""u8.ToArray());
        if (!message.Contains(id) || !message.Contains("拒绝启动") ||
            LocalBridgeClient.DesktopError(400, """{"error":"private","requestId":"private"}"""u8.ToArray()).Contains("private") ||
            !LocalBridgeClient.DesktopError(500, "not json"u8.ToArray()).Contains("HTTP 500"))
            throw new InvalidOperationException("desktop-error-display-failed");
        if (OrdinaryDesktop.NeedsConfirmation(OrdinaryDesktop.ReadUser(testKey), null, official))
            throw new InvalidOperationException("empty-cli-misclassified");
        testKey.SetValue("CODEX_CLI_PATH", official, Microsoft.Win32.RegistryValueKind.ExpandString);
        var direct = OrdinaryDesktop.ReadUser(testKey);
        if (!OrdinaryDesktop.NeedsConfirmation(direct, null, official) ||
            direct.Kind != Microsoft.Win32.RegistryValueKind.ExpandString)
            throw new InvalidOperationException("direct-cli-misclassified");
        foreach (var (user, machine) in new[] { (official, "machine"), ("another.exe", ""), (official + ".old", "") })
        {
            try { OrdinaryDesktop.NeedsConfirmation(new(user), machine, official); }
            catch (InvalidOperationException) { continue; }
            throw new InvalidOperationException("unrelated-cli-accepted");
        }
        var helper = Path.Combine(Path.GetDirectoryName(OrdinaryDesktop.EndpointFile)!,
            new string('A', 64), "CodexRemoteDesktop.exe");
        testKey.SetValue("CODEX_CLI_PATH", Environment.ProcessPath!, Microsoft.Win32.RegistryValueKind.ExpandString);
        var previous = OrdinaryDesktop.ReadUser(testKey);
        OrdinaryDesktop.Register(testKey, testKey, previous, helper);
        if (!OrdinaryDesktop.Restore(testKey, testKey) || OrdinaryDesktop.ReadUser(testKey) != previous)
            throw new InvalidOperationException("cli-restore-failed");
        testKey.SetValue("CODEX_CLI_PATH", "changed");
        try { OrdinaryDesktop.Register(testKey, testKey, previous, helper); }
        catch (InvalidOperationException) when (OrdinaryDesktop.ReadUser(testKey).Path == "changed") { return; }
        throw new InvalidOperationException("concurrent-cli-change-overwritten");
    }

    internal void CloseForSmokeTest()
    {
        _allowExit = true;
        Close();
    }

    private static string IpcLabel(string status) => status switch
    {
        "connected" => "已连接",
        "connecting" => "正在连接",
        "disconnected" => "未连接 · 自动重试",
        _ => status,
    };

    private static string BuildVersionLabel()
    {
        var assembly = typeof(MainWindow).Assembly;
        var informational = assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()
            ?.InformationalVersion;
        var fallback = assembly.GetName().Version?.ToString(3) ?? "0.0.0";
        var value = string.IsNullOrWhiteSpace(informational) ? fallback : informational;
        var parts = value.Split('+', 2, StringSplitOptions.TrimEntries);
        if (parts.Length < 2 || string.IsNullOrWhiteSpace(parts[1])) return $"v{parts[0]}";
        var revision = parts[1].Length > 7 ? parts[1][..7] : parts[1];
        return $"v{parts[0]} · {revision}";
    }

    private static Version BuildVersion() =>
        typeof(MainWindow).Assembly.GetName().Version ?? new Version(0, 0, 0);
}

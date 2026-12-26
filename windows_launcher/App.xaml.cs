using System.Threading;
using System.Windows;
using MessageBox = System.Windows.MessageBox;

namespace CodexRemoteManager;

public partial class App : System.Windows.Application
{
    private Mutex? _singleInstance;
    private bool _ownsSingleInstance;

    protected override async void OnStartup(StartupEventArgs e)
    {
        if (e.Args is ["--apply-update", var parent, var state] && int.TryParse(parent, out var pid))
        {
            try { UpdateInstaller.RunHelper(pid, state == "running"); Shutdown(0); }
            catch (Exception error)
            {
                MessageBox.Show(error.Message, "Codex Remote · 更新", MessageBoxButton.OK, MessageBoxImage.Warning);
                Shutdown(1);
            }
            return;
        }
        var smokeDeviceList = e.Args.Contains("--smoke-device-list", StringComparer.OrdinalIgnoreCase);
        var openCodex = !smokeDeviceList && e.Args.Contains("--open-codex", StringComparer.OrdinalIgnoreCase);
        var mutexName = smokeDeviceList
            ? $"CodexDesktopRemoteManager.Smoke.{Environment.ProcessId}"
            : "CodexDesktopRemoteManager.SingleInstance";
        _singleInstance = new Mutex(true, mutexName, out var createdNew);
        _ownsSingleInstance = createdNew;
        if (!createdNew)
        {
            if (openCodex)
            {
                try
                {
                    using var client = new LocalBridgeClient();
                    var port = new LauncherSettingsStore().Load().Port;
                    using var manager = new BridgeManager(client, "");
                    await manager.OpenRemoteDesktopAsync(port, allowBridgeStart: false);
                    Shutdown(0);
                }
                catch (Exception error)
                {
                    MessageBox.Show(error.Message, "Codex Remote", MessageBoxButton.OK, MessageBoxImage.Warning);
                    Shutdown(1);
                }
                return;
            }
            MessageBox.Show("Codex Remote 管理器已经在运行。请查看任务栏右下角的托盘图标。",
                "Codex Remote", MessageBoxButton.OK, MessageBoxImage.Information);
            Shutdown();
            return;
        }

        base.OnStartup(e);
        bool? resumeBridge = null;
        if (e.Args is ["--updated" or "--update-rolled-back", var work, var previous])
        {
            resumeBridge = previous == "running";
            _ = UpdateInstaller.RemoveHelperAsync(work);
        }
        var window = new MainWindow(smokeDeviceList, openCodex, resumeBridge);
        if (smokeDeviceList)
        {
            try
            {
                window.RunDeviceListSmokeTest();
                window.CloseForSmokeTest();
                Shutdown(0);
            }
            catch
            {
                window.CloseForSmokeTest();
                Environment.ExitCode = 1;
                Shutdown(1);
            }
            return;
        }

        MainWindow = window;
        window.Show();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        if (_ownsSingleInstance) _singleInstance?.ReleaseMutex();
        _singleInstance?.Dispose();
        base.OnExit(e);
    }
}

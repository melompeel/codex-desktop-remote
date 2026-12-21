using Microsoft.Win32;
using System.IO;

namespace CodexRemoteManager;

public static class AutostartService
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string ValueName = "CodexDesktopRemoteManager";
    private const string ChatGptValueName = "CodexRemoteOpenChatGPT";
    internal const string ChatGptTarget = @"shell:AppsFolder\OpenAI.Codex_2p2nqsd0c76g0!App";

    public static bool IsChatGptEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey);
        return key?.GetValue(ChatGptValueName) is string;
    }

    public static void SetChatGptEnabled(bool enabled)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey, true);
        SetChatGptEnabled(key, enabled);
    }

    internal static void SetChatGptEnabled(RegistryKey key, bool enabled)
    {
        var explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
        if (enabled) key.SetValue(ChatGptValueName, $"\"{explorer}\" {ChatGptTarget}");
        else key.DeleteValue(ChatGptValueName, false);
    }

    public static bool IsEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey);
        return key?.GetValue(ValueName) is string;
    }

    public static void SetEnabled(bool enabled)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey, true);
        if (enabled)
        {
            var executable = Environment.ProcessPath
                ?? throw new InvalidOperationException("无法定位当前程序路径。");
            key.SetValue(ValueName, $"\"{executable}\" --minimized");
        }
        else
        {
            key.DeleteValue(ValueName, false);
        }
    }
}

using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Windows.Media.Imaging;
using QRCoder;

namespace CodexRemoteManager;

internal static class PhoneWeb
{
    private const string Port = "10443";
    private const string Target = "http://127.0.0.1:18766";

    internal static async Task<string> EnableAsync()
    {
        using var status = JsonDocument.Parse(await RunAsync("status", "--json", "--peers=false"));
        var root = status.RootElement;
        if (root.GetProperty("BackendState").GetString() != "Running")
            throw new InvalidOperationException("请先在电脑上连接 Tailscale。");
        var name = root.GetProperty("Self").GetProperty("DNSName").GetString()?.TrimEnd('.');
        if (string.IsNullOrEmpty(name) || !name.EndsWith(".ts.net", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("请先在 Tailscale 中启用 MagicDNS。");

        var host = $"{name}:{Port}";
        if (!await IsConfiguredAsync(host))
        {
            await RunAsync("serve", "--bg", "--https=" + Port, Target);
            if (!await IsConfiguredAsync(host))
                throw new InvalidOperationException("未找到私有 HTTPS 转发，请检查 Tailscale Serve。");
        }
        return $"https://{host}/";
    }

    private static async Task<bool> IsConfiguredAsync(string host)
    {
        using var config = JsonDocument.Parse(await RunAsync("serve", "status", "--json"));
        return CheckConfig(config.RootElement, host);
    }

    internal static bool CheckConfig(JsonElement root, string host)
    {
        if (root.TryGetProperty("AllowFunnel", out var funnel)
            && funnel.TryGetProperty(host, out var enabled) && enabled.GetBoolean())
            throw new InvalidOperationException("此端口已启用公网 Funnel，无法用作私有入口。");
        if (!root.TryGetProperty("TCP", out var tcp) || !tcp.TryGetProperty(Port, out var entry))
            return false;
        if (entry.TryGetProperty("HTTPS", out var https) && https.GetBoolean()
            && root.TryGetProperty("Web", out var web) && web.TryGetProperty(host, out var site)
            && site.TryGetProperty("Handlers", out var handlers) && handlers.EnumerateObject().Count() == 1
            && handlers.TryGetProperty("/", out var handler)
            && handler.TryGetProperty("Proxy", out var proxy) && proxy.GetString()?.TrimEnd('/') == Target)
            return true;
        throw new InvalidOperationException("Tailscale 端口 10443 已有其他服务，未覆盖原配置。");
    }

    internal static ProcessStartInfo TailscaleStartInfo(string exe, params string[] args)
    {
        var info = new ProcessStartInfo(exe) {
            UseShellExecute = false, CreateNoWindow = true,
            // Tailscale emits UTF-8 even when a Windows GUI process defaults to GBK.
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
            RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true
        };
        foreach (var arg in args) info.ArgumentList.Add(arg);
        return info;
    }

    private static async Task<string> RunAsync(params string[] args)
    {
        var exe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale", "tailscale.exe");
        if (!File.Exists(exe)) throw new InvalidOperationException("请在电脑上安装并登录 Tailscale。");
        using var process = Process.Start(TailscaleStartInfo(exe, args)) ?? throw new InvalidOperationException("无法运行 Tailscale。");
        process.StandardInput.Close();
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        try { await process.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException)
        {
            if (!process.HasExited) process.Kill();
            throw new InvalidOperationException("请在 Tailscale 管理页启用 HTTPS 和 Serve 后重试。");
        }
        if (process.ExitCode != 0)
            throw new InvalidOperationException("Tailscale 操作失败，请检查 HTTPS 和 Serve 权限。\n" + await error);
        return await output;
    }

    internal static BitmapImage Qr(string address)
    {
        using var code = QRCodeGenerator.GenerateQrCode(address, QRCodeGenerator.ECCLevel.M);
        using var png = new PngByteQRCode(code);
        using var stream = new MemoryStream(png.GetGraphic(8));
        var image = new BitmapImage();
        image.BeginInit();
        image.CacheOption = BitmapCacheOption.OnLoad;
        image.StreamSource = stream;
        image.EndInit();
        image.Freeze();
        return image;
    }
}

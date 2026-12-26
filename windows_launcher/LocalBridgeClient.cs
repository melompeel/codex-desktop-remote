using System.Net;
using System.IO;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json;

namespace CodexRemoteManager;

public sealed class LocalBridgeClient : IDisposable
{
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(8) };
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public async Task<LocalBridgeStatus?> GetStatusAsync(int port, CancellationToken cancellationToken = default)
    {
        try
        {
            return await _http.GetFromJsonAsync<LocalBridgeStatus>(
                $"http://127.0.0.1:{port}/v1/local/status", JsonOptions, cancellationToken);
        }
        catch (Exception error) when (error is HttpRequestException or TaskCanceledException or JsonException)
        {
            return null;
        }
    }

    public async Task<PairingInfo> RotatePairingAsync(int port, CancellationToken cancellationToken = default)
    {
        using var response = await _http.PostAsync(
            $"http://127.0.0.1:{port}/v1/local/pairing/rotate", null, cancellationToken);
        response.EnsureSuccessStatusCode();
        var payload = await response.Content.ReadFromJsonAsync<RotatePairingResponse>(JsonOptions, cancellationToken);
        return payload?.Pairing ?? throw new InvalidOperationException("Bridge 没有返回新的配对码。");
    }

    public async Task StopForUpdateAsync(int port, int pid)
    {
        using var response = await _http.PostAsJsonAsync(
            $"http://127.0.0.1:{port}/v1/local/shutdown-for-update", new { pid });
        if (response.StatusCode == HttpStatusCode.Conflict)
            throw new InvalidOperationException("手机还有排队或发送中的消息，或 Bridge 已切换。请处理完队列后再点「继续安装」。");
        if (response.StatusCode != HttpStatusCode.Accepted)
            throw new InvalidOperationException("无法确认 Bridge 队列安全，已暂停更新。请先处理排队消息，再停止 Bridge。");
    }

    public async Task RequestShutdownAsync(int port, CancellationToken cancellationToken = default)
    {
        try
        {
            using var response = await _http.PostAsync(
                $"http://127.0.0.1:{port}/v1/local/shutdown", null, cancellationToken);
            if (response.StatusCode is not HttpStatusCode.Accepted and not HttpStatusCode.OK)
                response.EnsureSuccessStatusCode();
        }
        catch (HttpRequestException)
        {
            // Closing the listener may race with the HTTP response.
        }
    }

    public async Task RevokeDeviceAsync(int port, string deviceId,
        CancellationToken cancellationToken = default)
    {
        using var response = await _http.DeleteAsync(
            $"http://127.0.0.1:{port}/v1/local/devices/{Uri.EscapeDataString(deviceId)}",
            cancellationToken);
        response.EnsureSuccessStatusCode();
    }

    public async Task OpenSharedDesktopAsync(int port, CancellationToken cancellationToken = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"http://127.0.0.1:{port}/v1/local/desktop/open")
        {
            Content = JsonContent.Create(new { }),
        };
        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        if (response.IsSuccessStatusCode) return;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(2));
        var buffer = new byte[4096];
        var count = 0;
        try
        {
            using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
            count = await stream.ReadAtLeastAsync(buffer, buffer.Length, false, timeout.Token);
        }
        catch (Exception error) when (!cancellationToken.IsCancellationRequested &&
            error is IOException or HttpRequestException or OperationCanceledException) { }
        throw new InvalidOperationException(DesktopError((int)response.StatusCode, buffer.AsMemory(0, count)));
    }

    internal static string DesktopError(int status, ReadOnlyMemory<byte> body)
    {
        string? code = null;
        var reference = "";
        try
        {
            using var json = JsonDocument.Parse(body);
            var root = json.RootElement;
            if (root.ValueKind == JsonValueKind.Object)
            {
                if (root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String)
                    code = error.GetString();
                if (root.TryGetProperty("requestId", out var id) && id.ValueKind == JsonValueKind.String &&
                    id.TryGetGuid(out var guid)) reference = $" 请求编号 {guid:D}";
            }
        }
        catch (JsonException) { }
        var suggestion = code switch
        {
            "desktop-launch-denied" or "spawn EPERM" or "spawn EACCES" =>
                "Windows 拒绝启动桌面程序。请从原图标打开，或点击“诊断与修复”。",
            "desktop-executable-not-found" => "找不到 Codex Desktop，请检查商店安装或更新。",
            "desktop-app-server-unavailable" or "desktop-launch-unavailable" =>
                "桌面连接服务未就绪，请检查 Bridge 是否为当前版本并已启动。",
            _ => "请检查 Bridge 状态并点击“诊断与修复”。",
        };
        return $"打开 Codex Desktop 失败（HTTP {status}）。{suggestion}{reference}";
    }

    public void Dispose() => _http.Dispose();

    private sealed record RotatePairingResponse(
        [property: System.Text.Json.Serialization.JsonPropertyName("pairing")] PairingInfo Pairing);
}

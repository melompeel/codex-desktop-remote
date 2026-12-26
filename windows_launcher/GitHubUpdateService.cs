using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace CodexRemoteManager;

public sealed class GitHubUpdateService : IDisposable
{
    private const string Releases = "/melompeel/codex-desktop-remote/releases";
    private const string ReleasePage = "https://github.com" + Releases;
    private const string LatestReleaseUrl = "https://api.github.com/repos" + Releases + "/latest";
    private DateTimeOffset _apiRetryAt;
    private readonly HttpClient _http;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public GitHubUpdateService() : this(new HttpClientHandler()) { }

    internal GitHubUpdateService(HttpMessageHandler handler)
    {
        _http = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(20) };
        _http.DefaultRequestHeaders.UserAgent.Add(
            new ProductInfoHeaderValue("CodexRemoteManager", "1.0"));
    }

    public async Task<WindowsUpdateInfo?> CheckAsync(
        Version currentVersion,
        CancellationToken cancellationToken = default)
    {
        if (DateTimeOffset.UtcNow < _apiRetryAt)
            return await CheckReleasePageAsync(currentVersion, cancellationToken);

        using var request = new HttpRequestMessage(HttpMethod.Get, LatestReleaseUrl);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
        using var response = await _http.SendAsync(request, cancellationToken);
        if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests)
        {
            _apiRetryAt = ApiRetryTime(response.Headers);
            return await CheckReleasePageAsync(currentVersion, cancellationToken);
        }
        response.EnsureSuccessStatusCode();
        var release = await response.Content.ReadFromJsonAsync<GitHubRelease>(JsonOptions, cancellationToken)
            ?? throw new InvalidOperationException("GitHub 没有返回版本信息。");
        if (release.Draft || release.Prerelease || !IsNewerVersion(currentVersion, release.TagName))
            return null;
        var asset = SelectWindowsAsset(release.Assets)
            ?? throw new InvalidOperationException("新版本暂时没有 Windows x64 安装包。");
        return new WindowsUpdateInfo(
            release.TagName.TrimStart('v', 'V'),
            release.HtmlUrl,
            release.Body?.Trim() ?? string.Empty,
            asset.Name,
            asset.BrowserDownloadUrl,
            asset.Size,
            asset.Digest);
    }

    private static DateTimeOffset ApiRetryTime(HttpResponseHeaders headers)
    {
        var now = DateTimeOffset.UtcNow;
        if (headers.RetryAfter?.Delta is { } delay) return now + delay;
        if (headers.RetryAfter?.Date is { } date && date > now) return date;
        if (headers.TryGetValues("X-RateLimit-Reset", out var values) &&
            long.TryParse(values.FirstOrDefault(), out var seconds) &&
            seconds > now.ToUnixTimeSeconds() && seconds <= DateTimeOffset.MaxValue.ToUnixTimeSeconds())
            return DateTimeOffset.FromUnixTimeSeconds(seconds);
        return now.AddHours(1);
    }

    // GitHub redirects /latest to the stable tag. Its asset list is a separate
    // HTML fragment; never take the download origin or tag from an arbitrary link.
    private async Task<WindowsUpdateInfo?> CheckReleasePageAsync(Version currentVersion, CancellationToken token)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Head, ReleasePage + "/latest");
            using var page = await _http.SendAsync(request, token);
            page.EnsureSuccessStatusCode();
            var url = page.RequestMessage?.RequestUri?.AbsoluteUri ?? "";
            const string prefix = ReleasePage + "/tag/";
            if (!url.StartsWith(prefix, StringComparison.Ordinal))
                throw new InvalidDataException("无法确认 GitHub 发布页地址。");
            var tag = url[prefix.Length..];
            if (!Regex.IsMatch(tag, @"^v[0-9]+\.[0-9]+\.[0-9]+$") || !Version.TryParse(tag[1..], out var version))
                throw new InvalidDataException("无法识别 GitHub 版本号。");
            if (version <= currentVersion) return null;

            var html = await _http.GetStringAsync($"{ReleasePage}/expanded_assets/{tag}", token);
            var path = $"{Releases}/download/{tag}/CodexRemote-Windows-x64-{tag}-";
            var match = Regex.Match(html, "href=\"" + Regex.Escape(path) + "([a-fA-F0-9]{7,40})\\.zip\"");
            if (!match.Success) throw new InvalidDataException("未找到此版本的 Windows x64 安装包。");
            var name = $"CodexRemote-Windows-x64-{tag}-{match.Groups[1].Value}.zip";
            // Associate the digest with the exact asset, not the first ZIP or APK on the page.
            var digest = Regex.Match(html, @"clipboard-button-(sha256:[0-9a-f]{64})"" aria-label=""Copy to clipboard digest for "
                + Regex.Escape(name) + "\"").Groups[1].Value;
            return new WindowsUpdateInfo(version.ToString(), url, "", name, $"{ReleasePage}/download/{tag}/{name}", 0, digest);
        }
        catch (Exception error) when (!token.IsCancellationRequested &&
            error is HttpRequestException or OperationCanceledException or InvalidDataException)
        {
            throw new InvalidOperationException(
                "GitHub 更新接口暂时受限，发布页检查也未成功。请点击「手动下载」或稍后重试。", error);
        }
    }

    public async Task<string> DownloadAsync(
        WindowsUpdateInfo update,
        IProgress<int>? progress = null,
        CancellationToken cancellationToken = default)
    {
        var directory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "CodexDesktopRemote",
            "updates");
        Directory.CreateDirectory(directory);
        var destination = Path.Combine(directory, Path.GetFileName(update.AssetName));
        using var response = await _http.GetAsync(
            update.DownloadUrl, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests)
            throw new InvalidOperationException("GitHub 暂时限制了安装包下载，请点击「手动下载」或稍后重试。");
        response.EnsureSuccessStatusCode();
        var total = update.Size > 0 ? update.Size : response.Content.Headers.ContentLength ?? 0;
        await using var input = await response.Content.ReadAsStreamAsync(cancellationToken);
        return await SaveDownloadAsync(input, destination, total, progress, cancellationToken, verifyZip: update.Size <= 0);
    }

    internal static async Task<string> SaveDownloadAsync(Stream input, string destination, long total,
        IProgress<int>? progress, CancellationToken cancellationToken, bool verifyZip = false)
    {
        var pending = $"{destination}.{Guid.NewGuid():N}.part";
        try
        {
            long received = 0;
            // Windows cannot rename a file while our FileShare.None handle is open.
            await using (var output = new FileStream(pending, FileMode.CreateNew, FileAccess.Write,
                FileShare.None, 81920, useAsync: true))
            {
                // ResponseHeadersRead only bounds the wait for headers. Limit stalled reads too.
                using var idle = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                var buffer = new byte[81920];
                var lastPercent = 0;
                while (true)
                {
                    idle.CancelAfter(TimeSpan.FromSeconds(60));
                    int count;
                    try { count = await input.ReadAsync(buffer, idle.Token); }
                    catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
                    {
                        throw new TimeoutException("下载超过 60 秒没有进展，请检查网络后重试。");
                    }
                    idle.CancelAfter(Timeout.InfiniteTimeSpan);
                    if (count == 0) break;
                    await output.WriteAsync(buffer.AsMemory(0, count), cancellationToken);
                    received += count;
                    if (total <= 0) continue;
                    var percent = (int)Math.Min(received * 100 / total, 99);
                    if (percent <= lastPercent) continue;
                    lastPercent = percent;
                    progress?.Report(percent);
                }
            }
            cancellationToken.ThrowIfCancellationRequested();
            if (received == 0 || (total > 0 && received != total))
                throw new InvalidDataException("更新包大小与发布信息不符，请重新下载。");
            // The release page has no exact byte count. Reject incomplete ZIPs
            // and HTML error pages before replacing a previous download.
            if (verifyZip)
            {
                using var archive = ZipFile.OpenRead(pending);
                if (!archive.Entries.Any(entry => entry.Name == "CodexRemoteManager.exe" && entry.Length > 0))
                    throw new InvalidDataException("更新包中未找到 Windows 管理器。");
            }
            try
            {
                File.Move(pending, destination, overwrite: true);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException &&
                (error.HResult & 0xffff) is 5 or 32 or 33 && File.Exists(destination))
            {
                // Explorer or another program still has the previous ZIP open.
                destination = Path.ChangeExtension(destination, $"{Guid.NewGuid():N}.zip");
                File.Move(pending, destination);
            }
            progress?.Report(100);
            return destination;
        }
        finally
        {
            // Cleanup must not hide a download or cancellation error.
            try { File.Delete(pending); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    internal static bool IsNewerVersion(Version currentVersion, string tagName)
    {
        var raw = tagName.Trim().TrimStart('v', 'V');
        return Version.TryParse(raw, out var available) && available > currentVersion;
    }

    internal static GitHubReleaseAsset? SelectWindowsAsset(IEnumerable<GitHubReleaseAsset> assets) =>
        assets.FirstOrDefault(asset =>
            asset.Name.StartsWith("CodexRemote-Windows-x64-", StringComparison.OrdinalIgnoreCase) &&
            asset.Name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase));

    public void Dispose() => _http.Dispose();
}

public sealed record WindowsUpdateInfo(
    string Version,
    string ReleaseUrl,
    string Notes,
    string AssetName,
    string DownloadUrl,
    long Size,
    string? Digest = null);

internal sealed record GitHubRelease(
    [property: JsonPropertyName("tag_name")] string TagName,
    [property: JsonPropertyName("html_url")] string HtmlUrl,
    [property: JsonPropertyName("body")] string? Body,
    [property: JsonPropertyName("draft")] bool Draft,
    [property: JsonPropertyName("prerelease")] bool Prerelease,
    [property: JsonPropertyName("assets")] IReadOnlyList<GitHubReleaseAsset> Assets);

internal sealed record GitHubReleaseAsset(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("browser_download_url")] string BrowserDownloadUrl,
    [property: JsonPropertyName("size")] long Size,
    [property: JsonPropertyName("digest")] string? Digest = null);

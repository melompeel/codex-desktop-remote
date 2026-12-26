using CodexRemoteManager;

// Run on Windows with: dotnet run --project tests/windows-update
if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Windows file sharing required.");
const string releases = "https://github.com/melompeel/codex-desktop-remote/releases";
const string asset = "CodexRemote-Windows-x64-v0.7.15-abcdef1.zip";
const string assets = """
    <a href="https://other.invalid/CodexRemote-Windows-x64-fake.zip">
    <a href="/melompeel/codex-desktop-remote/releases/download/v0.7.14/CodexRemote-Windows-x64-old.zip">
    <a href="/melompeel/codex-desktop-remote/releases/download/v0.7.15/CodexRemote-Android-debug.apk">
    <a href="/melompeel/codex-desktop-remote/releases/download/v0.7.15/CodexRemote-Windows-x64-v0.7.15-abcdef1.zip">
    """;
foreach (var code in new[] { 403, 429 })
{
    var apiCalls = 0;
    var assetCalls = 0;
    using var service = new GitHubUpdateService(new FakeHandler(request =>
    {
        if (request.RequestUri!.Host == "api.github.com")
        {
            apiCalls++;
            return new((System.Net.HttpStatusCode)code) { ReasonPhrase = "rate limit exceeded" };
        }
        if (request.RequestUri.AbsoluteUri == releases + "/latest")
            return new() { RequestMessage = new(HttpMethod.Head, releases + "/tag/v0.7.15") };
        Check(request.RequestUri.AbsoluteUri == releases + "/expanded_assets/v0.7.15");
        assetCalls++;
        return new() { Content = new StringContent(assets) };
    }));
    var update = await service.CheckAsync(new Version("0.7.13"));
    Check(update?.AssetName == asset && update.DownloadUrl == releases + "/download/v0.7.15/" + asset);
    Check(await service.CheckAsync(new Version("0.7.15")) is null);
    Check(apiCalls == 1 && assetCalls == 1);
    Console.WriteLine($"PASS API {code}: find the latest Windows ZIP and respect cooldown");
}

using (var normal = new GitHubUpdateService(new FakeHandler(request =>
{
    Check(request.RequestUri!.Host == "api.github.com");
    return new() { Content = new StringContent("""
        {"tag_name":"v0.7.15","html_url":"https://github.com/","body":"notes","assets":[
          {"name":"CodexRemote-Windows-x64-test.zip","browser_download_url":"https://github.com/file","size":300}]}
        """) };
})))
{
    Check(await normal.CheckAsync(new Version("0.7.13")) is { Size: 300, Notes: "notes" });
    Check(await normal.CheckAsync(new Version("0.7.15.0")) is null);
    Console.WriteLine("PASS normal API retains the exact asset size and version comparison");
}

using (var blocked = new GitHubUpdateService(new FakeHandler(request =>
    request.RequestUri!.AbsoluteUri == releases + "/latest"
        ? new() { RequestMessage = new(HttpMethod.Head, "https://other.invalid/tag/v1.0.0") }
        : new(System.Net.HttpStatusCode.Forbidden))))
{
    try { await blocked.CheckAsync(new Version("0.7.13")); Fail(); }
    catch (InvalidOperationException e) when (e.Message.Contains("手动下载")) { }
    try { await blocked.DownloadAsync(new("0.7.15", releases, "", asset, releases + "/test.zip", 0)); Fail(); }
    catch (InvalidOperationException e) when (e.Message.Contains("安装包下载")) { }
    Console.WriteLine("PASS unexpected redirect and blocked asset offer manual download");
}

var directory = Directory.CreateTempSubdirectory("codex-update-test-");
var destination = Path.Combine(directory.FullName, "CodexRemote-Windows-x64-test.zip");
var bytes = new byte[200_000];
Random.Shared.NextBytes(bytes);
try
{
    var progress = new List<int>();
    var saved = await Save(bytes.Length, new InlineProgress(value =>
    {
        progress.Add(value);
        if (value == 100) VerifyContents(destination);
    }));
    Check(saved == destination && progress.Last() == 100 && progress.Distinct().Count() == progress.Count);
    VerifyContents(saved);
    Console.WriteLine("PASS closed before rename and 100%");

    File.WriteAllText(destination, "previous");
    using (File.Open(destination, FileMode.Open, FileAccess.Read, FileShare.None))
    {
        var alternate = await Save(bytes.Length);
        Check(alternate != destination && Path.GetExtension(alternate) == ".zip");
        VerifyContents(alternate);
    }
    Check(File.ReadAllText(destination) == "previous");
    Console.WriteLine("PASS locked previous ZIP preserved and new path returned");

    progress.Clear();
    try { await Save(bytes.Length + 1, new InlineProgress(progress.Add)); Fail(); }
    catch (InvalidDataException) { }
    Check(!progress.Contains(100) && File.ReadAllText(destination) == "previous");
    Console.WriteLine("PASS truncated download never reports completion");

    using (var html = new MemoryStream("<html>error</html>"u8.ToArray()))
    {
        try { await GitHubUpdateService.SaveDownloadAsync(html, destination, 0, null, default, verifyZip: true); Fail(); }
        catch (InvalidDataException) { }
        Check(File.ReadAllText(destination) == "previous");
        Console.WriteLine("PASS invalid fallback download cannot replace a previous ZIP");
    }

    using var cancellation = new CancellationTokenSource();
    try { await Save(bytes.Length, new InlineProgress(_ => cancellation.Cancel()), cancellation.Token); Fail(); }
    catch (OperationCanceledException) { }
    Check(File.ReadAllText(destination) == "previous" && !directory.EnumerateFiles("*.part").Any());
    Console.WriteLine("PASS cancellation preserves previous ZIP and removes partial file");

    using (File.Open(destination + ".part", FileMode.CreateNew, FileAccess.Write, FileShare.None))
        VerifyContents(await Save(bytes.Length));
    Console.WriteLine("PASS old partial file cannot block a retry");
}
finally { directory.Delete(recursive: true); }

async Task<string> Save(long total, IProgress<int>? progress = null, CancellationToken token = default)
{
    using var input = new MemoryStream(bytes);
    return await GitHubUpdateService.SaveDownloadAsync(input, destination, total, progress, token);
}

void VerifyContents(string path)
{
    using var input = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.None);
    var contents = new byte[bytes.Length];
    input.ReadExactly(contents);
    Check(input.Length == bytes.Length && bytes.SequenceEqual(contents));
}

static void Check(bool success) { if (!success) Fail(); }
static void Fail() => throw new InvalidOperationException("Windows update regression");
sealed class InlineProgress(Action<int> report) : IProgress<int>
{
    public void Report(int value) => report(value);
}

sealed class FakeHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        return Task.FromResult(respond(request));
    }
}

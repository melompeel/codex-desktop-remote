using CodexRemoteManager;

// Run on Windows with: dotnet run --project tests/windows-update
if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Windows file sharing required.");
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

using System.Diagnostics;
using Sendie.Server.Services;

foreach (int count in new[] { 1, 64, 256 })
{
    using var rooms = new SessionService(null, new byte[32]);
    var connections = new string[count];
    for (int i = 0; i < count; i++)
    {
        var room = rooms.CreateSession("owner");
        connections[i] = $"member-{i}";
        if (rooms.AddPeerToSession(room.Id, connections[i]) is null)
            throw new InvalidOperationException("Setup failed");
    }

    void Lookup(int iterations)
    {
        for (int i = 0; i < iterations; i++)
            if (rooms.GetPeerByConnectionId(connections[i % count]) is null)
                throw new InvalidOperationException("Missing peer");
    }

    Lookup(16384);
    const int iterations = 65536;
    long before = GC.GetAllocatedBytesForCurrentThread();
    long start = Stopwatch.GetTimestamp();
    Lookup(iterations);
    var elapsed = Stopwatch.GetElapsedTime(start);
    long allocated = GC.GetAllocatedBytesForCurrentThread() - before;
    Console.WriteLine($"{count} rooms, {allocated / (double)iterations:F1} bytes/lookup, {elapsed.TotalNanoseconds / iterations:F0} ns/lookup");
}

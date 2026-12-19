using System;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.Pgsql.Ha;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Jellyfin.Plugin.Pgsql.Tests.Ha;

public sealed class PostgresInstanceLeadershipLifetimeTests
{
    [Fact]
    public async Task ResignAndDispose_AreIdempotentAndSafeConcurrently()
    {
        var previousPassword = Environment.GetEnvironmentVariable("POSTGRES_PASSWORD");
        Environment.SetEnvironmentVariable("POSTGRES_PASSWORD", "test-password");
        try
        {
            var leadership = new PostgresInstanceLeadership(NullLogger<PostgresInstanceLeadership>.Instance);

            await Task.WhenAll(
                leadership.ResignAsync(),
                leadership.ResignAsync(),
                leadership.DisposeAsync().AsTask(),
                leadership.DisposeAsync().AsTask()).ConfigureAwait(false);

            await leadership.ResignAsync().ConfigureAwait(false);
            await leadership.DisposeAsync().ConfigureAwait(false);
            await leadership.TickAsync(CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            Environment.SetEnvironmentVariable("POSTGRES_PASSWORD", previousPassword);
        }
    }
}

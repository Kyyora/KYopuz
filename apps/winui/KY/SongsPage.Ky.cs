using Kopuz.V1;
using Microsoft.UI.Xaml.Controls;
using Page = Kopuz.V1.Page;

namespace Kopuz.Pages;

/// <summary>
/// Shuffling the list itself: the songs stand in a random order and play in the order they stand in. The order comes from
/// one number, so it stays the same when the page is read again, and a new song finds its place in it.
/// </summary>
public sealed partial class SongsPage
{
    private const uint KyChunk = 1000;
    private static readonly Dictionary<string, uint> KySeeds = [];

    private TrackFilter? _kyOf;
    private IReadOnlyList<TrackInfo> _kyOrder = [];
    private bool _kyPlay;

    private bool KyShuffled => KySeeds.ContainsKey(_modeKey);

    private void KyShuffle()
    {
        KySeeds[_modeKey] = (uint)Random.Shared.Next();
        _kyPlay = true;
        Reload();
    }

    /// <summary>Another order was asked for; true when the list was shuffled until now.</summary>
    private bool KyUnshuffle() => KySeeds.Remove(_modeKey);

    private async Task<TrackPage> KyRead(TrackFilter filter, uint offset, CancellationToken token)
    {
        if (!KySeeds.TryGetValue(_modeKey, out var seed))
            return await Session.Daemon.Api.GetTracksAsync(new TracksRequest { Filter = filter, Page = new Page { Offset = offset, Limit = PageSize } }, cancellationToken: token);
        if (!ReferenceEquals(_kyOf, filter))
        {
            var all = new List<TrackInfo>();
            while (true)
            {
                var part = await Session.Daemon.Api.GetTracksAsync(new TracksRequest { Filter = filter, Page = new Page { Offset = (uint)all.Count, Limit = KyChunk } }, cancellationToken: token);
                all.AddRange(part.Items);
                if (part.Items.Count == 0 || all.Count >= part.Total) break;
            }
            _kyOrder = await Task.Run(() => all.OrderBy(track => KyPlace(seed, track.Key)).ToList(), token);
            _kyOf = filter;
            if (_kyPlay && _kyOrder.Count > 0) Session.Daemon.Play(KyQueue(filter), 0, shuffle: false);
            _kyPlay = false;
        }
        var page = new TrackPage { Total = (uint)_kyOrder.Count, Offset = offset };
        page.Items.AddRange(_kyOrder.Skip((int)offset).Take((int)PageSize));
        return page;
    }

    /// <summary>What plays from this list: the songs as they stand in it.</summary>
    private QueueContext KyQueue(TrackFilter filter)
    {
        if (!KyShuffled || !ReferenceEquals(_kyOf, filter)) return new QueueContext { Filter = filter };
        var keys = new QueueContext.Types.TrackKeys();
        keys.Keys.AddRange(_kyOrder.Select(track => track.Key));
        return new QueueContext { Tracks = keys };
    }

    /// <summary>A song's place, spread evenly and the same every time for the same number.</summary>
    private static ulong KyPlace(uint seed, string key)
    {
        var hash = 14695981039346656037UL ^ seed;
        foreach (var letter in key) hash = (hash ^ letter) * 1099511628211UL;
        hash = (hash ^ (hash >> 30)) * 0xBF58476D1CE4E5B9UL;
        hash = (hash ^ (hash >> 27)) * 0x94D049BB133111EBUL;
        return hash ^ (hash >> 31);
    }

    /// <summary>The sort menu's directions, and what stands on its button.</summary>
    private void KySortLabel(string order)
    {
        var usual = !_durationSort && Orders.FirstOrDefault(entry => entry.Sort == _sort).Reverse;
        SortLabel.Text = $"{WireText.T("Sort:")} {(KyShuffled ? WireText.T("Shuffled") : KY.KySort.Label(order, usual, _reverse))}";
        KY.KySort.Add(SortMenu, order, usual, _reverse, way => SetSort(_sort, way, _durationSort), KyShuffled);
        if (!KyShuffled) return;
        foreach (var item in SortMenu.Items.OfType<RadioMenuFlyoutItem>()) item.IsChecked = false;
        Header.ShowSort(null, false);
    }
}

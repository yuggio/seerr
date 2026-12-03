import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { Axios } from 'axios';

import { MediaType } from '@server/constants/media';
import downloadTracker from '@server/lib/downloadtracker';
import searchTracker, {
  getMovieSearchStatus,
  getSeasonSearchInfo,
  getSeriesSearchStatus,
} from '@server/lib/searchtracker';
import type { RadarrSettings, SonarrSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';

// Radarr and Sonarr clients are created per update, so their requests are
// mocked on axios itself: /movie answers for Radarr, /wanted/missing for Sonarr.
function mockArr(
  movies: () => unknown[],
  missingEpisodes: unknown[] = []
): ReturnType<typeof mock.fn> {
  return mock.method(Axios.prototype, 'get', async (url: string) => {
    if (url === '/movie') {
      return { data: movies() };
    }
    if (url === '/wanted/missing') {
      return {
        data: {
          page: 1,
          pageSize: 1000,
          totalRecords: missingEpisodes.length,
          records: missingEpisodes,
        },
      };
    }
    throw new Error(`Unexpected request: ${url}`);
  });
}

const movie = {
  monitored: true,
  hasFile: false,
  isAvailable: true,
  lastSearchTime: '2026-12-01T10:00:00Z',
  digitalRelease: '2027-02-01T00:00:00Z',
};

describe('getMovieSearchStatus', () => {
  it('is not found when searched, available, monitored and missing', () => {
    assert.deepStrictEqual(getMovieSearchStatus(movie), {
      state: 'notFound',
      lastSearchTime: '2026-12-01T10:00:00Z',
    });
  });

  it('is not released when Radarr does not consider it available', () => {
    assert.deepStrictEqual(
      getMovieSearchStatus({ ...movie, isAvailable: false }),
      { state: 'notReleased', releaseDate: '2027-02-01T00:00:00Z' }
    );
  });

  it('falls back to the physical release date', () => {
    assert.deepStrictEqual(
      getMovieSearchStatus({
        ...movie,
        isAvailable: false,
        digitalRelease: undefined,
        physicalRelease: '2027-03-01T00:00:00Z',
      }),
      { state: 'notReleased', releaseDate: '2027-03-01T00:00:00Z' }
    );
  });

  it('is not searched when available with no search on record', () => {
    assert.deepStrictEqual(
      getMovieSearchStatus({ ...movie, lastSearchTime: undefined }),
      { state: 'notSearched' }
    );
  });

  it('has no status when the movie has a file or is unmonitored', () => {
    assert.strictEqual(
      getMovieSearchStatus({ ...movie, hasFile: true }),
      undefined
    );
    assert.strictEqual(
      getMovieSearchStatus({ ...movie, monitored: false }),
      undefined
    );
  });
});

describe('getSeasonSearchInfo', () => {
  const now = new Date('2026-12-03T00:00:00Z');
  const episode = {
    seriesId: 1,
    seasonNumber: 1,
    airDateUtc: '2026-11-01T00:00:00Z',
    hasFile: false,
    lastSearchTime: '2026-12-01T10:00:00Z',
  };

  it('marks a season searched when every missing aired episode was', () => {
    const info = getSeasonSearchInfo(
      [episode, { ...episode, lastSearchTime: '2026-12-02T10:00:00Z' }],
      now
    );

    assert.deepStrictEqual(info, {
      1: [
        {
          seasonNumber: 1,
          allSearched: true,
          lastSearchTime: '2026-12-02T10:00:00Z',
        },
      ],
    });
  });

  it('does not mark a season searched when one episode never was', () => {
    const info = getSeasonSearchInfo(
      [episode, { ...episode, lastSearchTime: undefined }],
      now
    );

    assert.strictEqual(info[1][0].allSearched, false);
  });

  it('leaves out episodes that have not aired or have a file', () => {
    const info = getSeasonSearchInfo(
      [
        { ...episode, seasonNumber: 2, airDateUtc: '2027-01-01T00:00:00Z' },
        { ...episode, seasonNumber: 3, airDateUtc: '' },
        { ...episode, seasonNumber: 4, hasFile: true },
      ],
      now
    );

    assert.deepStrictEqual(info, {});
  });
});

describe('getSeriesSearchStatus', () => {
  const seasons = [
    { seasonNumber: 2, allSearched: true, lastSearchTime: '2026-12-02T00:00Z' },
    { seasonNumber: 1, allSearched: true, lastSearchTime: '2026-12-01T00:00Z' },
    { seasonNumber: 3, allSearched: false, lastSearchTime: undefined },
  ];

  it('lists the seasons not found, with the latest search', () => {
    assert.deepStrictEqual(getSeriesSearchStatus(seasons, []), {
      state: 'notFound',
      unsearched: true,
      seasons: [1, 2],
      lastSearchTime: '2026-12-02T00:00Z',
    });
  });

  it('leaves out seasons with an episode downloading', () => {
    assert.deepStrictEqual(getSeriesSearchStatus(seasons, [2, 3]), {
      state: 'notFound',
      seasons: [1],
      lastSearchTime: '2026-12-01T00:00Z',
    });
  });

  it('is not searched when only unsearched seasons are left', () => {
    assert.deepStrictEqual(getSeriesSearchStatus(seasons, [1, 2]), {
      state: 'notSearched',
    });
  });

  it('has no status when every season is downloading', () => {
    assert.strictEqual(getSeriesSearchStatus(seasons, [1, 2, 3]), undefined);
  });
});

describe('SearchTracker', () => {
  const settings = getSettings();
  let saved: {
    radarr: RadarrSettings[];
    sonarr: SonarrSettings[];
    enabled?: boolean;
  };

  beforeEach(() => {
    saved = {
      radarr: settings.radarr,
      sonarr: settings.sonarr,
      enabled: settings.jobs['missing-search'].enabled,
    };
    const server = {
      hostname: 'localhost',
      apiKey: 'test',
      baseUrl: '',
      useSsl: false,
      syncEnabled: true,
      preventSearch: false,
    };
    // Servers 0 and 1 are the same Radarr instance; 2 is another one.
    settings.radarr = [
      { ...server, id: 0, name: 'Radarr', port: 7878 },
      { ...server, id: 1, name: 'Radarr 4K', port: 7878 },
      { ...server, id: 2, name: 'Radarr off', port: 7879, syncEnabled: false },
    ] as RadarrSettings[];
    settings.sonarr = [
      { ...server, id: 0, name: 'Sonarr', port: 8989 },
    ] as SonarrSettings[];
  });

  afterEach(() => {
    settings.radarr = saved.radarr;
    settings.sonarr = saved.sonarr;
    settings.jobs['missing-search'].enabled = saved.enabled;
    mock.restoreAll();
  });

  it('loads statuses from Radarr and Sonarr and shares them with matching servers', async () => {
    const get = mockArr(
      () => [
        { ...movie, id: 10 },
        { ...movie, id: 11, isAvailable: false },
        { ...movie, id: 12, hasFile: true },
      ],
      [
        {
          seriesId: 20,
          seasonNumber: 1,
          airDateUtc: '2026-01-01T00:00:00Z',
          hasFile: false,
          lastSearchTime: '2026-12-01T10:00:00Z',
        },
      ]
    );
    settings.jobs['missing-search'].enabled = true;

    await searchTracker.update(true);

    // One Radarr instance (the other is not synced) and one Sonarr instance
    assert.strictEqual(get.mock.callCount(), 2);
    assert.deepStrictEqual(searchTracker.getStatus(MediaType.MOVIE, 1, 10), {
      state: 'notFound',
      lastSearchTime: movie.lastSearchTime,
      searchesDaily: true,
    });
    assert.strictEqual(
      searchTracker.getStatus(MediaType.MOVIE, 0, 11)?.state,
      'notReleased'
    );
    assert.strictEqual(
      searchTracker.getStatus(MediaType.MOVIE, 0, 12),
      undefined
    );
    assert.strictEqual(
      searchTracker.getStatus(MediaType.MOVIE, 2, 10),
      undefined
    );
    assert.deepStrictEqual(searchTracker.getStatus(MediaType.TV, 0, 20), {
      state: 'notFound',
      seasons: [1],
      lastSearchTime: '2026-12-01T10:00:00Z',
      searchesDaily: true,
    });
  });

  it('says whether the daily search is on', async () => {
    mockArr(() => [{ ...movie, id: 10 }]);
    settings.jobs['missing-search'].enabled = false;

    await searchTracker.update(true);

    assert.strictEqual(
      searchTracker.getStatus(MediaType.MOVIE, 0, 10)?.searchesDaily,
      false
    );
  });

  it('has no status for a title in the download queue', async () => {
    mockArr(() => [{ ...movie, id: 10 }]);
    mock.method(downloadTracker, 'getMovieProgress', () => [
      { externalId: 10 },
    ]);

    await searchTracker.update(true);

    assert.strictEqual(
      searchTracker.getStatus(MediaType.MOVIE, 0, 10),
      undefined
    );
  });

  it('has no status without a service', () => {
    assert.strictEqual(
      searchTracker.getStatus(MediaType.MOVIE, null, 10),
      undefined
    );
    assert.strictEqual(
      searchTracker.getStatus(MediaType.TV, 0, undefined),
      undefined
    );
  });

  it('does not reload within 15 minutes unless forced', async () => {
    const get = mockArr(() => []);

    await searchTracker.update(true);
    await searchTracker.update();

    assert.strictEqual(get.mock.callCount(), 2);
  });

  it('keeps the last statuses when a server cannot be reached', async () => {
    let reachable = true;
    mockArr(() => {
      if (!reachable) throw new Error('connect ECONNREFUSED');
      return [{ ...movie, id: 10 }];
    });
    await searchTracker.update(true);
    reachable = false;

    await assert.doesNotReject(() => searchTracker.update(true));
    assert.strictEqual(
      searchTracker.getStatus(MediaType.MOVIE, 0, 10)?.state,
      'notFound'
    );
  });
});

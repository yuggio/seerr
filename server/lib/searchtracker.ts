import type { RadarrMovie } from '@server/api/servarr/radarr';
import RadarrAPI from '@server/api/servarr/radarr';
import type { EpisodeResult } from '@server/api/servarr/sonarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import { MediaType } from '@server/constants/media';
import downloadTracker from '@server/lib/downloadtracker';
import type { DVRSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { uniqWith } from 'lodash';

/**
 * Why a monitored title without a file is not downloading. Only set while the
 * title is not in the download queue.
 *
 * - notReleased: Radarr does not consider the movie available yet.
 * - notFound: Radarr or Sonarr searched and found no acceptable release.
 *   For a series, `seasons` lists the seasons where every missing, aired
 *   episode has been searched for.
 * - notSearched: released and missing, but with no search on record, for
 *   example because the indexer was paused when the title was requested.
 */
export interface SearchStatus {
  state: 'notReleased' | 'notFound' | 'notSearched';
  /** Series only: an aired, missing episode has no search on record. */
  unsearched?: boolean;
  lastSearchTime?: string;
  /** Whether the "Search Again for Missing Requests" job is on. */
  searchesDaily?: boolean;
  releaseDate?: string;
  seasons?: number[];
}

interface SeasonSearchInfo {
  seasonNumber: number;
  lastSearchTime?: string;
  allSearched: boolean;
}

const REFRESH_INTERVAL_MS = 15 * 60 * 1000;

const latest = (a?: string, b?: string): string | undefined => {
  if (!a) return b;
  if (!b) return a;
  return new Date(a) > new Date(b) ? a : b;
};

export const getMovieSearchStatus = (
  movie: Pick<
    RadarrMovie,
    | 'monitored'
    | 'hasFile'
    | 'isAvailable'
    | 'lastSearchTime'
    | 'digitalRelease'
    | 'physicalRelease'
  >
): SearchStatus | undefined => {
  if (!movie.monitored || movie.hasFile) {
    return undefined;
  }

  if (!movie.isAvailable) {
    return {
      state: 'notReleased',
      releaseDate: movie.digitalRelease ?? movie.physicalRelease,
    };
  }

  if (movie.lastSearchTime) {
    return { state: 'notFound', lastSearchTime: movie.lastSearchTime };
  }

  return { state: 'notSearched' };
};

/**
 * Groups Sonarr's missing episodes by series and season. Episodes that have
 * not aired yet are left out.
 */
export const getSeasonSearchInfo = (
  episodes: Pick<
    EpisodeResult,
    'seriesId' | 'seasonNumber' | 'airDateUtc' | 'hasFile' | 'lastSearchTime'
  >[],
  now = new Date()
): Record<number, SeasonSearchInfo[]> => {
  const bySeries: Record<number, Record<number, SeasonSearchInfo>> = {};

  for (const episode of episodes) {
    if (
      episode.hasFile ||
      !episode.airDateUtc ||
      new Date(episode.airDateUtc) > now
    ) {
      continue;
    }

    const seasons = (bySeries[episode.seriesId] ??= {});
    const season = (seasons[episode.seasonNumber] ??= {
      seasonNumber: episode.seasonNumber,
      allSearched: true,
    });

    season.allSearched = season.allSearched && !!episode.lastSearchTime;
    season.lastSearchTime = latest(
      season.lastSearchTime,
      episode.lastSearchTime
    );
  }

  return Object.fromEntries(
    Object.entries(bySeries).map(([seriesId, seasons]) => [
      Number(seriesId),
      Object.values(seasons),
    ])
  );
};

/**
 * Builds a series' status from its seasons, leaving out seasons that have an
 * episode in the download queue.
 */
export const getSeriesSearchStatus = (
  seasons: SeasonSearchInfo[],
  downloadingSeasons: number[]
): SearchStatus | undefined => {
  const waiting = seasons.filter(
    (season) => !downloadingSeasons.includes(season.seasonNumber)
  );
  const notFound = waiting.filter((season) => season.allSearched);
  const unsearched = notFound.length < waiting.length;

  if (notFound.length === 0) {
    return unsearched ? { state: 'notSearched' } : undefined;
  }

  return {
    state: 'notFound',
    ...(unsearched && { unsearched }),
    seasons: notFound
      .map((season) => season.seasonNumber)
      .sort((a, b) => a - b),
    lastSearchTime: notFound.reduce<string | undefined>(
      (time, season) => latest(time, season.lastSearchTime),
      undefined
    ),
  };
};

const sameServer = (a: DVRSettings, b: DVRSettings) =>
  a.hostname === b.hostname && a.port === b.port && a.baseUrl === b.baseUrl;

class SearchTracker {
  private radarrServers: Record<number, Record<number, SearchStatus>> = {};
  private sonarrServers: Record<number, Record<number, SeasonSearchInfo[]>> =
    {};
  private lastUpdate = 0;

  public getStatus(
    mediaType: MediaType,
    serviceId?: number | null,
    externalServiceId?: number | null
  ): SearchStatus | undefined {
    const status = this.getTrackedStatus(
      mediaType,
      serviceId,
      externalServiceId
    );

    if (status?.state !== 'notFound') {
      return status;
    }

    return {
      ...status,
      searchesDaily: !!getSettings().jobs['missing-search']?.enabled,
    };
  }

  private getTrackedStatus(
    mediaType: MediaType,
    serviceId?: number | null,
    externalServiceId?: number | null
  ): SearchStatus | undefined {
    if (
      serviceId === undefined ||
      serviceId === null ||
      externalServiceId === undefined ||
      externalServiceId === null
    ) {
      return undefined;
    }

    if (mediaType === MediaType.MOVIE) {
      if (
        downloadTracker.getMovieProgress(serviceId, externalServiceId).length
      ) {
        return undefined;
      }

      return this.radarrServers[serviceId]?.[externalServiceId];
    }

    const seasons = this.sonarrServers[serviceId]?.[externalServiceId];
    if (!seasons) {
      return undefined;
    }

    const downloadingSeasons = downloadTracker
      .getSeriesProgress(serviceId, externalServiceId)
      .map((item) => item.episode?.seasonNumber)
      .filter((seasonNumber): seasonNumber is number => seasonNumber != null);

    return getSeriesSearchStatus(seasons, downloadingSeasons);
  }

  /**
   * Reloads from Radarr and Sonarr at most every 15 minutes, unless forced.
   */
  public async update(force = false): Promise<void> {
    if (!force && Date.now() - this.lastUpdate < REFRESH_INTERVAL_MS) {
      return;
    }
    this.lastUpdate = Date.now();

    await Promise.all([this.updateRadarr(), this.updateSonarr()]);
  }

  private async updateRadarr() {
    const settings = getSettings();
    const servers = uniqWith(settings.radarr, sameServer);

    await Promise.all(
      servers.map(async (server) => {
        if (!server.syncEnabled) {
          return;
        }

        const radarr = new RadarrAPI({
          apiKey: server.apiKey,
          url: RadarrAPI.buildUrl(server, '/api/v3'),
        });

        try {
          const movies = await radarr.getMovies();
          const statuses: Record<number, SearchStatus> = {};

          for (const movie of movies) {
            const status = getMovieSearchStatus(movie);
            if (status) {
              statuses[movie.id] = status;
            }
          }

          settings.radarr
            .filter((rs) => rs.syncEnabled && sameServer(rs, server))
            .forEach((rs) => (this.radarrServers[rs.id] = statuses));
        } catch (e) {
          logger.error(
            `Unable to get movies from Radarr server: ${server.name}`,
            { label: 'Search Tracker', errorMessage: e.message }
          );
        }
      })
    );
  }

  private async updateSonarr() {
    const settings = getSettings();
    const servers = uniqWith(settings.sonarr, sameServer);

    await Promise.all(
      servers.map(async (server) => {
        if (!server.syncEnabled) {
          return;
        }

        const sonarr = new SonarrAPI({
          apiKey: server.apiKey,
          url: SonarrAPI.buildUrl(server, '/api/v3'),
        });

        try {
          const seasons = getSeasonSearchInfo(
            await sonarr.getMissingEpisodes()
          );

          settings.sonarr
            .filter((ss) => ss.syncEnabled && sameServer(ss, server))
            .forEach((ss) => (this.sonarrServers[ss.id] = seasons));
        } catch (e) {
          logger.error(
            `Unable to get missing episodes from Sonarr server: ${server.name}`,
            { label: 'Search Tracker', errorMessage: e.message }
          );
        }
      })
    );
  }
}

const searchTracker = new SearchTracker();

export default searchTracker;

import RadarrAPI from '@server/api/servarr/radarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import type { SearchStatus } from '@server/lib/searchtracker';
import searchTracker from '@server/lib/searchtracker';
import type { DVRSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';

const SEARCH_AGAIN_AFTER_MS = 24 * 60 * 60 * 1000;

export interface SearchTarget {
  mediaType: MediaType;
  serviceId: number;
  externalServiceId: number;
}

const isSearchDue = (searchStatus: SearchStatus | undefined, now: number) => {
  switch (searchStatus?.state) {
    case 'notSearched':
      return true;
    case 'notFound':
      return (
        !!searchStatus.unsearched ||
        (!!searchStatus.lastSearchTime &&
          now - new Date(searchStatus.lastSearchTime).getTime() >=
            SEARCH_AGAIN_AFTER_MS)
      );
    default:
      return false;
  }
};

/**
 * Requested titles (status Processing) to search for again: those with no
 * search on record, and those not found and last searched at least 24 hours
 * ago. Titles that are not released yet or are downloading are left out.
 */
export const getSearchTargets = (
  media: Pick<
    Media,
    | 'mediaType'
    | 'status'
    | 'status4k'
    | 'serviceId'
    | 'serviceId4k'
    | 'externalServiceId'
    | 'externalServiceId4k'
    | 'searchStatus'
    | 'searchStatus4k'
  >[],
  now = Date.now()
): SearchTarget[] => {
  const targets: SearchTarget[] = [];

  for (const item of media) {
    for (const is4k of [false, true]) {
      const status = is4k ? item.status4k : item.status;
      const searchStatus = is4k ? item.searchStatus4k : item.searchStatus;
      const serviceId = is4k ? item.serviceId4k : item.serviceId;
      const externalServiceId = is4k
        ? item.externalServiceId4k
        : item.externalServiceId;

      if (
        status !== MediaStatus.PROCESSING ||
        !isSearchDue(searchStatus, now) ||
        serviceId == null ||
        externalServiceId == null
      ) {
        continue;
      }

      targets.push({ mediaType: item.mediaType, serviceId, externalServiceId });
    }
  }

  return targets;
};

const serverKey = (server: DVRSettings) =>
  `${server.hostname}:${server.port}${server.baseUrl ?? ''}`;

class MissingSearch {
  public running = false;

  public async run(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;

    try {
      await searchTracker.update(true);

      const media = await getRepository(Media).find({
        where: [
          { status: MediaStatus.PROCESSING },
          { status4k: MediaStatus.PROCESSING },
        ],
      });

      const targets = getSearchTargets(media);
      const settings = getSettings();

      // One entry per Radarr/Sonarr instance, so a 4K and a non-4K server
      // pointing at the same instance search a title once.
      const radarrSearches = new Map<
        string,
        { server: DVRSettings; ids: Set<number> }
      >();
      const sonarrSearches = new Map<
        string,
        { server: DVRSettings; ids: Set<number> }
      >();

      for (const target of targets) {
        const isMovie = target.mediaType === MediaType.MOVIE;
        const server = (isMovie ? settings.radarr : settings.sonarr).find(
          (s) => s.id === target.serviceId
        );

        if (!server || server.preventSearch) {
          continue;
        }

        const searches = isMovie ? radarrSearches : sonarrSearches;
        const key = serverKey(server);
        if (!searches.has(key)) {
          searches.set(key, { server, ids: new Set() });
        }
        searches.get(key)?.ids.add(target.externalServiceId);
      }

      for (const { server, ids } of radarrSearches.values()) {
        const radarr = new RadarrAPI({
          apiKey: server.apiKey,
          url: RadarrAPI.buildUrl(server, '/api/v3'),
        });

        try {
          await radarr.searchMovies([...ids]);
        } catch (e) {
          logger.error(`Unable to search Radarr server: ${server.name}`, {
            label: 'Missing Search',
            errorMessage: e.message,
          });
        }
      }

      for (const { server, ids } of sonarrSearches.values()) {
        const sonarr = new SonarrAPI({
          apiKey: server.apiKey,
          url: SonarrAPI.buildUrl(server, '/api/v3'),
        });

        for (const seriesId of ids) {
          await sonarr.searchSeries(seriesId);
        }
      }

      logger.info(
        `Searched again for ${targets.length} missing requested title(s)`,
        { label: 'Missing Search' }
      );
    } catch (e) {
      logger.error('Failed to search again for missing requests', {
        label: 'Missing Search',
        errorMessage: e.message,
      });
    } finally {
      this.running = false;
    }
  }
}

const missingSearch = new MissingSearch();

export default missingSearch;

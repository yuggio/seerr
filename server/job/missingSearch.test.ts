import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MediaStatus, MediaType } from '@server/constants/media';
import { getSearchTargets } from '@server/job/missingSearch';

const now = new Date('2026-12-03T12:00:00Z').getTime();
const notFound = (lastSearchTime: string) => ({
  state: 'notFound' as const,
  lastSearchTime,
});

const movie = {
  mediaType: MediaType.MOVIE,
  status: MediaStatus.PROCESSING,
  status4k: MediaStatus.UNKNOWN,
  serviceId: 0,
  serviceId4k: null,
  externalServiceId: 10,
  externalServiceId4k: null,
  searchStatus: notFound('2026-12-02T06:00:00Z'),
  searchStatus4k: undefined,
};

describe('getSearchTargets', () => {
  it('picks titles not found and last searched over 24 hours ago', () => {
    assert.deepStrictEqual(getSearchTargets([movie], now), [
      { mediaType: MediaType.MOVIE, serviceId: 0, externalServiceId: 10 },
    ]);
  });

  it('skips titles searched in the last 24 hours', () => {
    assert.deepStrictEqual(
      getSearchTargets(
        [{ ...movie, searchStatus: notFound('2026-12-02T18:00:00Z') }],
        now
      ),
      []
    );
  });

  it('picks titles with no search on record, without waiting', () => {
    const targets = getSearchTargets(
      [
        { ...movie, searchStatus: { state: 'notSearched' } },
        {
          ...movie,
          mediaType: MediaType.TV,
          externalServiceId: 20,
          searchStatus: {
            ...notFound('2026-12-03T11:00:00Z'),
            unsearched: true,
          },
        },
      ],
      now
    );

    assert.deepStrictEqual(
      targets.map((target) => target.externalServiceId),
      [10, 20]
    );
  });

  it('skips titles not released yet or without a status', () => {
    assert.deepStrictEqual(
      getSearchTargets(
        [
          { ...movie, searchStatus: { state: 'notReleased' } },
          { ...movie, searchStatus: undefined },
        ],
        now
      ),
      []
    );
  });

  it('skips titles that are not Processing', () => {
    assert.deepStrictEqual(
      getSearchTargets([{ ...movie, status: MediaStatus.AVAILABLE }], now),
      []
    );
  });

  it('picks the 4K side on its own', () => {
    assert.deepStrictEqual(
      getSearchTargets(
        [
          {
            ...movie,
            mediaType: MediaType.TV,
            status: MediaStatus.AVAILABLE,
            status4k: MediaStatus.PROCESSING,
            serviceId4k: 1,
            externalServiceId4k: 20,
            searchStatus4k: notFound('2026-12-01T00:00:00Z'),
          },
        ],
        now
      ),
      [{ mediaType: MediaType.TV, serviceId: 1, externalServiceId: 20 }]
    );
  });
});

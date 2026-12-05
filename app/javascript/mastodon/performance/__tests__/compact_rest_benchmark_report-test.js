const recorded = [];

jest.mock('../../api', () => ({
  __esModule: true,
  default: () => ({
    get: (...args) => {
      const { getBenchBody } = require('../compact_rest_benchmark_report');
      recorded.push({ url: String(args[0]), params: args[1] && args[1].params });

      if (String(args[0]).includes('/relationships')) {
        const ids = Array.from(String(args[0]).matchAll(/id\[\]=([^&]+)/g)).map(match => match[1]);
        return Promise.resolve({ data: ids.map(id => ({ id, following: false })) });
      }

      if (String(args[0]).includes('/filters')) {
        return Promise.resolve({ data: [] });
      }

      return Promise.resolve({ data: getBenchBody(), status: 200 });
    },
  }),
  getLinks: () => ({ refs: [] }),
}));

jest.mock('../../initial_state', () => ({
  expandSpoilers: false,
  autoPlayEmoji: false,
  me: '1',
}));

import * as normalizer from '../../actions/importer/normalizer';

import { createImportState } from '../compact_rest_benchmark';
import {
  measureSample,
  pageFixture,
  paired,
  REPORT_RUNTIME,
} from '../compact_rest_benchmark_report';

beforeEach(() => {
  recorded.length = 0;
  jest.spyOn(normalizer, 'normalizeStatus');
  jest.spyOn(normalizer, 'normalizeAccount');
});

afterEach(() => {
  jest.restoreAllMocks();
});

const counters = {
  status: () => normalizer.normalizeStatus.mock.calls.length,
  account: () => normalizer.normalizeAccount.mock.calls.length,
};

describe('compact REST web report', () => {
  it('pairs nested minus compact and keeps the runtime label', () => {
    expect(paired([3, 5], [1, 1]).mean).toBe(3);
    expect(REPORT_RUNTIME).toBe('jest_or_node_harness_not_a_browser_profile');
  });

  it('counts simulated imports separately from the real expandTimeline request', async () => {
    const fixture = pageFixture(2);
    normalizer.normalizeStatus.mockClear();
    normalizer.normalizeAccount.mockClear();
    const compact = await measureSample({
      state: createImportState(),
      mode: 'compact',
      fixture,
      via: 'simulated_import',
      counters,
    });
    const nested = await measureSample({
      state: createImportState(),
      mode: 'nested',
      fixture,
      via: 'simulated_import',
      counters,
    });
    recorded.length = 0;
    const expanded = await measureSample({
      state: createImportState(),
      mode: 'compact',
      fixture,
      via: 'expandTimeline',
      counters,
    });
    const history = await measureSample({
      state: createImportState(),
      mode: 'nested',
      fixture,
      via: 'simulated_history',
      counters,
    });

    expect(compact.normalize_status_calls).toBe(2);
    expect(nested.normalize_status_calls).toBe(2);
    expect(compact.mock_network).toBe('not_real_http');
    expect(recorded.filter(call => call.url.includes('/relationships'))).toHaveLength(0);
    expect(expanded.path).toBe('expandTimeline');
    expect(recorded.some(call => call.params && call.params.compact === true)).toBe(true);
    expect(history.normalize_status_calls).toBe(0);
    expect(history.actions).toBe(0);
    expect(nested.followup_actions.some(type => type === 'RELATIONSHIPS_FETCH_SUCCESS' || type === 'RELATIONSHIPS_FETCH_REQUEST')).toBe(true);
  });

  it('requests each nested account once and skips them when warm', async () => {
    const fixture = pageFixture(4);
    const cold = await measureSample({
      state: createImportState(),
      mode: 'nested',
      fixture,
      via: 'simulated_import',
      counters,
    });
    const relationshipCall = recorded.find(call => call.url.includes('/relationships'));
    recorded.length = 0;
    const warm = await measureSample({
      state: cold.state,
      mode: 'nested',
      fixture,
      via: 'simulated_import',
      counters,
    });
    const warmCalls = recorded.filter(call => call.url.includes('/relationships'));

    expect(relationshipCall.url.match(/id\[\]=/g)).toHaveLength(4);
    expect(warmCalls).toHaveLength(0);
    expect(warm.followup_actions.filter(type => type === 'RELATIONSHIPS_FETCH_REQUEST')).toHaveLength(0);
  });
});

const recorded = [];

jest.mock('../../api', () => ({
  __esModule: true,
  default: () => ({
    get: (...args) => {
      const { getBenchBody, trackRequest } = require('../compact_rest_benchmark_report');
      recorded.push({ url: String(args[0]), params: args[1] && args[1].params });

      let promise;
      if (String(args[0]).includes('/relationships')) {
        const ids = Array.from(String(args[0]).matchAll(/id\[\]=([^&]+)/g)).map(match => match[1]);
        promise = Promise.resolve({ data: ids.map(id => ({ id, following: false })) });
      } else if (String(args[0]).includes('/filters')) {
        promise = Promise.resolve({ data: [] });
      } else {
        promise = Promise.resolve({ data: getBenchBody(), status: 200 });
      }

      return trackRequest(promise);
    },
  }),
  getLinks: () => ({ refs: [] }),
}));

jest.mock('../../initial_state', () => ({
  expandSpoilers: false,
  autoPlayEmoji: false,
  me: '1',
}));

import { fromJS } from 'immutable';

import * as normalizer from '../../actions/importer/normalizer';

import { createImportState } from '../compact_rest_benchmark';
import {
  buildReport,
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
  jest.useRealTimers();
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
    expect(warm.settle_wait_ms).toEqual(expect.any(Number));
    expect(warm.terminal).toBe('returned_promise_and_tracked_inflight');
  });

  it('reports representative pages for both import layers', async () => {
    const report = await buildReport({ calls: recorded, pairs: 2, counters });
    const size0 = report.cases.find(row => row.name === 'size_0');
    const size1 = report.cases.find(row => row.name === 'size_1');
    const high = report.cases.find(row => row.name === 'high_overlap_20');
    const boosts = report.cases.find(row => row.name === 'boosts_40');
    const quotes = report.cases.find(row => row.name === 'quotes_4');
    const size20 = report.cases.find(row => row.name === 'size_20');
    const nestedCold = size1.layers.simulated_import.nested.cold_state;
    const nestedWarm = size1.layers.simulated_import.nested.warm_state;
    const compactCold = size1.layers.simulated_import.compact.cold_state;
    const expandNested = size1.layers.expandTimeline.nested.cold_state;
    const expandCompact = size1.layers.expandTimeline.compact.cold_state;

    expect(report.unmeasured).toEqual(expect.arrayContaining(['browser_side_by_side', 'issue_882_real_history_path']));
    expect(report.mock_network).toBe('not_real_http');
    expect(size0.layers.simulated_import.nested.cold_state.normalize_status_calls).toBe(0);
    expect(size0.layers.simulated_import.nested.cold_state.relationship_requests).toBe(0);
    expect(nestedCold.relationship_requests).toBe(1);
    expect(nestedCold.relationship_ids).toBe(1);
    expect(nestedCold.normalize_status_calls).toBe(1);
    expect(nestedCold.order).toBe('ab');
    expect(nestedWarm.relationship_requests).toBe(0);
    expect(nestedWarm.order).toBe('ba');
    expect(compactCold.relationship_requests).toBe(0);
    expect(compactCold.api_calls).toBe(0);
    expect(expandCompact.api_calls).toBe(1);
    expect(expandCompact.relationship_requests).toBe(0);
    expect(expandNested.relationship_requests).toBe(1);
    expect(recorded.filter(call => call.params && call.params.compact === true).length).toBeGreaterThan(0);
    expect(high.layers.simulated_import.nested.cold_state.relationship_ids).toBe(2);
    expect(boosts.display_match).toBe(true);
    expect(quotes.display_match).toBe(true);
    expect(size20.history.map(row => row.inserted)).toEqual([0, 1, 3]);
    expect(size20.history.map(row => row.normalize_status_calls)).toEqual([0, 1, 3]);
    expect(size20.history.every(row => row.relationship_requests === 0)).toBe(true);
    expect(size20.display_match).toBe(true);

    if (process.env.COMPACT_REST_WEBUI_REPORT) {
      const fs = require('fs');
      const path = require('path');
      const dir = path.join(process.cwd(), 'tmp/compact_rest_benchmark');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'webui-report.json'), JSON.stringify(report));
    }
  }, 60000);

  it('counts filter revalidation with the same terminal condition', async () => {
    jest.useFakeTimers();
    const fixture = pageFixture(1);
    fixture.nested[0].filtered = [{ filter: '15', keyword_matches: ['kw'] }];
    fixture.compact.statuses[0].filtered = fixture.nested[0].filtered;
    recorded.length = 0;
    const sample = await measureSample({
      state: createImportState({ filterMatches: fromJS({ baseline: true }) }),
      mode: 'nested',
      fixture,
      via: 'simulated_import',
      counters,
      calls: recorded,
      flush: () => {
        jest.runOnlyPendingTimers();
        jest.runOnlyPendingTimers();
      },
    });

    expect(sample.filter_requests).toBe(1);
    expect(sample.api_calls).toBeGreaterThanOrEqual(1);
    expect(sample.terminal).toBe('returned_promise_and_tracked_inflight');
    jest.useRealTimers();
  });
});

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
    expect(warm.async_elapsed_ms).toEqual(expect.any(Number));
    expect(warm.terminal).toBe('returned_promise_and_tracked_inflight');
  });

  it('reports representative pages for both import layers', async () => {
    const report = await buildReport({ calls: recorded, pairs: 2, warmup: 0, counters });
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
    expect(report.fetch_shape).toBe('full_page_fixture_not_since_id');
    expect(nestedCold.n).toBe(2);
    expect(nestedCold.orders).toEqual(['ab', 'ba']);
    expect(nestedCold.summary.normalize_status_calls.median).toBe(1);
    expect(nestedCold.summary.relationship_requests.median).toBe(1);
    expect(nestedCold.summary.relationship_ids.median).toBe(1);
    expect(size0.layers.simulated_import.nested.cold_state.summary.relationship_requests.median).toBe(0);
    expect(nestedWarm.summary.relationship_requests.median).toBe(0);
    expect(nestedWarm.orders).toEqual(['ab', 'ba']);
    expect(compactCold.summary.relationship_requests.median).toBe(0);
    expect(compactCold.summary.api_calls.median).toBe(0);
    expect(compactCold.summary.json_parse_ms.n).toBe(2);
    expect(expandCompact.summary.api_calls.median).toBe(1);
    expect(expandCompact.summary.relationship_requests.median).toBe(0);
    expect(expandCompact.summary.json_parse_ms.n).toBe(0);
    expect(expandNested.summary.relationship_requests.median).toBe(1);
    expect(expandNested.summary.followup_thunk_ms.n).toBe(2);
    expect(size1.paired.simulated_import.cold_state.normalize_status_calls.n).toBe(2);
    expect(recorded.filter(call => call.params && call.params.compact === true).length).toBeGreaterThan(0);
    expect(high.layers.simulated_import.nested.cold_state.summary.relationship_ids.median).toBe(2);
    expect(boosts.display_mismatches).toBe(0);
    expect(boosts.relationship_gap).toContain('booster');
    expect(quotes.display_mismatches).toBe(0);
    expect(size20.history.map(row => row.inserted)).toEqual([0, 1, 3]);
    expect(size20.history.map(row => row.normalize_status_calls)).toEqual([0, 1, 3]);
    expect(size20.history.every(row => row.relationship_requests === 0)).toBe(true);
    expect(size20.display_mismatches).toBe(0);
    expect(size1.incomplete).toBe(0);
  }, 60000);

  it('writes the repeated web report when asked', async () => {
    if (process.env.COMPACT_REST_WEBUI_REPORT !== '1') {
      return;
    }

    const report = await buildReport({
      calls: recorded,
      pairs: Number(process.env.COMPACT_REST_WEBUI_PAIRS || 8),
      warmup: Number(process.env.COMPACT_REST_WEBUI_WARMUP || 1),
      counters,
    });
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(process.cwd(), 'tmp/compact_rest_benchmark');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'webui-report.json'), JSON.stringify(report));
    expect(report.cases[0].incomplete).toBe(0);
  }, 180000);

  it('counts filter revalidation with the same terminal condition', async () => {
    jest.useFakeTimers();
    const fixture = pageFixture(1);
    fixture.nested[0].filtered = [{ filter: '15', keyword_matches: ['kw'] }];
    fixture.compact.statuses[0].filtered = fixture.nested[0].filtered;
    recorded.length = 0;
    const options = {
      state: createImportState({ filterMatches: fromJS({ baseline: true }) }),
      fixture,
      via: 'simulated_import',
      counters,
      calls: recorded,
      flush: () => {
        jest.runOnlyPendingTimers();
        jest.runOnlyPendingTimers();
      },
    };
    const nested = await measureSample({ ...options, mode: 'nested' });
    recorded.length = 0;
    const compact = await measureSample({ ...options, mode: 'compact', state: createImportState({ filterMatches: fromJS({ baseline: true }) }) });

    expect(nested.filter_requests).toBe(1);
    expect(compact.filter_requests).toBe(1);
    expect(nested.terminal).toBe('returned_promise_and_tracked_inflight');
    expect(compact.terminal).toBe('returned_promise_and_tracked_inflight');
    jest.useRealTimers();
  });
});

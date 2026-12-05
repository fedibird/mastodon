import { expandTimeline } from '../actions/timelines';

import {
  createImportState,
  displayContract,
  drainInflight,
  importCompact,
  importHistoryFresh,
  importNested,
  parsePayload,
  runDispatch,
  settleRun,
  summarize,
  trackRequest,
} from './compact_rest_benchmark';

let benchBody = null;

export function setBenchBody(body) {
  benchBody = body;
}

export function getBenchBody() {
  return benchBody;
}

export { drainInflight, trackRequest };

const account = (id) => ({
  id: String(id),
  username: `user${id}`,
  acct: `user${id}`,
  display_name: `User ${id}`,
  note: '',
  followed_message: '',
  emojis: [],
  fields: [],
  url: `https://example.test/@user${id}`,
  uri: `https://example.test/users/user${id}`,
});

const baseStatus = (id, authorId) => ({
  id: String(id),
  content: `<p>body ${id}</p>`,
  spoiler_text: '',
  visibility: 'public',
  sensitive: false,
  updated_at: '2026-01-01T00:00:00.000Z',
  emojis: [],
  media_attachments: [],
  mentions: [],
  tags: [],
  account: account(authorId),
  reblog: null,
  quote: null,
});

const compactStatus = (status) => ({
  ...status,
  account: status.account.id,
  reblog: status.reblog ? status.reblog.id : null,
  quote: status.quote ? status.quote.id : null,
});

const collectAccounts = (rows) => {
  const accounts = [];
  const seen = new Set();
  const take = (status) => {
    if (status && status.account && !seen.has(status.account.id)) {
      seen.add(status.account.id);
      accounts.push(status.account);
    }
  };

  rows.forEach(status => {
    take(status);
    take(status.reblog);
    take(status.quote);
  });
  return accounts;
};

export function envelope(nested, referenced = []) {
  const accounts = collectAccounts(nested.concat(referenced));

  return {
    nested,
    compact: {
      statuses: nested.map(compactStatus),
      referenced_statuses: referenced.map(compactStatus),
      accounts,
      relationships: accounts.map(item => ({ id: item.id, following: false, followed_by: false, blocking: false, blocked_by: false, muting: false })),
    },
  };
}

export function pageFixture(count, authorCount = count) {
  const authors = Math.max(count === 0 ? 0 : 1, authorCount);
  const nested = [];

  for (let index = 0; index < count; index += 1) {
    nested.push(baseStatus(1000 + index, 10 + (authors === 0 ? index : index % authors)));
  }

  return envelope(nested);
}

export function boostFixture(boosts = 40, originals = 5) {
  const sources = [];

  for (let index = 0; index < originals; index += 1) {
    sources.push(baseStatus(3000 + index, 50 + index));
  }

  const nested = [];

  for (let index = 0; index < boosts; index += 1) {
    nested.push({
      ...baseStatus(4000 + index, 80 + index),
      reblog: sources[index % originals],
    });
  }

  return envelope(nested, sources);
}

export function quoteFixture(pairs = 4) {
  const nested = [];
  const referenced = [];

  for (let index = 0; index < pairs; index += 1) {
    const quoted = baseStatus(5000 + index, 60 + index);
    referenced.push(quoted);
    nested.push({
      ...baseStatus(5100 + index, 70 + index),
      quote: quoted,
    });
  }

  return envelope(nested, referenced);
}

const relationshipIds = (url) => Array.from(String(url).matchAll(/id\[\]=([^&]+)/g)).map(match => match[1]);

export async function measureSample({ state, mode, fixture, via, counters, calls, insertedIds, flush }) {
  const body = mode === 'compact' ? fixture.compact : fixture.nested;
  setBenchBody(body);
  const parsed = parsePayload(JSON.stringify(body));
  const beforeStatus = counters ? counters.status() : null;
  const beforeAccount = counters ? counters.account() : null;
  const start = calls ? calls.length : 0;
  const run = runDispatch(state, (dispatch) => {
    if (via === 'expandTimeline') {
      return dispatch(expandTimeline('bench', '/api/v1/timelines/home', {}, () => {}));
    }

    if (via === 'simulated_history') {
      importHistoryFresh(dispatch, fixture.nested, insertedIds || []);
      return null;
    }

    if (mode === 'compact') {
      importCompact(dispatch, parsed.value);
    } else {
      importNested(dispatch, parsed.value);
    }

    return null;
  });
  await settleRun(run, flush);
  const seen = calls ? calls.slice(start) : [];
  const relationships = seen.filter(call => call.url.includes('/relationships'));
  const filters = seen.filter(call => call.url.includes('/filters'));

  return {
    path: via,
    mode,
    json_parse_ms: parsed.json_parse_ms,
    sync_import_ms: run.import_ms,
    sync_reducer_ms: run.reducer_ms,
    settle_wait_ms: run.settle_wait_ms,
    followup_reducer_ms: run.followup_reducer_ms,
    normalize_status_calls: counters ? counters.status() - beforeStatus : null,
    normalize_account_calls: counters ? counters.account() - beforeAccount : null,
    actions: run.actions.length,
    followup_actions: run.followup_actions,
    api_calls: seen.length,
    relationship_requests: relationships.length,
    relationship_ids: relationships.reduce((sum, call) => sum + relationshipIds(call.url).length, 0),
    filter_requests: filters.length,
    terminal: run.terminal,
    mock_network: 'not_real_http',
    state: run.state,
  };
}

export function paired(left, right) {
  return summarize(left.map((value, index) => value - right[index]));
}

export const REPORT_RUNTIME = 'jest_or_node_harness_not_a_browser_profile';

const publicSample = (sample) => ({
  path: sample.path,
  mode: sample.mode,
  phase: sample.phase,
  order: sample.order,
  json_parse_ms: sample.json_parse_ms,
  sync_import_ms: sample.sync_import_ms,
  sync_reducer_ms: sample.sync_reducer_ms,
  settle_wait_ms: sample.settle_wait_ms,
  followup_reducer_ms: sample.followup_reducer_ms,
  normalize_status_calls: sample.normalize_status_calls,
  normalize_account_calls: sample.normalize_account_calls,
  actions: sample.actions,
  followup_actions: sample.followup_actions,
  api_calls: sample.api_calls,
  relationship_requests: sample.relationship_requests,
  relationship_ids: sample.relationship_ids,
  filter_requests: sample.filter_requests,
  terminal: sample.terminal,
  mock_network: sample.mock_network,
});

const bucket = (samples) => {
  const layers = {};

  samples.forEach(sample => {
    layers[sample.path] = layers[sample.path] || {};
    layers[sample.path][sample.mode] = layers[sample.path][sample.mode] || {};
    layers[sample.path][sample.mode][sample.phase] = publicSample(sample);
  });
  return layers;
};

const displayRows = (sample) => displayContract(sample.state).rows;

export async function buildReport({ calls, pairs = 2, counters }) {
  const cases = [
    ['size_0', pageFixture(0)],
    ['size_1', pageFixture(1)],
    ['size_20', pageFixture(20)],
    ['size_40', pageFixture(40)],
    ['low_overlap_20', pageFixture(20, 20)],
    ['high_overlap_20', pageFixture(20, 2)],
    ['boosts_40', boostFixture()],
    ['quotes_4', quoteFixture()],
  ];
  const built = [];

  for (let index = 0; index < cases.length; index += 1) {
    built.push(await runCase(cases[index][0], cases[index][1], pairs, calls, counters));
  }

  return {
    runtime: REPORT_RUNTIME,
    mock_network: 'not_real_http',
    terminal: 'returned_promise_and_tracked_inflight',
    settle_wait_ms: 'time spent awaiting returned promises and tracked in-flight requests, excluding followup reducer time',
    measured: ['simulated_import', 'expandTimeline_compact_body', 'expandTimeline_array_fallback', 'simulated_history_0_1_many'],
    unmeasured: ['browser_side_by_side', 'issue_882_real_history_path', 'react_commit', 'browser_gc', 'peak_memory'],
    cases: built,
  };
}

async function runCase(name, fixture, pairs, calls, counters) {
  const samples = [];
  const states = {};

  for (let index = 0; index < pairs; index += 1) {
    const order = index % 2 === 0 ? ['nested', 'compact'] : ['compact', 'nested'];

    for (let modeIndex = 0; modeIndex < order.length; modeIndex += 1) {
      const mode = order[modeIndex];

      for (let viaIndex = 0; viaIndex < 2; viaIndex += 1) {
        const via = viaIndex === 0 ? 'simulated_import' : 'expandTimeline';
        const key = `${via}:${mode}`;
        const phase = states[key] ? 'warm_state' : 'cold_state';
        const sample = await measureSample({
          state: states[key] || createImportState(),
          mode,
          fixture,
          via,
          counters,
          calls,
        });
        sample.phase = phase;
        sample.order = order[0] === 'nested' ? 'ab' : 'ba';
        states[key] = sample.state;
        samples.push(sample);
      }
    }
  }

  const inserted = [0, Math.min(1, fixture.nested.length), Math.min(3, fixture.nested.length)];
  const history = [];

  for (let index = 0; index < inserted.length; index += 1) {
    const count = inserted[index];
    const sample = await measureSample({
      state: createImportState(),
      mode: 'nested',
      fixture,
      via: 'simulated_history',
      counters,
      calls,
      insertedIds: fixture.nested.slice(0, count).map(row => row.id),
    });
    history.push({
      inserted: count,
      normalize_status_calls: sample.normalize_status_calls,
      relationship_requests: sample.relationship_requests,
      api_calls: sample.api_calls,
      actions: sample.actions,
    });
  }

  const nested = samples.find(sample => sample.path === 'simulated_import' && sample.mode === 'nested' && sample.phase === 'cold_state');
  const compact = samples.find(sample => sample.path === 'simulated_import' && sample.mode === 'compact' && sample.phase === 'cold_state');

  return {
    name,
    count: fixture.nested.length,
    display_match: JSON.stringify(displayRows(nested)) === JSON.stringify(displayRows(compact)),
    layers: bucket(samples),
    history,
  };
}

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
import { List as ImmutableList } from 'immutable';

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

export const COMPARED_RELATIONSHIP_FIELDS = [
  'following', 'delivery_following', 'showing_reblogs', 'notifying', 'notifying_reblogs',
  'followed_by', 'blocking', 'blocked_by', 'muting', 'muting_notifications',
  'requested', 'requested_by', 'domain_blocking', 'endorsed', 'subscribing',
];

export function relationshipRow(id, overrides = {}) {
  return {
    id: String(id),
    following: false,
    delivery_following: false,
    showing_reblogs: false,
    notifying: false,
    notifying_reblogs: false,
    followed_by: false,
    account_subscribing: {},
    blocking: false,
    blocked_by: false,
    muting: false,
    muting_notifications: false,
    requested: false,
    requested_by: false,
    domain_blocking: false,
    endorsed: false,
    note: '',
    languages: null,
    ...overrides,
    id: String(id),
  };
}

const compactStatus = (status) => ({
  ...status,
  account: status.account.id,
  reblog: status.reblog ? status.reblog.id : null,
  quote_id: status.quote_id || (status.quote && status.quote.id) || null,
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
      relationships: accounts.map(item => relationshipRow(item.id)),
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
      quote_id: quoted.id,
    });
  }

  return envelope(nested, referenced);
}

const relationshipIds = (url) => Array.from(String(url).matchAll(/id\[\]=([^&]+)/g)).map(match => match[1]);

export async function measureSample({ state, mode, fixture, via, counters, calls, insertedIds, flush }) {
  const body = mode === 'compact' ? fixture.compact : fixture.nested;
  setBenchBody(body);
  const parsed = via === 'expandTimeline' ? null : parsePayload(JSON.stringify(body));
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
  const timeline = via === 'expandTimeline' ? 'bench' : 'home';

  return {
    path: via,
    mode,
    json_parse_ms: parsed ? parsed.json_parse_ms : null,
    json_parse_scope: via === 'expandTimeline' ? 'unmeasured_mock_returns_body_object' : 'harness_parse_of_fixture_text',
    sync_import_ms: run.import_ms,
    sync_reducer_ms: run.reducer_ms,
    followup_thunk_ms: run.followup_thunk_ms,
    followup_reducer_ms: run.followup_reducer_ms,
    async_elapsed_ms: run.async_elapsed_ms,
    async_unseparated_ms: run.async_unseparated_ms,
    async_elapsed_definition: run.async_elapsed_definition,
    normalize_status_calls: counters ? counters.status() - beforeStatus : null,
    normalize_account_calls: counters ? counters.account() - beforeAccount : null,
    actions: run.actions.length,
    action_types: run.actions,
    followup_actions: run.followup_actions,
    api_calls: seen.length,
    relationship_requests: relationships.length,
    relationship_ids: relationships.reduce((sum, call) => sum + relationshipIds(call.url).length, 0),
    filter_requests: filters.length,
    terminal: run.terminal,
    mock_network: 'not_real_http',
    view: viewContract(run.state, timeline),
    state: run.state,
  };
}

export function paired(left, right) {
  const diffs = [];

  left.forEach((value, index) => {
    if (typeof value === 'number' && typeof right[index] === 'number') {
      diffs.push(value - right[index]);
    }
  });

  return summarize(diffs);
}

export const REPORT_RUNTIME = 'jest_or_node_harness_not_a_browser_profile';
export const REPORT_PAIR_CAP = 40;
const METRICS = ['json_parse_ms', 'sync_import_ms', 'sync_reducer_ms', 'followup_thunk_ms', 'followup_reducer_ms', 'async_elapsed_ms', 'async_unseparated_ms', 'normalize_status_calls', 'normalize_account_calls', 'api_calls', 'relationship_requests', 'relationship_ids', 'filter_requests'];

const metricSummary = (values) => {
  const summary = summarize(values);

  if (summary.n) {
    summary.p95_note = 'reference_only';
  }

  return summary;
};

const publicSample = (sample) => ({
  path: sample.path,
  mode: sample.mode,
  phase: sample.phase,
  order: sample.order,
  pair: sample.pair,
  json_parse_ms: sample.json_parse_ms,
  json_parse_scope: sample.json_parse_scope,
  sync_import_ms: sample.sync_import_ms,
  sync_reducer_ms: sample.sync_reducer_ms,
  followup_thunk_ms: sample.followup_thunk_ms,
  followup_reducer_ms: sample.followup_reducer_ms,
  async_elapsed_ms: sample.async_elapsed_ms,
  async_unseparated_ms: sample.async_unseparated_ms,
  normalize_status_calls: sample.normalize_status_calls,
  normalize_account_calls: sample.normalize_account_calls,
  actions: sample.actions,
  api_calls: sample.api_calls,
  relationship_requests: sample.relationship_requests,
  relationship_ids: sample.relationship_ids,
  filter_requests: sample.filter_requests,
  terminal: sample.terminal,
  mock_network: sample.mock_network,
  view_match: sample.view_match,
});

function relationshipSnapshot(state, id) {
  const row = state.getIn(['relationships', id]);
  const snap = {};

  if (!row || typeof row.get !== 'function') {
    return snap;
  }

  COMPARED_RELATIONSHIP_FIELDS.forEach(field => {
    if (row.has(field)) {
      const value = row.get(field);
      snap[field] = value && typeof value.toJS === 'function' ? value.toJS() : value;
    }
  });
  return snap;
}

function viewContract(state, timeline) {
  const base = displayContract(state);
  const items = state.getIn(['timelines', timeline, 'items'], ImmutableList());
  const relationships = {};

  base.relationship_ids.forEach(id => {
    relationships[id] = relationshipSnapshot(state, id);
  });

  return {
    status_ids: base.status_ids,
    account_ids: base.account_ids,
    relationship_ids: base.relationship_ids,
    relationships,
    rows: base.rows,
    timeline_ids: items.map(id => String(id)).toArray(),
  };
}

export function requiredRelationshipIds(fixture) {
  const ids = new Set();

  (fixture.nested || []).forEach(status => {
    const source = status.reblog || status;
    if (source.account && source.account.id) {
      ids.add(String(source.account.id));
    }
    if (source.quote && source.quote.account && source.quote.account.id) {
      ids.add(String(source.quote.account.id));
    }
  });
  return ids;
}

export function boosterAuthorIds(fixture) {
  const ids = new Set();

  (fixture.nested || []).forEach(status => {
    if (status.reblog && status.account && status.account.id) {
      ids.add(String(status.account.id));
    }
  });
  return ids;
}

export function relationshipContractMatch(left, right, fixture) {
  const required = requiredRelationshipIds(fixture);
  const boosters = boosterAuthorIds(fixture);
  const leftIds = Object.keys(left || {});
  const rightIds = Object.keys(right || {});
  const missingRequired = Array.from(required).filter(id => !left[id] || !right[id]);
  const nestedExtra = leftIds.filter(id => !required.has(id));
  const compactOnly = rightIds.filter(id => !required.has(id));
  const compactExtra = compactOnly.filter(id => !boosters.has(id));
  const valueMismatch = Array.from(required).filter(id => left[id] && right[id] && !sameRelationship(left[id], right[id]));

  return {
    missing_required: missingRequired,
    nested_extra: nestedExtra,
    compact_extra: compactExtra,
    value_mismatch: valueMismatch,
    booster_only: compactOnly.filter(id => boosters.has(id)),
    match: missingRequired.length === 0 && nestedExtra.length === 0 && compactExtra.length === 0 && valueMismatch.length === 0,
  };
}

function sameRelationship(left, right) {
  return COMPARED_RELATIONSHIP_FIELDS.every(field => Object.prototype.hasOwnProperty.call(left, field)
    && Object.prototype.hasOwnProperty.call(right, field)
    && JSON.stringify(left[field]) === JSON.stringify(right[field]));
}

function viewsMatch(left, right, fixture) {
  const rows = JSON.stringify(left.rows) === JSON.stringify(right.rows);
  const statuses = JSON.stringify(left.status_ids) === JSON.stringify(right.status_ids);
  const accounts = JSON.stringify(left.account_ids) === JSON.stringify(right.account_ids);
  const timelines = JSON.stringify(left.timeline_ids) === JSON.stringify(right.timeline_ids);
  const relationships = relationshipContractMatch(left.relationships, right.relationships, fixture);

  return {
    rows,
    statuses,
    accounts,
    timelines,
    relationships: relationships.match,
    relationship_gap: relationships.booster_only,
    match: rows && statuses && accounts && timelines && relationships.match,
  };
}

const bucket = (samples) => {
  const layers = {};

  samples.forEach(sample => {
    if (sample.phase === 'warmup') {
      return;
    }

    layers[sample.path] = layers[sample.path] || {};
    layers[sample.path][sample.mode] = layers[sample.path][sample.mode] || {};
    const box = layers[sample.path][sample.mode][sample.phase] || { recorded: [] };
    box.recorded.push(sample);
    layers[sample.path][sample.mode][sample.phase] = box;
  });

  Object.keys(layers).forEach(path => {
    Object.keys(layers[path]).forEach(mode => {
      Object.keys(layers[path][mode]).forEach(phase => {
        const recorded = layers[path][mode][phase].recorded;
        const success = recorded.filter(sample => sample.cohort === 'equivalent');
        const summary = {};
        METRICS.forEach(metric => {
          summary[metric] = metricSummary(success.map(row => row[metric]));
        });
        layers[path][mode][phase] = {
          n: success.length,
          recorded_n: recorded.length,
          incomplete: recorded.filter(sample => isTerminalIncomplete(sample)).length,
          failed: recorded.filter(sample => sample.cohort === 'failed').length,
          inequivalent: recorded.filter(sample => sample.cohort === 'inequivalent').length,
          orders: success.map(row => row.order),
          summary,
          samples: success.map(publicSample),
        };
      });
    });
  });

  return layers;
};

function pairedByPhase(samples) {
  const result = {};

  ['simulated_import', 'expandTimeline'].forEach(path => {
    ['cold_state', 'warm_state'].forEach(phase => {
      const nested = samples.filter(sample => sample.path === path && sample.mode === 'nested' && sample.phase === phase && sample.cohort === 'equivalent');
      const compact = samples.filter(sample => sample.path === path && sample.mode === 'compact' && sample.phase === phase && sample.cohort === 'equivalent');
      const byPair = {};
      compact.forEach(sample => {
        byPair[sample.pair] = sample;
      });
      const aligned = nested.filter(sample => byPair[sample.pair]);
      const block = {};
      METRICS.forEach(metric => {
        block[metric] = paired(aligned.map(sample => sample[metric]), aligned.map(sample => byPair[sample.pair][metric]));
        if (block[metric].n) {
          block[metric].p95_note = 'reference_only';
        }
      });
      result[path] = result[path] || {};
      result[path][phase] = block;
    });
  });

  return result;
}

export async function buildReport({ calls, pairs = 20, warmup = 2, counters }) {
  const measured = Math.min(Math.max(pairs, 1), REPORT_PAIR_CAP);
  const warmups = Math.min(Math.max(warmup, 0), 5);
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
    built.push(await runCase(cases[index][0], cases[index][1], measured, warmups, calls, counters));
  }

  return {
    runtime: REPORT_RUNTIME,
    fetch_shape: 'full_page_fixture_not_since_id',
    mock_network: 'not_real_http',
    pairs: measured,
    warmup_pairs: warmups,
    p95_note: 'reference_only',
    async_elapsed_ms: 'wall of returned promises and tracked in-flight work, including mock wait and response-handler CPU. Not a pure wait.',
    followup_thunk_ms: 'CPU inside dispatched thunks after the response, excluding reducer time. importFetchedAccounts normalizes before dispatch, so that part stays in async_unseparated_ms.',
    json_parse_scope: 'harness parse of fixture text for simulated import. expandTimeline mock returns the object, so its parse is unmeasured.',
    compared_fields: 'status rows including quote_id, timeline ids, and relationship booleans plus subscribing after the reducer. note and languages are not compared. Not full Redux equality.',
    measured: ['simulated_import', 'expandTimeline_compact_body', 'expandTimeline_array_fallback', 'simulated_history_0_1_many'],
    unmeasured: ['browser_side_by_side', 'issue_882_real_history_path', 'react_commit', 'browser_gc', 'peak_memory', 'expandTimeline_response_json_parse'],
    cases: built,
  };
}

async function runPhase(samples, fixture, phase, count, calls, counters, prefilled) {
  for (let index = 0; index < count; index += 1) {
    const order = index % 2 === 0 ? ['nested', 'compact'] : ['compact', 'nested'];

    for (let modeIndex = 0; modeIndex < order.length; modeIndex += 1) {
      const mode = order[modeIndex];

      for (let viaIndex = 0; viaIndex < 2; viaIndex += 1) {
        const via = viaIndex === 0 ? 'simulated_import' : 'expandTimeline';
        const warmKey = `${via}:${mode}`;
        const prefillFailed = phase === 'warm_state' && !Object.prototype.hasOwnProperty.call(prefilled, warmKey);
        const sample = await measureSample({
          state: phase === 'warm_state' && !prefillFailed ? prefilled[warmKey] : createImportState(),
          mode,
          fixture,
          via,
          counters,
          calls,
        });
        sample.phase = phase === 'warmup' ? 'warmup' : phase;
        sample.order = order[0] === 'nested' ? 'ab' : 'ba';
        sample.pair = `${sample.phase}-${index}`;
        sample.prefill_failed = prefillFailed;
        samples.push(sample);
      }
    }
  }
}

async function prefillStates(fixture, calls, counters) {
  const prefilled = {};
  const vias = ['simulated_import', 'expandTimeline'];
  const modes = ['nested', 'compact'];
  let incomplete = 0;

  for (let viaIndex = 0; viaIndex < vias.length; viaIndex += 1) {
    for (let modeIndex = 0; modeIndex < modes.length; modeIndex += 1) {
      const via = vias[viaIndex];
      const mode = modes[modeIndex];
      const sample = await measureSample({
        state: createImportState(),
        mode,
        fixture,
        via,
        counters,
        calls,
      });
      if (sample.terminal !== 'returned_promise_and_tracked_inflight' || hasFailureAction(sample)) {
        incomplete += 1;
      } else {
        prefilled[`${via}:${mode}`] = sample.state;
      }
    }
  }

  return { prefilled, incomplete };
}

const TERMINAL_OK = 'returned_promise_and_tracked_inflight';

export function isTerminalIncomplete(sample) {
  return !sample || sample.terminal !== TERMINAL_OK;
}

export function pairCohort(left, right) {
  const failed = hasFailureAction(left) || hasFailureAction(right) || left.prefill_failed || right.prefill_failed;
  const terminalOk = left.terminal === TERMINAL_OK && right.terminal === TERMINAL_OK;
  if (!terminalOk || failed) {
    return 'failed';
  }
  if (!left.view_match || !left.view_match.match) {
    return 'inequivalent';
  }
  return 'equivalent';
}

function hasFailureAction(sample) {
  return (sample.action_types || []).some(type => String(type).endsWith('_FAIL'));
}

async function runCase(name, fixture, pairs, warmup, calls, counters) {
  const samples = [];

  if (warmup > 0) {
    await runPhase(samples, fixture, 'warmup', warmup, calls, counters, {});
  }
  await runPhase(samples, fixture, 'cold_state', pairs, calls, counters, {});
  const filled = await prefillStates(fixture, calls, counters);
  await runPhase(samples, fixture, 'warm_state', pairs, calls, counters, filled.prefilled);

  samples.forEach(sample => {
    const partner = samples.find(other => other.pair === sample.pair && other.path === sample.path && other.mode !== sample.mode && other.phase === sample.phase);
    if (!partner || sample.mode !== 'nested') {
      return;
    }
    const view = viewsMatch(sample.view, partner.view, fixture);
    sample.view_match = view;
    partner.view_match = view;
    const cohort = pairCohort(sample, partner);
    sample.cohort = cohort;
    partner.cohort = cohort;
  });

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
      terminal: sample.terminal,
      failed: hasFailureAction(sample),
    });
  }

  const compared = samples.filter(sample => sample.mode === 'nested' && sample.view_match && (sample.cohort === 'equivalent' || sample.cohort === 'inequivalent'));
  const incomplete = samples.filter(sample => sample.terminal !== 'returned_promise_and_tracked_inflight');

  return {
    name,
    count: fixture.nested.length,
    fetch_shape: 'full_page_fixture_not_since_id',
    relationship_gap: name === 'boosts_40' ? 'compact_relationships_may_include_only_booster_wrapper_authors' : null,
    display_compared: compared.length,
    display_mismatches: compared.filter(sample => sample.cohort === 'inequivalent').length,
    inequivalent: samples.filter(sample => sample.mode === 'nested' && sample.cohort === 'inequivalent').length,
    failed: samples.filter(sample => sample.mode === 'nested' && sample.cohort === 'failed').length,
    incomplete: incomplete.length,
    prefill_incomplete: filled.incomplete,
    layers: bucket(samples),
    paired: pairedByPhase(samples),
    history,
  };
}

import { expandTimeline } from '../actions/timelines';

import {
  importCompact,
  importHistoryFresh,
  importNested,
  parsePayload,
  runDispatch,
  settleRun,
  summarize,
} from './compact_rest_benchmark';

let benchBody = null;

export function setBenchBody(body) {
  benchBody = body;
}

export function getBenchBody() {
  return benchBody;
}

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

export function pageFixture(count) {
  const nested = [];

  for (let index = 0; index < count; index += 1) {
    const authorId = String(10 + index);
    nested.push({
      id: String(1000 + index),
      content: `<p>body ${index}</p>`,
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
  }

  const accounts = [];
  const seen = new Set();
  nested.forEach(status => {
    if (!seen.has(status.account.id)) {
      seen.add(status.account.id);
      accounts.push(status.account);
    }
  });

  return {
    nested,
    compact: {
      statuses: nested.map(status => ({ ...status, account: status.account.id })),
      referenced_statuses: [],
      accounts,
      relationships: accounts.map(item => ({ id: item.id, following: false, followed_by: false, blocking: false, blocked_by: false, muting: false })),
    },
  };
}

export async function measureSample({ state, mode, fixture, via, counters }) {
  const body = mode === 'compact' ? fixture.compact : fixture.nested;
  setBenchBody(body);
  const parsed = parsePayload(JSON.stringify(body));
  const beforeStatus = counters ? counters.status() : null;
  const beforeAccount = counters ? counters.account() : null;
  const run = runDispatch(state, (dispatch) => {
    if (via === 'expandTimeline') {
      return dispatch(expandTimeline('bench', '/api/v1/timelines/home', {}, () => {}));
    }

    if (via === 'simulated_history') {
      importHistoryFresh(dispatch, fixture.nested, []);
      return null;
    }

    if (mode === 'compact') {
      importCompact(dispatch, parsed.value);
    } else {
      importNested(dispatch, parsed.value);
    }

    return null;
  });
  await settleRun(run);

  return {
    path: via,
    mode,
    json_parse_ms: parsed.json_parse_ms,
    sync_import_ms: run.import_ms,
    sync_reducer_ms: run.reducer_ms,
    followup_import_ms: run.followup_import_ms,
    followup_reducer_ms: run.followup_reducer_ms,
    normalize_status_calls: counters ? counters.status() - beforeStatus : null,
    normalize_account_calls: counters ? counters.account() - beforeAccount : null,
    actions: run.actions.length,
    followup_actions: run.followup_actions,
    mock_network: 'not_real_http',
    state: run.state,
  };
}

export function paired(left, right) {
  return summarize(left.map((value, index) => value - right[index]));
}

export const REPORT_RUNTIME = 'jest_or_node_harness_not_a_browser_profile';

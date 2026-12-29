const mockGet = jest.fn(() => Promise.resolve({ data: [] }));

jest.mock('../../api', () => ({
  __esModule: true,
  default: () => ({
    get: (...args) => mockGet(...args),
  }),
  getLinks: () => ({ refs: [] }),
}));

jest.mock('../../initial_state', () => ({
  expandSpoilers: false,
  autoPlayEmoji: false,
  me: '1',
}));

import * as normalizer from '../../actions/importer/normalizer';
import { fromJS } from 'immutable';

import {
  RUNTIME,
  countActions,
  createImportState,
  displayContract,
  importCompact,
  importHistoryFresh,
  importNested,
  parsePayload,
  placePrimary,
  runDispatch,
  summarize,
} from '../compact_rest_benchmark';

const account = (id) => ({
  id,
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

const status = (id, overrides = {}) => ({
  id,
  content: `<p>body ${id}</p>`,
  spoiler_text: '',
  visibility: 'public',
  sensitive: false,
  language: 'en',
  updated_at: '2026-01-01T00:00:00.000Z',
  emojis: [],
  media_attachments: [],
  mentions: [],
  tags: [],
  account: account('10'),
  reblog: null,
  quote: null,
  ...overrides,
});

const relationship = {
  id: '10',
  following: true,
  followed_by: false,
  blocking: false,
  blocked_by: false,
  muting: false,
  requested: false,
  domain_blocking: false,
  showing_reblogs: true,
  notifying: false,
};

const quoted = status('101', { account: account('11') });
const quoting = status('100', { account: account('10'), quote_id: '101', quote: quoted });

const compactPayload = {
  statuses: [{
    ...quoting,
    account: '10',
    quote: '101',
  }],
  referenced_statuses: [{
    ...quoted,
    account: '11',
  }],
  accounts: [account('10'), account('11')],
  relationships: [relationship, { ...relationship, id: '11', following: false }],
};

function relationshipCalls() {
  return mockGet.mock.calls.filter(call => String(call[0]).includes('/api/v1/accounts/relationships'));
}

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

beforeEach(() => {
  mockGet.mockReset();
  mockGet.mockImplementation((url) => {
    if (String(url).includes('/api/v1/accounts/relationships')) {
      return Promise.resolve({ data: [relationship, { ...relationship, id: '11', following: false }] });
    }

    return Promise.resolve({ data: [] });
  });
  jest.spyOn(normalizer, 'normalizeStatus');
  jest.spyOn(normalizer, 'normalizeAccount');
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('compact REST web benchmark', () => {
  it('matches the shared percentile definition', () => {
    const summary = summarize([1, 2, 3, 4, 10]);

    expect(summary.n).toBe(5);
    expect(summary.median).toBe(3);
    expect(summary.p95).toBe(10);
    expect(summary.mean).toBe(4);
    expect(summary.variance).toBe(12.5);
    expect(summary.p95_note).toBe('small_sample_reference_only');
    expect(summarize([])).toEqual({ n: 0 });
  });

  it('imports compact and nested into the same display contract', async () => {
    normalizer.normalizeStatus.mockClear();
    normalizer.normalizeAccount.mockClear();
    const compactRun = runDispatch(createImportState(), dispatch => {
      importCompact(dispatch, compactPayload);
      placePrimary(dispatch, 'home', compactPayload.statuses);
    });
    const nestedRun = runDispatch(createImportState(), dispatch => {
      importNested(dispatch, [quoting]);
      placePrimary(dispatch, 'home', [quoting]);
    });

    await flush();
    const nestedAfterGet = runDispatch(nestedRun.state, () => {});

    expect(compactRun.runtime).toBe(RUNTIME);
    expect(relationshipCalls()).toHaveLength(1);
    expect(String(relationshipCalls()[0][0])).toContain('id[]=10');
    expect(String(relationshipCalls()[0][0])).toContain('id[]=11');
    expect(countActions(compactRun.actions).RELATIONSHIPS_FETCH_SUCCESS).toBe(1);
    expect(compactRun.actions.filter(type => type === 'RELATIONSHIPS_FETCH_REQUEST')).toHaveLength(0);
    expect(normalizer.normalizeStatus).toHaveBeenCalled();
    expect(normalizer.normalizeAccount.mock.calls.length).toBeGreaterThan(0);
    expect(displayContract(compactRun.state).timeline_ids).toEqual(['100']);
    expect(displayContract(compactRun.state).status_ids).toEqual(displayContract(nestedAfterGet.state).status_ids);
    expect(displayContract(compactRun.state).rows).toEqual(displayContract(nestedAfterGet.state).rows);
    expect(displayContract(compactRun.state).relationship_ids).toEqual(['10', '11']);
    expect(displayContract(nestedAfterGet.state).relationship_ids).toEqual(['10', '11']);
    expect(compactRun.import_ms).toEqual(expect.any(Number));
    expect(compactRun.reducer_ms).toEqual(expect.any(Number));
    expect(compactRun.phases_sum_ms).toBeCloseTo(compactRun.import_ms + compactRun.reducer_ms);
  });

  it('keeps JSON.parse out of the import clock', () => {
    const text = JSON.stringify(compactPayload);
    const parsed = parsePayload(text);
    const imported = runDispatch(createImportState(), dispatch => importCompact(dispatch, parsed.value));

    expect(parsed.json_parse_ms).toEqual(expect.any(Number));
    expect(imported.import_ms).toEqual(expect.any(Number));
    expect(parsed).not.toHaveProperty('import_ms');
    expect(imported).not.toHaveProperty('json_parse_ms');
    expect(displayContract(imported.state).status_ids).toEqual(['100', '101']);
  });

  it('does not request relationships that are already loaded', async () => {
    const first = runDispatch(createImportState(), dispatch => importNested(dispatch, [quoting]));
    await flush();
    mockGet.mockClear();
    const second = runDispatch(first.state, dispatch => importNested(dispatch, [quoting]));
    await flush();

    expect(relationshipCalls()).toHaveLength(0);
    expect(displayContract(second.state).rows).toEqual(displayContract(first.state).rows);
    expect(normalizer.normalizeStatus).toHaveBeenCalled();
  });

  it('sends duplicate authors once', async () => {
    const second = status('102', { account: account('10') });
    runDispatch(createImportState(), dispatch => importNested(dispatch, [quoting, second]));
    await flush();
    const ids = String(relationshipCalls()[0][0]).match(/id\[\]=10/g);

    expect(ids).toHaveLength(1);
  });

  it('imports only inserted history rows and does not fetch relationships', () => {
    const page = [status('100'), status('101', { account: account('11') }), status('102')];
    const none = runDispatch(createImportState(), dispatch => {
      expect(importHistoryFresh(dispatch, page, [])).toBe(0);
    });
    const one = runDispatch(createImportState(), dispatch => {
      expect(importHistoryFresh(dispatch, page, ['101'])).toBe(1);
    });
    const many = runDispatch(createImportState(), dispatch => {
      expect(importHistoryFresh(dispatch, page, ['100', '102'])).toBe(2);
    });

    expect(none.actions).toEqual([]);
    expect(countActions(one.actions).STATUSES_IMPORT).toBe(1);
    expect(displayContract(one.state).status_ids).toEqual(['101']);
    expect(displayContract(many.state).status_ids).toEqual(['100', '102']);
    expect(relationshipCalls()).toHaveLength(0);
  });

  it('keeps a translation when the same body is imported again', () => {
    const first = runDispatch(createImportState(), dispatch => importNested(dispatch, [status('100')]));
    const withTranslation = first.state.setIn(['statuses', '100', 'translation'], fromJS({ content: '<p>translated</p>' }));
    const second = runDispatch(withTranslation, dispatch => importNested(dispatch, [status('100')]));

    expect(displayContract(second.state).rows[0].has_translation).toBe(true);
  });

  it('counts a filter revalidation when the baseline is loaded', async () => {
    jest.useFakeTimers();
    const filtered = status('100', {
      filtered: [{ filter: '15', keyword_matches: ['kw'] }],
    });
    const state = createImportState({ filterMatches: fromJS({ baseline: true }) });
    runDispatch(state, dispatch => importNested(dispatch, [filtered]));
    jest.runOnlyPendingTimers();
    jest.runOnlyPendingTimers();
    await Promise.resolve();

    const filterCalls = mockGet.mock.calls.filter(call => String(call[0]).includes('/api/v2/filters'));
    expect(filterCalls).toHaveLength(1);
    jest.useRealTimers();
  });
});

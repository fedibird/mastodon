import { fromJS } from 'immutable';

import api from 'mastodon/api';

import { emojiMuteProjectionGeneration } from '../emoji_mute_store';
import { bindEmojiMuteFetchGeneration, currentEmojiMuteFetchGeneration } from '../emoji_mute_fetch_stamp';

// Uses the real API client. The adapter stands in for the network so the
// request and response interceptors still run.
describe('emoji mute fetch generation on the real API client', () => {
  let generation;

  beforeEach(() => {
    generation = 2;
    bindEmojiMuteFetchGeneration(() => generation);
  });

  afterEach(() => {
    bindEmojiMuteFetchGeneration(() => emojiMuteProjectionGeneration());
  });

  const status = (id, extra = {}) => ({
    id,
    account: { id: '1' },
    created_at: '2026-12-05T00:00:00.000Z',
    content: `<p>${id}</p>`,
    visibility: 'public',
    ...extra,
  });

  const get = (url, data) => {
    let release;
    const gate = new Promise(resolve => {
      release = resolve;
    });
    const pending = api(() => fromJS({ meta: { access_token: 'token' } })).get(url, {
      adapter: config => gate.then(() => ({
        data,
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      })),
    });

    return { pending, release };
  };

  it('stamps status payloads with the generation captured when the request started', async () => {
    const timeline = [status('top', { reblog: status('boost'), quote: status('quote') })];
    const compact = {
      statuses: {
        statuses: [status('hit')],
        referenced_statuses: [status('ref', { reblog: status('ref-boost') })],
        accounts: [],
        relationships: [],
      },
      accounts: [],
      hashtags: [],
    };
    const conversations = [{ id: 'c1', accounts: [], last_status: status('last') }];
    const notifications = [{
      id: 'n1',
      type: 'mention',
      created_at: '2026-12-05T00:00:00.000Z',
      account: { id: '1' },
      status: status('mentioned'),
    }];
    const announcements = [{
      id: 'a1',
      content: '<p>hello</p>',
      published: true,
      all_day: false,
      mentions: [],
      statuses: [],
      tags: [],
      emojis: [],
      reactions: [],
    }];
    const started = [
      get('/api/v1/timelines/home', timeline),
      get('/api/v2/search', compact),
      get('/api/v1/conversations', conversations),
      get('/api/v1/notifications', notifications),
      get('/api/v1/announcements', announcements),
    ];

    await Promise.resolve();
    generation = 9;
    started.forEach(item => item.release());

    const [home, search, talks, notes, notices] = await Promise.all(started.map(item => item.pending));

    expect(home.data[0].emoji_mute_fetch_generation).toBe(2);
    expect(home.data[0].reblog.emoji_mute_fetch_generation).toBe(2);
    expect(home.data[0].quote.emoji_mute_fetch_generation).toBe(2);
    expect(search.data.statuses.statuses[0].emoji_mute_fetch_generation).toBe(2);
    expect(search.data.statuses.referenced_statuses[0].emoji_mute_fetch_generation).toBe(2);
    expect(search.data.statuses.referenced_statuses[0].reblog.emoji_mute_fetch_generation).toBe(2);
    expect(talks.data[0].emoji_mute_fetch_generation).toBeUndefined();
    expect(talks.data[0].last_status.emoji_mute_fetch_generation).toBe(2);
    expect(notes.data[0].emoji_mute_fetch_generation).toBeUndefined();
    expect(notes.data[0].status.emoji_mute_fetch_generation).toBe(2);
    expect(notices.data[0].emoji_mute_fetch_generation).toBeUndefined();
    expect(notices.data[0].content).toBe('<p>hello</p>');
    expect(currentEmojiMuteFetchGeneration()).toBe(9);
  });
});

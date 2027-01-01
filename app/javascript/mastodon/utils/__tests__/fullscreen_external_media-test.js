import { fromJS, List } from 'immutable';
import { externalMediaItem, externalPlayerUrl } from '../fullscreen_external_media';
import { mediaRowsForStatuses } from '../timeline_layout';
import { mediaTimelineSequence } from '../media_timeline_sequence';

jest.mock('mastodon/initial_state', () => ({ me: 'me' }));

const youtube = {
  type: 'video', url: 'https://youtu.be/abcdefghijk',
  html: '<iframe src="https://www.youtube.com/embed/abcdefghijk?autoplay=1"></iframe>',
  title: 'Video', image: '/cached-thumb', width: 640, height: 360,
};
const story = (card = youtube, extra = {}) => fromJS({ id: '1', account: 'other', media_attachments: [], card, ...extra });

it.each([
  [youtube, 'https://www.youtube-nocookie.com/embed/abcdefghijk'],
  [{ type: 'video', url: 'https://video.example/w/abc', html: '<iframe src="https://video.example/videos/embed/abc?autoplay=1"></iframe>' }, 'https://video.example/videos/embed/abc'],
  [{ type: 'video', url: 'https://vimeo.com/123', html: '<iframe src="https://player.vimeo.com/video/123"></iframe>' }, 'https://player.vimeo.com/video/123'],
])('uses only recognized HTTPS player endpoints and drops autoplay', (card, expected) => {
  expect(externalPlayerUrl(fromJS(card), 'https://fedibird.example')).toBe(expected);
});

it.each([
  '<iframe src="javascript:alert(1)"></iframe>',
  '<iframe src="https://www.youtube.com.evil.example/embed/abcdefghijk"></iframe>',
  '<iframe src="http://www.youtube.com/embed/abcdefghijk"></iframe>',
  '<iframe src="https://127.0.0.1/videos/embed/abc"></iframe>',
  '<iframe src="https://www.youtube.com/embed/abcdefghijk"></iframe><iframe src="https://evil.example"></iframe>',
  '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  '<video src="https://example.com/media.mp4"></video>',
])('rejects unsupported or unsafe iframe HTML without injecting it', html => {
  expect(externalPlayerUrl(fromJS({ ...youtube, html }), 'https://fedibird.example')).toBeNull();
  expect(document.querySelector('iframe')).toBeNull();
});

it('rejects a same-origin player and retains unsupported cards as links only', () => {
  const card = fromJS({ type: 'video', url: 'https://fedibird.example/w/abc', html: '<iframe src="https://fedibird.example/videos/embed/abc"></iframe>' });
  expect(externalPlayerUrl(card, 'https://fedibird.example')).toBeNull();
  expect(externalMediaItem(story(card.toJS())).get('type')).toBe('external_video');
  expect(externalMediaItem(story(youtube, { quote_id: '2' }))).toBeNull();
  expect(externalMediaItem(story({ type: 'link', url: 'https://example.com/' }))).toBeNull();
  expect(externalMediaItem(story({ ...youtube, url: 'javascript:alert(1)' }))).toBeNull();
});

it('includes external cards only in fullscreen media rows; native image modal sequence stays unchanged', () => {
  const statuses = fromJS({
    1: story().toJS(),
    2: { id: '2', media_attachments: [{ id: 'image', type: 'image' }] },
    3: { id: '3', reblog: '1' },
  });
  const ids = List(['1', '2', '3']);
  expect(mediaRowsForStatuses(ids, statuses).map(row => row.key)).toEqual(['media:2:0:image']);
  const rows = mediaRowsForStatuses(ids, statuses, true);
  expect(rows.map(row => row.key)).toEqual(['external:1', 'media:2:0:image', 'external:3']);
  const sequence = mediaTimelineSequence(rows, statuses);
  expect(sequence.media.map(item => item.get('id')).toJS()).toEqual(['image']);
  expect(Object.keys(sequence.external)).toEqual(['external:1', 'external:3']);
  expect(sequence.external['external:3'].statusId).toBe('1');
});

it('conceals CW and sensitive cards, handles row-specific reveal and never promotes hidden filters', () => {
  const statuses = fromJS({ 1: story(youtube, { spoiler_text: 'CW' }).toJS(), 2: story(youtube, { id: '2', sensitive: true }).toJS() });
  const rows = mediaRowsForStatuses(List(['1', '2']), statuses, true);
  expect(Object.keys(mediaTimelineSequence(rows, statuses).external)).toEqual([]);
  expect(Object.keys(mediaTimelineSequence(rows, statuses, 'hide_sensitive', { revealedMediaKeys: new Set(['external:1']) }).external)).toEqual(['external:1']);
  expect(Object.keys(mediaTimelineSequence(rows, statuses, 'hide_all').external)).toEqual([]);
  expect(Object.keys(mediaTimelineSequence(rows, statuses, 'show_all').external)).toEqual(['external:1', 'external:2']);
  const filtered = statuses.setIn(['1', 'filtered'], fromJS([{ filter: { id: 'f' } }]));
  // The active filter shape used by the status/media selectors.
  const filters = fromJS({ f: { context: ['public'], filter_action: 'hide' } });
  expect(Object.keys(mediaTimelineSequence(rows, filtered, 'show_all', { filters, matches: fromJS({ entries: { 1: { resultGeneration: 0, filterIds: ['f'] } } }), revealedFilterStatusIds: new Set(['1']) }).external)).toEqual(['external:2']);
});

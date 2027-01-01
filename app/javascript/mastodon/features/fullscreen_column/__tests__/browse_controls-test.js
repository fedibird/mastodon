import React from 'react';
import { fromJS } from 'immutable';
import { IntlProvider } from 'react-intl';
import { fireEvent, render, screen } from '@testing-library/react';
import Bar from '../components/bar';
import { BrowseProvider, PostAlt } from '../components/browse_controls';
import Gallery, { fittedThumbnailWidth, thumbnailRatio } from '../components/gallery';
import MediaPrefetch from '../prefetch';
import { accountMediaTimelineSequence } from 'mastodon/utils/media_timeline_sequence';

jest.mock('mastodon/initial_state', () => ({ me: 'reader' }));
jest.mock('mastodon/components/icon', () => jest.fn(props => <span data-icon={props.id} />));
jest.mock('mastodon/components/emoji_muted_html', () => ({
  EmojiMutedPlain: jest.fn(props => props.plain),
}));

const onBrowse = jest.fn();
const controls = {
  onMediaShape: jest.fn(), onMediaSize: jest.fn(), onScale: jest.fn(),
  onReaderSize: jest.fn(), onMediaVisibility: jest.fn(), onClose: jest.fn(),
};
const attachments = fromJS([
  { id: 'p1', type: 'image', description: 'Beach', url: '/beach', status: { id: 'a', sensitive: true } },
  { id: 'p2', type: 'image', description: 'Tower', url: '/tower', status: { id: 'b' }, meta: { original: { aspect: 0.3 } } },
]);

const view = (appearance, policy = 'hide_sensitive', mode = 'grid') => (
  <IntlProvider locale='en'>
    <BrowseProvider
      onBrowse={onBrowse} presentation={fromJS({
        appearance, mediaVisibility: policy, scale: 'small', mediaSize: 'medium',
        readerSize: 'large', mediaShape: 'original', selectedMedia: 'p1', browseMode: mode,
      })}
    >
      <Bar {...controls} supportsStatusLayout supportsMediaControls appearance={appearance} columns={2} />
      {appearance === 'media' ? (
        <div className='scrollable'>
          <Gallery shape='original' size='medium' sequence={accountMediaTimelineSequence(attachments, policy)}>
            {attachments.map(item => <Tile key={item.get('id')} attachment={item} />)}
          </Gallery>
        </div>
      ) : (
        <>
          <PostAlt id='a' media={attachments.take(1)} />
          <PostAlt id='b' media={attachments.skip(1)} />
        </>
      )}
    </BrowseProvider>
  </IntlProvider>
);

const Tile = () => <button className='timeline-media-tile__open' type='button'>Tile</button>;

beforeEach(() => {
  localStorage.clear();
  jest.clearAllMocks();
});

it.each(['normal', 'card', 'media'])('exposes all three visibility choices directly in %s', appearance => {
  const { container, rerender } = render(view(appearance));
  const group = screen.getByRole('group', { name: 'Sensitive media' });
  const normal = screen.getByRole('button', { name: 'Normal' });
  expect(normal).toHaveAttribute('aria-pressed', 'true');
  expect(Array.from(normal.querySelectorAll('[data-icon]'), icon => icon.dataset.icon)).toEqual(['eye', 'eye-slash']);
  expect(group.querySelectorAll('button')).toHaveLength(3);
  expect(container.querySelector('details')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  fireEvent.click(normal);
  fireEvent.click(screen.getByRole('button', { name: 'Hide all media' }));
  expect(controls.onMediaVisibility.mock.calls).toEqual([['show_all'], ['hide_sensitive'], ['hide_all']]);
  rerender(view(appearance, 'hide_all'));
  expect(screen.getByRole('button', { name: 'Hide all media' })).toHaveAttribute('aria-pressed', 'true');
});

it('keeps local exceptions per post, resets them in bulk and remembers only the global preference', () => {
  const first = render(view('normal'));
  const local = () => screen.getAllByLabelText('Image descriptions for this post');
  fireEvent.click(local()[0]);
  expect(screen.getByText('Beach')).toBeInTheDocument();
  expect(screen.queryByText('Tower')).toBeNull();
  fireEvent.click(screen.getByLabelText('Show all image descriptions'));
  expect(local().map(el => el.getAttribute('aria-pressed'))).toEqual(['true', 'true']);
  fireEvent.click(local()[1]);
  first.rerender(view('card'));
  expect(screen.getByText('Beach')).toBeInTheDocument();
  expect(screen.queryByText('Tower')).toBeNull();
  fireEvent.click(screen.getByLabelText('Hide all image descriptions'));
  expect(local().map(el => el.getAttribute('aria-pressed'))).toEqual(['false', 'false']);
  fireEvent.click(screen.getByLabelText('Show all image descriptions'));
  fireEvent.click(local()[0]);
  first.unmount();
  render(view('normal'));
  expect(local().map(el => el.getAttribute('aria-pressed'))).toEqual(['true', 'true']);
});

it('drops a previously selected sensitive preview immediately and opens a tall image in the reader', () => {
  const { container, rerender } = render(view('media', 'show_all', 'preview'));
  const image = () => container.querySelector('.fullscreen-gallery__image img');
  expect(image()).toHaveAttribute('src', '/beach');
  fireEvent.click(screen.getByLabelText('Next image'));
  expect(onBrowse).toHaveBeenCalledWith('preview', 'p2');
  rerender(view('media', 'hide_sensitive', 'preview'));
  expect(image()).toHaveAttribute('src', '/tower');
  rerender(view('media', 'hide_all', 'preview'));
  expect(image()).toBeNull();
  rerender(view('media'));
  fireEvent.click(screen.getAllByText('Tile')[1]);
  expect(onBrowse).toHaveBeenCalledWith('read', 'p2');
});

it('navigates distinct occurrences of a boosted image in preview and reader', () => {
  const keys = ['media:boost:0:p2', 'media:b:0:p2', 'media:a:0:p1'];
  const sequence = {
    media: fromJS([attachments.last(), attachments.last(), attachments.first()]),
    statusIds: fromJS(['b', 'b', 'a']),
    positions: Object.fromEntries(keys.map((key, index) => [key, index])),
  };
  const gallery = (selectedMedia, browseMode = 'preview') => (
    <IntlProvider locale='en'>
      <BrowseProvider onBrowse={onBrowse} presentation={fromJS({ selectedMedia, browseMode })}>
        <div className='scrollable'>
          <Gallery shape='original' size='medium' sequence={sequence}>
            {keys.map(key => <div key={key}><Tile mediaRowKey={key} /></div>)}
          </Gallery>
        </div>
      </BrowseProvider>
    </IntlProvider>
  );
  const { rerender, container } = render(gallery('p2'));
  const next = () => fireEvent.click(screen.getByLabelText('Next image'));
  next();
  expect(onBrowse).toHaveBeenLastCalledWith('preview', keys[1]);
  rerender(gallery(keys[1]));
  next();
  expect(onBrowse).toHaveBeenLastCalledWith('preview', keys[2]);
  fireEvent.click(screen.getByLabelText('Previous image'));
  expect(onBrowse).toHaveBeenLastCalledWith('preview', keys[0]);
  rerender(gallery(keys[0], 'read'));
  container.querySelectorAll('[data-attachment]')[1].getBoundingClientRect = () => ({ bottom: 120 });
  next();
  expect(onBrowse).toHaveBeenLastCalledWith('read', keys[2]);
});

it('fits one more thumbnail only near a grid boundary, including landscape photos', () => {
  expect(fittedThumbnailWidth(1000, 326)).toBe(326);
  expect(fittedThumbnailWidth(960, 326)).toBe(313);
  expect(fittedThumbnailWidth(870, 326)).toBe(326);
  expect(fittedThumbnailWidth(960, 489)).toBe(475);
  expect(fittedThumbnailWidth(796, 489)).toBe(489);
});

it('limits only extreme thumbnail ratios in original mode', () => {
  expect([0.1, 0.75, 1.77, 4].map(value => thumbnailRatio(value, true))).toEqual([0.5, 0.75, 1.77, 2.4]);
  expect(thumbnailRatio(0.75, false)).toBe(1);
});

it('fills up to three pages without repeating a cursor or advancing during a request', () => {
  const fill = new MediaPrefetch();
  const load = jest.fn();
  const node = document.createElement('div');
  Object.defineProperty(node, 'clientHeight', { value: 900 });
  fill.attach(node, jest.fn());
  const check = (cursor, options) => fill.check({ cursor, hasMore: true, load, ...options });
  check('1', { blocked: true });
  check('1', { loading: true });
  check('1', { hasMore: false });
  expect(load).not.toHaveBeenCalled();
  ['1', '1', '2', '3', '4'].forEach(id => check(id));
  expect(load).toHaveBeenCalledTimes(3);
  fireEvent.wheel(node);
  check('4');
  expect(load).toHaveBeenCalledTimes(4);
  fill.detach();
  check('5');
  expect(load).toHaveBeenCalledTimes(4);
});

const stream = (ids, browseMode, selectedMedia) => {
  const items = fromJS(ids.map(id => ({ id, type: 'image', url: '/' + id, status: { id } })));
  return (
    <IntlProvider locale='en'>
      <BrowseProvider onBrowse={onBrowse} presentation={fromJS({ browseMode, selectedMedia })}>
        <div className='scrollable'>
          <Gallery shape='original' size='medium' sequence={accountMediaTimelineSequence(items, 'show_all')}>
            {items.map(item => <Tile key={item.get('id')} attachment={item} />)}
          </Gallery>
        </div>
      </BrowseProvider>
    </IntlProvider>
  );
};

it.each(['grid', 'preview', 'read'])('preserves a visible tile independently of the older page in %s', mode => {
  const { container, rerender } = render(stream(['a', 'b'], mode));
  const scroller = container.querySelector('.scrollable');
  scroller.scrollTop = mode === 'grid' ? 300 : 0;
  scroller.getBoundingClientRect = () => ({ top: 80, bottom: 740 });
  const tile = container.querySelector('[data-attachment="b"]');
  const original = tile.parentElement;
  tile.getBoundingClientRect = () => {
    const offset = container.querySelector('.fullscreen-gallery__tiles--incoming') ? 150 : 0;
    return { top: 60 + offset, bottom: 210 + offset, height: 150 };
  };

  rerender(stream(['new', 'a', 'b', 'older'], mode));
  expect(scroller.scrollTop).toBe(mode === 'grid' ? 450 : 150);
  expect(tile.parentElement).toBe(original);
  expect(original.querySelector('[data-attachment="older"]')).not.toBeNull();
  expect(original.querySelector('[data-attachment="new"]')).toBeNull();
  rerender(stream(['latest', 'new', 'a', 'b', 'older', 'last'], mode));
  expect(scroller.scrollTop).toBe(mode === 'grid' ? 450 : 150);
  expect(Array.from(container.querySelectorAll('[data-attachment]'), cell => cell.dataset.attachment)).toEqual(['latest', 'new', 'a', 'b', 'older', 'last']);
  if (mode === 'preview') {
    expect(container.querySelector('.fullscreen-gallery__image img')).toHaveAttribute('src', '/a');
    fireEvent.click(screen.getByLabelText('Previous image'));
    expect(onBrowse).toHaveBeenCalledWith('preview', 'new');
  }
});

it('keeps the live grid at the top and removes deleted media from both groups', () => {
  const { container, rerender } = render(stream(['a', 'b'], 'grid'));
  const scroller = container.querySelector('.scrollable');
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 740 });
  const first = container.querySelector('[data-attachment]');
  first.getBoundingClientRect = () => ({ top: first === container.querySelector('[data-attachment]') ? 0 : 120, bottom: 240, height: 120 });
  rerender(stream(['new', 'a', 'b'], 'grid'));
  expect(scroller.scrollTop).toBe(0);
  rerender(stream(['b', 'c'], 'grid'));
  expect(container.querySelector('.fullscreen-gallery__tiles--incoming')).toBeNull();
  expect(container.querySelector('[data-attachment="a"]')).toBeNull();
  expect(container.querySelector('[data-attachment="new"]')).toBeNull();
});

it('allows 85% and 75% without changing media tile size controls', () => {
  const { rerender } = render(view('normal'));
  expect(screen.getByText('100%')).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Smaller'));
  expect(controls.onScale).toHaveBeenCalledWith('dense');
  rerender(<IntlProvider locale='en'><BrowseProvider onBrowse={onBrowse} presentation={fromJS({ appearance: 'normal', scale: 'dense', mediaVisibility: 'hide_sensitive' })}><Bar {...controls} supportsStatusLayout supportsMediaControls appearance='normal' columns={1} /></BrowseProvider></IntlProvider>);
  expect(screen.getByText('85%')).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Smaller'));
  expect(controls.onScale).toHaveBeenLastCalledWith('compact');
});

it('never loads the external iframe until an explicit action, and unloads on navigation or a covered view', () => {
  const item = fromJS({ id: 'oembed:1', type: 'external_video', preview_url: '/poster', card: {
    type: 'video', title: 'Video card', url: 'https://youtu.be/abcdefghijk',
    html: '<iframe src="https://www.youtube.com/embed/abcdefghijk?autoplay=1"></iframe>',
  } });
  const seq = { media: fromJS([]), statusIds: fromJS([]), positions: {}, external: { 'external:1': { item, statusId: '1' } } };
  const externalView = (active = true, mode = 'preview', sequence = seq) => (
    <IntlProvider locale='en'>
      <BrowseProvider onBrowse={onBrowse} playbackActive={active} presentation={fromJS({ browseMode: mode, selectedMedia: 'external:1' })}>
        <div className='scrollable'><Gallery size='medium' sequence={sequence}><div><Tile mediaRowKey='external:1' mediaExternal /></div></Gallery></div>
      </BrowseProvider>
    </IntlProvider>
  );
  const { container, rerender } = render(externalView());
  expect(container.querySelector('iframe')).toBeNull();
  fireEvent.click(screen.getByText('Load external player'));
  const frame = container.querySelector('iframe');
  expect(frame).toHaveAttribute('src', 'https://www.youtube-nocookie.com/embed/abcdefghijk');
  expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin');
  expect(frame).toHaveAttribute('referrerpolicy', 'strict-origin');
  rerender(externalView(false));
  expect(container.querySelector('iframe')).toBeNull();
  rerender(externalView());
  expect(container.querySelector('iframe')).toBeNull();
  fireEvent.click(screen.getByText('Load external player'));
  rerender(externalView(true, 'grid'));
  expect(container.querySelector('iframe')).toBeNull();
  rerender(externalView());
  fireEvent.click(screen.getByText('Load external player'));
  rerender(externalView(true, 'preview', { ...seq, external: {} }));
  expect(container.querySelector('iframe')).toBeNull();
});

it('closes the compact options panel on Escape even after the minimum-scale button lost focus', () => {
  render(view('normal'));
  const toggle = screen.getByRole('button', { name: 'Display options' });
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  toggle.blur();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  fireEvent.keyUp(window, { key: 'Escape' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

it('prefetches from the end of the portrait thumbnail strip without fetching from an unscrolled first tile', () => {
  const fill = new MediaPrefetch();
  const load = jest.fn();
  const node = document.createElement('div');
  node.innerHTML = '<div class="fullscreen-gallery" data-preview-active="true"><div class="fullscreen-gallery__groups" style="overflow-x:auto"></div></div>';
  const strip = node.querySelector('.fullscreen-gallery__groups');
  Object.defineProperty(node, 'clientHeight', { value: 840 });
  Object.defineProperty(strip, 'clientWidth', { value: 390 });
  Object.defineProperty(strip, 'scrollWidth', { value: 1800 });
  const check = () => fill.check({ cursor: '1', hasMore: true, load });
  fill.attach(node, check);
  check();
  expect(load).not.toHaveBeenCalled();
  strip.scrollLeft = 1400;
  fireEvent.scroll(strip);
  expect(load).toHaveBeenCalledTimes(1);
  fireEvent.scroll(strip);
  expect(load).toHaveBeenCalledTimes(1);
  fill.detach();
});

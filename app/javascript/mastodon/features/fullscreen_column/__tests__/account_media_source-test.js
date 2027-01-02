/* eslint-disable react/prop-types */
import React from 'react';
import { render, fireEvent } from '@testing-library/react';
import { Provider } from 'react-redux';
import { createStore, applyMiddleware } from 'redux';
import thunk from 'redux-thunk';
import { fromJS } from 'immutable';
import FullscreenStream from '../components/stream';
import { expandFullscreenSource } from '../expand';

jest.mock('../expand', () => ({
  startFullscreenSource: jest.fn(() => () => {}),
  expandFullscreenSource: jest.fn(),
}));

jest.mock('mastodon/features/ui/containers/status_list_container', () => () => null);
jest.mock('mastodon/components/status_list', () => {
  const React = require('react');
  const { mediaRowsForStatuses } = require('mastodon/utils/timeline_layout');
  return ({ statusIds, mediaStatuses, suppressMediaControls, timelineId, dataTimelineId, onLoadMore }) => (
    <div data-testid='gallery' data-context={timelineId} data-timeline={dataTimelineId}>
      {mediaRowsForStatuses(statusIds, mediaStatuses, suppressMediaControls).map(row => <span key={row.key}>{row.key}</span>)}
      <button onClick={onLoadMore}>Load more</button>
    </div>
  );
});

const key = 'account:2:gallery-media:cats';
const session = fromJS({
  source: { kind: 'account_media', expand: 'account_media', scope: 'account', accountId: '2', dataTimelineId: key, sourceKey: 'account-media:2:cats' },
  presentation: { appearance: 'media', mediaVisibility: 'hide_sensitive', mediaShape: 'original' },
  viewId: 'fullscreen:test',
});

it('renders card-only results in the account filter context without consuming the old tab cursor', () => {
  const state = fromJS({
    accounts: { 2: { id: '2' } },
    relationships: {},
    timelines: {
      'account:2:media:cats': { items: ['old'], hasMore: true },
      [key]: { items: ['video', 'image'], hasMore: true },
    },
    statuses: {
      video: { id: 'video', account: '2', media_attachments: [], card: { type: 'video', url: 'https://video.example.test/watch/1' } },
      image: { id: 'image', account: '2', media_attachments: [{ id: 'attachment', type: 'image' }] },
      old: { id: 'old', account: '2', media_attachments: [{ id: 'legacy', type: 'image' }] },
    },
  });
  const store = createStore((current = state) => current, state, applyMiddleware(thunk));
  const { getByTestId, getByText, queryByText } = render(<Provider store={store}><FullscreenStream session={session} /></Provider>);
  expect(getByTestId('gallery').getAttribute('data-context')).toBe('account');
  expect(getByTestId('gallery').getAttribute('data-timeline')).toBe(key);
  expect(getByText('external:video')).toBeTruthy();
  expect(getByText('media:image:0:attachment')).toBeTruthy();
  expect(queryByText('media:old:0:legacy')).toBeNull();
  fireEvent.click(getByText('Load more'));
  expect(expandFullscreenSource).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), session.get('source'), 'image');
});

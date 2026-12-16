import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { fromJS } from 'immutable';
import { IntlProvider } from 'react-intl';
import { Tesseract } from 'mastodon/features/ui/util/async-components';
import FocalPointModal from '../focal_point_modal';

jest.mock('react-redux', () => ({ connect: () => Component => Component }));
jest.mock('mastodon/actions/compose', () => ({}));
jest.mock('mastodon/initial_state', () => ({ me: '1' }));
jest.mock('mastodon/utils/config', () => ({ assetHost: '' }));
jest.mock('mastodon/features/ui/util/async-components', () => ({ Tesseract: jest.fn() }));
jest.mock('tesseract.js-core/tesseract-core.wasm.js', () => '/core.js');
jest.mock('tesseract.js/dist/worker.min.js', () => '/worker.js');
jest.mock('mastodon/components/icon_button', () => () => null);
jest.mock('mastodon/components/button', () => () => null);
jest.mock('mastodon/components/gifv', () => () => null);
jest.mock('mastodon/features/video', () => () => null);
jest.mock('mastodon/features/audio', () => () => null);
jest.mock('mastodon/features/compose/components/upload_progress', () => () => null);
jest.mock('mastodon/features/compose/components/character_counter', () => () => null);

const change = jest.fn();
const editor = (id, composerId = 'primary') => (
  <IntlProvider locale='en'>
    <FocalPointModal
      composerId={composerId}
      media={fromJS({ id, type: 'image', url: '/' + id, preview_url: '/' + id })}
      account={fromJS({ id: '1' })}
      description={id}
      focusX={0}
      focusY={0}
      onChangeDescription={change}
      onChangeFocus={jest.fn()}
      onSelectThumbnail={jest.fn()}
      onSave={jest.fn()}
      onClose={jest.fn()}
    />
  </IntlProvider>
);

const start = async () => {
  let resolve;
  const result = new Promise(done => {
    resolve = done;
  });
  const worker = {
    load: jest.fn(), loadLanguage: jest.fn(), initialize: jest.fn(),
    recognize: jest.fn(() => result), terminate: jest.fn().mockResolvedValue(),
  };
  Tesseract.mockResolvedValue({ createWorker: () => worker });
  fireEvent.click(screen.getByText('Detect text from picture'));
  await waitFor(() => expect(worker.recognize).toHaveBeenCalled());
  return { worker, finish: text => act(async () => {
    resolve({ data: { text } });
  }) };
};

beforeEach(() => jest.clearAllMocks());

it('does not write a closed editor’s OCR result into the next description', async () => {
  const view = render(editor('a'));
  const first = await start();
  view.unmount();
  expect(first.worker.terminate).toHaveBeenCalledTimes(1);
  render(editor('b'));
  await first.finish('old');
  expect(change).not.toHaveBeenCalled();
  expect(first.worker.terminate).toHaveBeenCalledTimes(1);
});

it('ignores a stale result even after switching back to the same image', async () => {
  const view = render(editor('a'));
  const first = await start();
  view.rerender(editor('b'));
  view.rerender(editor('a'));
  const current = await start();
  await first.finish('old');
  expect(change).not.toHaveBeenCalled();
  await current.finish('new\ntext');
  expect(change).toHaveBeenCalledTimes(1);
  expect(change).toHaveBeenCalledWith('new text');
  expect(current.worker.terminate).toHaveBeenCalledTimes(1);
});

it('cancels a pending import when another composer edits the same image', async () => {
  let resolve;
  const createWorker = jest.fn();
  Tesseract.mockReturnValueOnce(new Promise(done => {
    resolve = done;
  }));
  const view = render(editor('a'));
  fireEvent.click(screen.getByText('Detect text from picture'));
  view.rerender(editor('a', 'other'));
  await act(async () => {
    resolve({ createWorker });
  });
  expect(createWorker).not.toHaveBeenCalled();
  expect(screen.getByText('Detect text from picture')).toBeEnabled();
});

it('terminates a failed worker before refreshing the language cache once', async () => {
  const terminate = jest.fn().mockResolvedValue();
  const createWorker = jest.fn(({ cacheMethod }) => {
    if (cacheMethod === 'write') {
      return { load: jest.fn().mockRejectedValue(new Error('failed')), terminate };
    }
    expect(terminate).toHaveBeenCalledTimes(1);
    return {
      load: jest.fn(), loadLanguage: jest.fn(), initialize: jest.fn(), terminate,
      recognize: jest.fn().mockResolvedValue({ data: { text: 'retried' } }),
    };
  });
  Tesseract.mockResolvedValue({ createWorker });
  render(editor('a'));
  fireEvent.click(screen.getByText('Detect text from picture'));
  await waitFor(() => expect(change).toHaveBeenCalledWith('retried'));
  expect(createWorker.mock.calls.map(([options]) => options.cacheMethod)).toEqual(['write', 'refresh']);
  expect(terminate).toHaveBeenCalledTimes(2);
});

import React from 'react';
import { fromJS } from 'immutable';
import { fireEvent, render, screen } from '@testing-library/react';
import ReactionModal from '../reaction_modal';

jest.mock('mastodon/initial_state', () => ({ emojiPickerDisabled: false }));
jest.mock('mastodon/actions/custom_emojis', () => ({ ensureCustomEmojisForPicker: jest.fn() }));
jest.mock('mastodon/selectors', () => ({ getFrequentlyUsedEmojis: jest.fn(), getPickersEmoji: jest.fn() }));
jest.mock('mastodon/features/emoji/emoji_picker_panel', () => jest.fn(props => {
  function pick(event) {
    props.onPick({ native: '❤️' }, event);
  }
  return (
    <>
      <button onClick={pick} type='button'>Pick emoji</button>
      <button onClick={props.onRequestClose} type='button'>Close picker</button>
    </>
  );
}));

it('keeps the touch picker focused on emojis even with a long source post', () => {
  const Modal = ReactionModal.WrappedComponent;
  const onPickEmoji = jest.fn();
  const onClose = jest.fn();
  const { container } = render(<Modal skinTone={1} status={fromJS({ content: 'Private post contents' })} onPickEmoji={onPickEmoji} onSkinTone={jest.fn()} onClose={onClose} />);
  expect(container.querySelector('.reaction-modal .status')).toBeNull();
  expect(screen.queryByText('Private post contents')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Pick emoji' }));
  expect(onPickEmoji).toHaveBeenCalledWith({ native: '❤️' }, expect.anything());
  fireEvent.click(screen.getByRole('button', { name: 'Close picker' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

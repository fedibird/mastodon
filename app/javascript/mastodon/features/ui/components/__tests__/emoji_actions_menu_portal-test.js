/**
 * @jest-environment jsdom
 */
/* eslint-disable react/prop-types, react/jsx-no-bind */

import React from 'react';
import PropTypes from 'prop-types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { fromJS } from 'immutable';
import {
  createEmojiMute,
  loadPersonalEmojiSetDocument,
  resolveEmojiReference,
} from 'mastodon/features/emoji/emoji_actions/api';
import {
  beginEmojiActionsSlideGesture,
  createEmojiActionsSlideGestureId,
  openEmojiActions,
  reportEmojiActionsSlideCancel,
  reportEmojiActionsSlideMove,
  reportEmojiActionsSlideRelease,
  resetEmojiActionsBusForTests,
} from 'mastodon/features/emoji/emoji_actions/bus';
import { detailPathForReference } from 'mastodon/features/emoji/emoji_actions/reference';
import { resetMuteMutationFlightsForTests } from 'mastodon/features/emoji/emoji_actions/mutation_flight';
import {
  EMOJI_ACTIONS_OVERLAY_ROOT_ID,
  resetEmojiActionsOverlayRootForTests,
} from 'mastodon/features/emoji/emoji_actions/overlay_root';
import { resetPendingMuteSyncForTests } from 'mastodon/features/emoji/emoji_actions/pending_sync';
import { currentEmojiMutes } from 'mastodon/features/emoji/emoji_mute_store';
import { copyText } from 'mastodon/utils/clipboard';
import { EmojiActionsMenuController } from '../emoji_actions_menu_controller';

jest.mock('mastodon/features/emoji/emoji_actions/api', () => ({
  createEmojiMute: jest.fn(() => Promise.resolve({ mute: { id: 'm1' }, revision: '2' })),
  deleteEmojiMute: jest.fn(),
  resolveEmojiReference: jest.fn(),
  loadPersonalEmojiSetDocument: jest.fn(() => Promise.resolve({
    revision: '1',
    categories: [{ id: 'cat-1', name: 'Favorites', items: [] }],
  })),
  appendPersonalCategoryItem: jest.fn(() => Promise.resolve({
    revision: '2',
    added: true,
    categories: [{ id: 'cat-1', name: 'Favorites', items: [{ key: 'k' }] }],
  })),
}));

jest.mock('mastodon/features/emoji/emoji_mute_store', () => ({
  currentEmojiMutes: jest.fn(() => []),
}));

jest.mock('mastodon/utils/clipboard', () => ({
  copyText: jest.fn(() => Promise.resolve()),
}));

jest.mock('react-intl', () => {
  const intl = {
    formatMessage: (descriptor, values = {}) => {
      let text = descriptor.defaultMessage || descriptor.id;
      Object.keys(values).forEach(key => {
        text = text.replace(`{${key}}`, values[key]);
      });
      return text;
    },
  };

  return {
    defineMessages: messages => messages,
    FormattedMessage: ({ defaultMessage }) => defaultMessage,
    injectIntl: Component => props => <Component {...props} intl={intl} />,
  };
});

const intl = {
  formatMessage: (descriptor, values = {}) => {
    let text = descriptor.defaultMessage || descriptor.id;
    Object.keys(values).forEach(key => {
      text = text.replace(`{${key}}`, values[key]);
    });
    return text;
  },
};

function openWithSlideGesture(reference, context = {}) {
  const gestureId = createEmojiActionsSlideGestureId();
  beginEmojiActionsSlideGesture({ gestureId, anchor: context.anchor || null });
  openEmojiActions(reference, { ...context, slideGestureId: gestureId });
  return gestureId;
}

function slideRelease(gestureId, anchor, clientX, clientY) {
  return reportEmojiActionsSlideRelease({
    clientX,
    clientY,
    gestureId,
    anchor,
  });
}

function slideMove(gestureId, anchor, clientX, clientY) {
  reportEmojiActionsSlideMove({
    clientX,
    clientY,
    gestureId,
    anchor,
  });
}

function slideCancel(gestureId, anchor) {
  reportEmojiActionsSlideCancel({
    gestureId,
    anchor,
  });
}

// Keep Overlay's portal/container behavior (no full mock) so we can assert
// the dedicated root above modal / outside pointer-events:none hosts.
jest.mock('react-overlays/Overlay', () => {
  const ReactDOM = require('react-dom');
  const { resolveContainerRef } = require('react-overlays/cjs/useWaitForDOMRef');

  return function TestOverlay({ show, children, container, target }) {
    if (!show) {
      return null;
    }

    const mountNode = resolveContainerRef(container) || global.document.body;
    const anchor = typeof target === 'function' ? target() : target;
    const child = typeof children === 'function'
      ? children({
        props: {
          style: {
            position: 'fixed',
            top: anchor ? 8 : 0,
            left: anchor ? 8 : 0,
          },
        },
        arrowProps: {},
        placement: 'bottom',
      })
      : children;

    return ReactDOM.createPortal(child, mountNode);
  };
});

describe('emoji actions menu portal host', () => {
  beforeEach(() => {
    resetEmojiActionsBusForTests();
    resetMuteMutationFlightsForTests();
    resetPendingMuteSyncForTests();
    resetEmojiActionsOverlayRootForTests();
    createEmojiMute.mockClear();
    copyText.mockClear();
    resolveEmojiReference.mockClear();
    loadPersonalEmojiSetDocument.mockClear();
    currentEmojiMutes.mockReturnValue([]);
    resolveEmojiReference.mockImplementation(reference => Promise.resolve({
      reference,
      actions: {
        mute: { allowed: true },
        add_to_personal_category: { allowed: true },
      },
    }));
    loadPersonalEmojiSetDocument.mockResolvedValue({
      revision: '1',
      categories: [{ id: 'cat-1', name: 'Favorites', items: [] }],
    });
  });

  afterEach(() => {
    resetEmojiActionsBusForTests();
    resetEmojiActionsOverlayRootForTests();
  });

  it('portals the menu into the dedicated overlay root above a modal host', async () => {
    const modal = document.createElement('div');
    modal.className = 'modal-root';
    modal.style.zIndex = '9999';
    document.body.appendChild(modal);

    const ui = document.createElement('div');
    ui.className = 'ui';
    ui.style.pointerEvents = 'none';
    document.body.appendChild(ui);

    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
      { container: ui },
    );

    const anchor = document.createElement('button');
    modal.appendChild(anchor);

    act(() => {
      openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    const muteItem = await screen.findByRole('button', { name: 'Mute emoji' });
    const portal = muteItem.closest('[data-emoji-actions-menu="1"]');
    const root = document.getElementById(EMOJI_ACTIONS_OVERLAY_ROOT_ID);

    expect(root).not.toBeNull();
    expect(root.contains(portal)).toBe(true);
    expect(modal.contains(portal)).toBe(false);
    expect(ui.contains(portal)).toBe(false);
    expect(Number(window.getComputedStyle(root).zIndex || 0)).toBeGreaterThan(9999);

    fireEvent.click(muteItem);
    await waitFor(() => expect(createEmojiMute).toHaveBeenCalledTimes(1));

    document.body.removeChild(modal);
    document.body.removeChild(ui);
  });

  it('runs menu actions while a pointer-events:none .ui host is present (desktop dropdown)', async () => {
    const history = { push: jest.fn() };

    class RouterHarness extends React.Component {

      static childContextTypes = { router: PropTypes.object };

      getChildContext() {
        return { router: { history } };
      }

      render() {
        return this.props.children;
      }

    }

    const ui = document.createElement('div');
    ui.className = 'ui';
    ui.style.pointerEvents = 'none';
    document.body.appendChild(ui);

    render(
      <RouterHarness>
        <div style={{ pointerEvents: 'none' }}>
          <EmojiActionsMenuController
            intl={intl}
            signedIn
            onSyncMutes={jest.fn(() => Promise.resolve())}
          />
        </div>
      </RouterHarness>,
      { container: ui },
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    act(() => {
      openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    await screen.findByRole('button', { name: 'Emoji details' });

    fireEvent.click(screen.getByRole('button', { name: 'Copy emoji' }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith('😀'));

    fireEvent.click(await screen.findByRole('button', { name: 'Mute emoji' }));
    await waitFor(() => expect(createEmojiMute).toHaveBeenCalledTimes(1));

    act(() => {
      openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Emoji details' }));
    expect(history.push).toHaveBeenCalled();

    document.body.removeChild(ui);
    document.body.removeChild(anchor);
  });

  it('resolves reaction references with a string account id, not an expanded account map', async () => {
    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
        onAddEmojiReaction={jest.fn()}
        onRemoveEmojiReaction={jest.fn()}
        getStatus={() => fromJS({ id: 'status-1', account: { id: '42', acct: 'alice' } })}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    act(() => {
      openEmojiActions(
        { kind: 'unicode', native: '😀' },
        {
          anchor,
          source: 'reaction',
          status_id: 'status-1',
          account_id: '42',
          reaction: {
            name: '😀',
            my_reaction: true,
            reaction_limit_reached: false,
            disabled: false,
          },
        },
      );
    });

    await screen.findByRole('button', { name: 'Remove this reaction' });

    await waitFor(() => expect(resolveEmojiReference).toHaveBeenCalled());
    const [, context] = resolveEmojiReference.mock.calls[0];
    expect(context).toEqual({ status_id: 'status-1', account_id: '42' });
    expect(screen.queryByText('Invalid emoji reference')).toBeNull();

    document.body.removeChild(anchor);
  });

  it('shows context i18n (with retry) for context.account_id invalid_id, not deleted-emoji copy', async () => {
    resolveEmojiReference.mockImplementation(() => Promise.reject(Object.assign(
      new Error('Invalid emoji reference'),
      {
        status: 422,
        errors: [{ path: 'context.account_id', code: 'invalid_id' }],
      },
    )));

    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    act(() => {
      openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor, source: 'reaction' });
    });

    expect(await screen.findByText('Could not verify this post context')).toBeTruthy();
    expect(screen.queryByText('This emoji is unavailable or was deleted')).toBeNull();
    expect(screen.queryByText('Invalid emoji reference')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mute emoji' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();

    document.body.removeChild(anchor);
  });

  it('shows unavailable i18n without retry for emoji.custom_emoji_id unavailable_emoji', async () => {
    resolveEmojiReference.mockImplementation(() => Promise.reject(Object.assign(
      new Error('Invalid emoji reference'),
      {
        status: 422,
        errors: [{ path: 'emoji.custom_emoji_id', code: 'unavailable_emoji' }],
      },
    )));

    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    act(() => {
      openEmojiActions({ kind: 'custom', scope: 'local', custom_emoji_id: '99' }, { anchor, source: 'reaction' });
    });

    expect(await screen.findByText('This emoji is unavailable or was deleted')).toBeTruthy();
    expect(screen.queryByText('Invalid emoji reference')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mute emoji' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();

    document.body.removeChild(anchor);
  });

  it('activates a menu item once on slide release over that item (coordinate hit-test)', async () => {
    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    const muteItem = await screen.findByRole('button', { name: 'Mute emoji' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => muteItem;

    act(() => {
      expect(slideRelease(gestureId, anchor, 40, 40)).toBe(true);
      // Second release in the same gesture session must not re-run.
      expect(slideRelease(gestureId, anchor, 40, 40)).toBe(false);
    });

    document.elementFromPoint = original;

    await waitFor(() => expect(createEmojiMute).toHaveBeenCalledTimes(1));
    document.body.removeChild(anchor);
  });

  it('does not select an action when the list shifts over the long-press target', async () => {
    render(<EmojiActionsMenuController intl={intl} signedIn onSyncMutes={jest.fn()} />);
    const anchor = document.createElement('button');
    anchor.getBoundingClientRect = () => ({ left: 30, right: 50, top: 30, bottom: 50 });
    document.body.appendChild(anchor);
    const original = document.elementFromPoint;
    try {
      let gestureId;
      act(() => {
        gestureId = openWithSlideGesture({ kind: 'unicode', native: '😀' }, { anchor, source: 'inline_status' });
      });
      const muteItem = await screen.findByRole('button', { name: 'Mute emoji' });
      document.elementFromPoint = () => muteItem;
      act(() => {
        slideMove(gestureId, anchor, 40, 40);
        expect(slideRelease(gestureId, anchor, 40, 40)).toBe(false);
      });
      expect(createEmojiMute).not.toHaveBeenCalled();
      expect(muteItem.classList.contains('emoji-actions-menu__slide-target')).toBe(false);
    } finally {
      document.elementFromPoint = original;
      anchor.remove();
    }
  });

  it('leaves the menu open when slide release is outside any item', async () => {
    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    await screen.findByRole('button', { name: 'Mute emoji' });

    const original = document.elementFromPoint;
    document.elementFromPoint = () => document.body;

    act(() => {
      expect(slideRelease(gestureId, anchor, 1, 1)).toBe(false);
    });

    document.elementFromPoint = original;

    expect(screen.getByRole('button', { name: 'Mute emoji' })).toBeTruthy();
    expect(createEmojiMute).not.toHaveBeenCalled();
    document.body.removeChild(anchor);
  });

  it('does not activate disabled items via slide release', async () => {
    currentEmojiMutes.mockReturnValue([{
      id: 'm1',
      emoji: { kind: 'unicode', native: '😀' },
      revision: '1',
    }]);

    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    const muted = await screen.findByRole('button', { name: 'Muted' });
    expect(muted).toHaveAttribute('aria-disabled', 'true');

    const original = document.elementFromPoint;
    document.elementFromPoint = () => muted;

    act(() => {
      expect(slideRelease(gestureId, anchor, 12, 12)).toBe(false);
    });

    document.elementFromPoint = original;
    expect(createEmojiMute).not.toHaveBeenCalled();
    document.body.removeChild(anchor);
  });

  it('closes mobile picker surfaces before navigating to emoji detail', async () => {
    const history = { push: jest.fn() };
    const onCloseReactionModal = jest.fn();
    const onCloseDropdown = jest.fn();

    class RouterHarness extends React.Component {

      static childContextTypes = { router: PropTypes.object };

      getChildContext() {
        return { router: { history } };
      }

      render() {
        return this.props.children;
      }

    }

    render(
      <RouterHarness>
        <EmojiActionsMenuController
          intl={intl}
          signedIn
          layout='mobile'
          openDropdownId='picker-dd'
          onCloseReactionModal={onCloseReactionModal}
          onCloseDropdown={onCloseDropdown}
          onSyncMutes={jest.fn(() => Promise.resolve())}
        />
      </RouterHarness>,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const reference = { kind: 'unicode', native: '😀' };

    act(() => {
      openEmojiActions(reference, { anchor, source: 'standard_picker' });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Emoji details' }));

    expect(onCloseReactionModal).toHaveBeenCalledTimes(1);
    expect(onCloseDropdown).toHaveBeenCalledWith('picker-dd');
    await waitFor(() => {
      expect(history.push).toHaveBeenCalledWith(detailPathForReference(reference));
    });

    document.body.removeChild(anchor);
  });

  it('closes single-column picker on detail but not for mute/copy', async () => {
    const history = { push: jest.fn() };
    const onCloseReactionModal = jest.fn();

    class RouterHarness extends React.Component {

      static childContextTypes = { router: PropTypes.object };

      getChildContext() {
        return { router: { history } };
      }

      render() {
        return this.props.children;
      }

    }

    render(
      <RouterHarness>
        <EmojiActionsMenuController
          intl={intl}
          signedIn
          layout='single-column'
          onCloseReactionModal={onCloseReactionModal}
          onSyncMutes={jest.fn(() => Promise.resolve())}
        />
      </RouterHarness>,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const reference = { kind: 'unicode', native: '😀' };

    act(() => {
      openEmojiActions(reference, { anchor, source: 'personal_picker' });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Copy emoji' }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith('😀'));
    expect(onCloseReactionModal).not.toHaveBeenCalled();

    act(() => {
      openEmojiActions(reference, { anchor, source: 'personal_picker' });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Mute emoji' }));
    await waitFor(() => expect(createEmojiMute).toHaveBeenCalledTimes(1));
    expect(onCloseReactionModal).not.toHaveBeenCalled();

    act(() => {
      openEmojiActions(reference, { anchor, source: 'personal_picker' });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Emoji details' }));
    expect(onCloseReactionModal).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(history.push).toHaveBeenCalledWith(detailPathForReference(reference));
    });

    document.body.removeChild(anchor);
  });

  it('does not close pickers for detail from reaction or desktop multi-column', async () => {
    const history = { push: jest.fn() };
    const onCloseReactionModal = jest.fn();

    class RouterHarness extends React.Component {

      static childContextTypes = { router: PropTypes.object };

      getChildContext() {
        return { router: { history } };
      }

      render() {
        return this.props.children;
      }

    }

    const { unmount } = render(
      <RouterHarness>
        <EmojiActionsMenuController
          intl={intl}
          signedIn
          layout='multi-column'
          onCloseReactionModal={onCloseReactionModal}
          onSyncMutes={jest.fn(() => Promise.resolve())}
        />
      </RouterHarness>,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const reference = { kind: 'unicode', native: '😀' };

    act(() => {
      openEmojiActions(reference, { anchor, source: 'standard_picker' });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Emoji details' }));
    expect(onCloseReactionModal).not.toHaveBeenCalled();
    expect(history.push).toHaveBeenCalledWith(detailPathForReference(reference));

    unmount();
    history.push.mockClear();
    onCloseReactionModal.mockClear();

    render(
      <RouterHarness>
        <EmojiActionsMenuController
          intl={intl}
          signedIn
          layout='mobile'
          onCloseReactionModal={onCloseReactionModal}
          onSyncMutes={jest.fn(() => Promise.resolve())}
          onAddEmojiReaction={jest.fn()}
          onRemoveEmojiReaction={jest.fn()}
          getStatus={() => fromJS({ id: 'status-1', account: '42' })}
        />
      </RouterHarness>,
    );

    act(() => {
      openEmojiActions(reference, {
        anchor,
        source: 'reaction',
        status_id: 'status-1',
        account_id: '42',
        reaction: { name: '😀', my_reaction: false },
      });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Emoji details' }));
    expect(onCloseReactionModal).not.toHaveBeenCalled();
    expect(history.push).toHaveBeenCalledWith(detailPathForReference(reference));

    document.body.removeChild(anchor);
  });

  it('slide-release detail on mobile closes picker then navigates once', async () => {
    const history = { push: jest.fn() };
    const onCloseReactionModal = jest.fn();

    class RouterHarness extends React.Component {

      static childContextTypes = { router: PropTypes.object };

      getChildContext() {
        return { router: { history } };
      }

      render() {
        return this.props.children;
      }

    }

    render(
      <RouterHarness>
        <EmojiActionsMenuController
          intl={intl}
          signedIn
          layout='mobile'
          onCloseReactionModal={onCloseReactionModal}
          onSyncMutes={jest.fn(() => Promise.resolve())}
        />
      </RouterHarness>,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const reference = { kind: 'unicode', native: '😀' };

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture(reference, { anchor, source: 'standard_picker' });
    });

    const detailItem = await screen.findByRole('button', { name: 'Emoji details' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => detailItem;

    act(() => {
      expect(slideRelease(gestureId, anchor, 22, 22)).toBe(true);
    });

    document.elementFromPoint = original;

    expect(onCloseReactionModal).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(history.push).toHaveBeenCalledTimes(1);
      expect(history.push).toHaveBeenCalledWith(detailPathForReference(reference));
    });

    document.body.removeChild(anchor);
  });

  it('allows a fresh menu item click within 700ms after slide-select copy', async () => {
    const history = { push: jest.fn() };

    class RouterHarness extends React.Component {

      static childContextTypes = { router: PropTypes.object };

      getChildContext() {
        return { router: { history } };
      }

      render() {
        return this.props.children;
      }

    }

    render(
      <RouterHarness>
        <EmojiActionsMenuController
          intl={intl}
          signedIn
          onSyncMutes={jest.fn(() => Promise.resolve())}
        />
      </RouterHarness>,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const reference = { kind: 'unicode', native: '😀' };

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture(reference, { anchor, source: 'standard_picker' });
    });

    const copyItem = await screen.findByRole('button', { name: 'Copy emoji' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => copyItem;

    act(() => {
      expect(slideRelease(gestureId, anchor, 30, 30)).toBe(true);
    });

    document.elementFromPoint = original;
    await waitFor(() => expect(copyText).toHaveBeenCalledWith('😀'));

    // Immediately (well under 700ms) click a different menu item — must not be blocked.
    fireEvent.click(await screen.findByRole('button', { name: 'Emoji details' }));
    expect(history.push).toHaveBeenCalledWith(detailPathForReference(reference));

    document.body.removeChild(anchor);
  });

  it('allows an immediate item click after close and reopen', async () => {
    const history = { push: jest.fn() };

    class RouterHarness extends React.Component {

      static childContextTypes = { router: PropTypes.object };

      getChildContext() {
        return { router: { history } };
      }

      render() {
        return this.props.children;
      }

    }

    render(
      <RouterHarness>
        <EmojiActionsMenuController
          intl={intl}
          signedIn
          onSyncMutes={jest.fn(() => Promise.resolve())}
        />
      </RouterHarness>,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const reference = { kind: 'unicode', native: '😀' };

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture(reference, { anchor, source: 'standard_picker' });
    });

    const muteItem = await screen.findByRole('button', { name: 'Mute emoji' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => muteItem;

    act(() => {
      expect(slideRelease(gestureId, anchor, 30, 30)).toBe(true);
    });

    document.elementFromPoint = original;
    await waitFor(() => expect(createEmojiMute).toHaveBeenCalledTimes(1));

    act(() => {
      openEmojiActions(reference, { anchor, source: 'standard_picker' });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Emoji details' }));
    expect(history.push).toHaveBeenCalledWith(detailPathForReference(reference));

    document.body.removeChild(anchor);
  });

  it('ignores slide release from gesture A after menu switches to B', async () => {
    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchorA = document.createElement('button');
    const anchorB = document.createElement('button');
    document.body.appendChild(anchorA);
    document.body.appendChild(anchorB);

    let gestureA;
    act(() => {
      gestureA = openWithSlideGesture(
        { kind: 'unicode', native: '😀' },
        { anchor: anchorA, source: 'standard_picker' },
      );
    });

    await screen.findByRole('button', { name: 'Mute emoji' });

    // Switch to another emoji menu while A's press is still held.
    act(() => {
      openEmojiActions({ kind: 'unicode', native: '🎉' }, { anchor: anchorB, source: 'standard_picker' });
    });

    await screen.findByRole('button', { name: 'Mute emoji' });

    const muteItem = screen.getByRole('button', { name: 'Mute emoji' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => muteItem;

    act(() => {
      // Stale A release must not mute B.
      expect(slideRelease(gestureA, anchorA, 40, 40)).toBe(false);
    });

    document.elementFromPoint = original;
    expect(createEmojiMute).not.toHaveBeenCalled();

    document.body.removeChild(anchorA);
    document.body.removeChild(anchorB);
  });

  it('clears slide highlight on gesture cancel and keeps normal tap usable', async () => {
    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    const muteItem = await screen.findByRole('button', { name: 'Mute emoji' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => muteItem;

    act(() => {
      slideMove(gestureId, anchor, 40, 40);
    });

    expect(muteItem.classList.contains('emoji-actions-menu__slide-target')).toBe(true);

    act(() => {
      slideCancel(gestureId, anchor);
    });

    expect(muteItem.classList.contains('emoji-actions-menu__slide-target')).toBe(false);

    document.elementFromPoint = original;

    fireEvent.click(muteItem);
    await waitFor(() => expect(createEmojiMute).toHaveBeenCalledTimes(1));

    document.body.removeChild(anchor);
  });

  it('ignores slide release after the anchor is removed from the DOM', async () => {
    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    const muteItem = await screen.findByRole('button', { name: 'Mute emoji' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => muteItem;

    act(() => {
      slideMove(gestureId, anchor, 40, 40);
    });
    expect(muteItem.classList.contains('emoji-actions-menu__slide-target')).toBe(true);

    // Host cell replaced / removed while the press is still held.
    document.body.removeChild(anchor);
    expect(anchor.isConnected).toBe(false);

    act(() => {
      expect(slideRelease(gestureId, anchor, 40, 40)).toBe(false);
    });

    expect(muteItem.classList.contains('emoji-actions-menu__slide-target')).toBe(false);
    document.elementFromPoint = original;
    expect(createEmojiMute).not.toHaveBeenCalled();

    // Menu remains for a normal tap after the stale gesture is rejected.
    fireEvent.click(muteItem);
    await waitFor(() => expect(createEmojiMute).toHaveBeenCalledTimes(1));
  });

  it('still activates once when the slide anchor remains connected', async () => {
    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    const muteItem = await screen.findByRole('button', { name: 'Mute emoji' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => muteItem;

    act(() => {
      expect(anchor.isConnected).toBe(true);
      expect(slideRelease(gestureId, anchor, 40, 40)).toBe(true);
    });

    document.elementFromPoint = original;
    await waitFor(() => expect(createEmojiMute).toHaveBeenCalledTimes(1));

    document.body.removeChild(anchor);
  });

  it('does not steal an unrelated click or keyboard activation after slide select', async () => {
    render(
      <EmojiActionsMenuController
        intl={intl}
        signedIn
        onSyncMutes={jest.fn(() => Promise.resolve())}
      />,
    );

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const other = document.createElement('button');
    other.textContent = 'Elsewhere';
    const otherClick = jest.fn();
    other.addEventListener('click', otherClick);
    document.body.appendChild(other);

    let gestureId;
    act(() => {
      gestureId = openWithSlideGesture({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
    });

    const muteItem = await screen.findByRole('button', { name: 'Mute emoji' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => muteItem;

    act(() => {
      expect(slideRelease(gestureId, anchor, 40, 40)).toBe(true);
    });

    document.elementFromPoint = original;
    await waitFor(() => expect(createEmojiMute).toHaveBeenCalledTimes(1));

    // No synthetic click on the emoji cell — an unrelated button must work now.
    fireEvent.click(other, { detail: 1 });
    expect(otherClick).toHaveBeenCalledTimes(1);

    const keyboardTarget = document.createElement('button');
    const keyboardClick = jest.fn();
    keyboardTarget.addEventListener('click', keyboardClick);
    document.body.appendChild(keyboardTarget);
    fireEvent.click(keyboardTarget, { detail: 0 });
    expect(keyboardClick).toHaveBeenCalledTimes(1);

    document.body.removeChild(anchor);
    document.body.removeChild(other);
    document.body.removeChild(keyboardTarget);
  });

  it('waits for ModalRoot POP before pushing detail (delayed goBack)', async () => {
    const { createMemoryHistory } = require('history');
    const ModalRoot = require('mastodon/components/modal_root').default;

    const history = createMemoryHistory({ initialEntries: ['/timelines/home'] });
    const onCloseReactionModal = jest.fn();

    class RouterHarness extends React.Component {

      static childContextTypes = { router: PropTypes.object };

      getChildContext() {
        return { router: { history } };
      }

      render() {
        return this.props.children;
      }

    }

    class ReactionModalHost extends React.Component {

      // Start closed so ModalRoot sees children null → present and arms history.
      state = { open: false };

      componentDidMount() {
        this.props.registerClose(() => this.setState({ open: false }));
        this.setState({ open: true });
      }

      render() {
        return (
          <ModalRoot onClose={() => this.setState({ open: false })}>
            {this.state.open ? <div>Reaction picker</div> : null}
          </ModalRoot>
        );
      }

    }

    let closeHost = null;

    render(
      <RouterHarness>
        <ReactionModalHost
          registerClose={fn => {
            closeHost = fn;
          }}
        />
        <EmojiActionsMenuController
          intl={intl}
          signedIn
          layout='mobile'
          onCloseReactionModal={() => {
            onCloseReactionModal();
            if (closeHost) {
              closeHost();
            }
          }}
          onSyncMutes={jest.fn(() => Promise.resolve())}
        />
      </RouterHarness>,
    );

    // Let ModalRoot push its history buffer.
    await waitFor(() => {
      expect(history.location.state && history.location.state.mastodonModalKey).toBeTruthy();
    });

    const modalKey = history.location.state.mastodonModalKey;
    const realGoBack = history.goBack.bind(history);
    let pendingPop = null;
    history.goBack = () => {
      pendingPop = () => {
        history.goBack = realGoBack;
        realGoBack();
      };
    };

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const reference = { kind: 'unicode', native: '😀' };

    act(() => {
      openEmojiActions(reference, { anchor, source: 'standard_picker' });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Emoji details' }));
    expect(onCloseReactionModal).toHaveBeenCalledTimes(1);

    // Detail must not push before the delayed POP lands — including after >100ms.
    expect(history.location.pathname).toBe('/timelines/home');
    expect(history.location.state && history.location.state.mastodonModalKey).toBe(modalKey);
    expect(typeof pendingPop).toBe('function');

    await new Promise(resolve => setTimeout(resolve, 150));
    expect(history.location.pathname).toBe('/timelines/home');
    expect(history.location.state && history.location.state.mastodonModalKey).toBe(modalKey);

    act(() => {
      pendingPop();
    });

    await waitFor(() => {
      // history may decode the unicode segment in location.pathname
      expect(decodeURIComponent(history.location.pathname)).toBe(
        decodeURIComponent(detailPathForReference(reference)),
      );
    });

    act(() => {
      realGoBack();
    });
    expect(history.location.pathname).toBe('/timelines/home');

    document.body.removeChild(anchor);
  });
  it('shows large image with name and shortcode underneath without changing action markup', async () => {
    const emojiRef = { kind: 'custom', scope: 'local', shortcode: 'wide', custom_emoji_id: '42' };
    resolveEmojiReference.mockResolvedValueOnce({
      reference: emojiRef,
      detail: { emoji: { static_url: '/images/wide.png', alternate_name: 'Long horizontal emoji' } },
      actions: { mute: { allowed: true }, add_to_personal_category: { allowed: false } },
    });
    render(<EmojiActionsMenuController intl={intl} signedIn onSyncMutes={jest.fn()} />);
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    act(() => {
      openEmojiActions(emojiRef, { anchor, source: 'inline_status' });
    });

    await screen.findByRole('button', { name: 'Mute emoji' });
    const preview = document.querySelector('.emoji-actions-menu__preview');
    expect(preview).not.toBeNull();
    expect(preview.querySelector('img').getAttribute('src')).toBe('/images/wide.png');
    expect(preview.querySelector('.emoji-actions-menu__preview-name').textContent).toBe('Long horizontal emoji');
    expect(preview.querySelector('.emoji-actions-menu__preview-shortcode').textContent).toBe(':wide:');
    const mute = screen.getByRole('button', { name: 'Mute emoji' });
    expect(mute.querySelector('.emoji-actions-menu__item-icon')).not.toBeNull();
    expect(mute.hasAttribute('data-index')).toBe(true);
    document.body.removeChild(anchor);
  });

  it('omits both enlarged preview and detail navigation within the detail column', async () => {
    render(<EmojiActionsMenuController intl={intl} signedIn onSyncMutes={jest.fn()} />);
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);

    act(() => {
      openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor, source: 'emoji_detail' });
    });

    await screen.findByRole('button', { name: 'Mute emoji' });
    expect(document.querySelector('.emoji-actions-menu__preview')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Emoji details' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy emoji' })).toBeTruthy();
    document.body.removeChild(anchor);
  });

  it('reveals preview only after menu placement settles and does not move it on later updates', async () => {
    const frames = [];
    const raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      frames.push(callback);
      return frames.length;
    });
    const cancelRaf = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const rect = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      if (this.classList.contains('emoji-actions-menu-portal')) {
        return { left: 100, right: 300, top: 350, bottom: 550, width: 200, height: 200 };
      }
      if (this.classList.contains('emoji-actions-menu__preview')) {
        return { left: 0, right: 304, top: 0, bottom: 230, width: 304, height: 230 };
      }
      return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
    });

    const view = render(<EmojiActionsMenuController intl={intl} signedIn onSyncMutes={jest.fn()} />);
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    try {
      act(() => {
        openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
      });
      await screen.findByRole('button', { name: 'Mute emoji' });
      const preview = document.querySelector('.emoji-actions-menu__preview');
      expect(preview).not.toBeNull();
      // The preview is a sibling portal, not a child of Popper's animated
      // transform. Its viewport coordinates remain stable as menu items change.
      const list = document.querySelector('.emoji-actions-menu-portal .dropdown-menu__container__list');
      Object.defineProperty(list, 'offsetHeight', { configurable: true, value: 190 });
      expect(preview.parentElement.id).toBe(EMOJI_ACTIONS_OVERLAY_ROOT_ID);
      expect(preview.closest('.emoji-actions-menu-portal')).toBeNull();
      expect(preview.style.visibility).toBe('hidden');
      expect(frames.length).toBeGreaterThanOrEqual(1);

      act(() => {
        frames.shift()();
      });
      expect(preview.style.visibility).toBe('hidden');
      expect(frames.length).toBeGreaterThanOrEqual(1);
      act(() => {
        frames.shift()();
      });
      expect(preview.style.visibility).not.toBe('hidden');
      const position = { top: preview.style.top, left: preview.style.left };
      const placedFrameCount = raf.mock.calls.length;
      expect(list.style.maxHeight).toBe('190px');
      Object.defineProperty(list, 'offsetHeight', { configurable: true, value: 228 });

      fireEvent.click(screen.getByRole('button', { name: 'Copy emoji' }));
      await waitFor(() => expect(screen.getByText('Copied')).toBeTruthy());
      expect(list.style.maxHeight).toBe('190px');
      expect(preview.style.top).toBe(position.top);
      expect(preview.style.left).toBe(position.left);
      expect(raf).toHaveBeenCalledTimes(placedFrameCount);
    } finally {
      view.unmount();
      anchor.remove();
      raf.mockRestore();
      cancelRaf.mockRestore();
      rect.mockRestore();
    }
  });

  it('reserves space only when necessary and restores full size on resize', async () => {
    let crowded = true;
    const rect = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      if (this.classList.contains('emoji-actions-menu-portal')) {
        const top = crowded ? 8 : 300;
        const bottom = this.classList.contains('emoji-actions-menu-portal--compact') ? window.innerHeight - 100 : window.innerHeight - 8;
        return { left: 8, right: window.innerWidth - 8, top, bottom, width: window.innerWidth - 16, height: bottom - top };
      }
      if (this.classList.contains('emoji-actions-menu__preview')) {
        return { left: 0, top: 0, right: 304, bottom: 230, width: 304, height: 230 };
      }
      return { left: 200, top: 310, right: 224, bottom: 334, width: 24, height: 24 };
    });

    const view = render(<EmojiActionsMenuController intl={intl} signedIn onSyncMutes={jest.fn()} />);
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    try {
      act(() => {
        openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor, source: 'inline_status' });
      });
      await screen.findByRole('button', { name: 'Mute emoji' });
      const preview = document.querySelector('.emoji-actions-menu__preview');
      await waitFor(() => expect(preview.style.height).toBe('84px'));
      expect(preview.style.top).toBe(`${window.innerHeight - 92}px`);
      expect(preview.classList.contains('emoji-actions-menu__preview--compact')).toBe(true);

      crowded = false;
      fireEvent(window, new Event('resize'));
      await waitFor(() => expect(preview.style.top).toBe('62px'));
      expect(preview.style.height).toBe('');
      expect(document.querySelector('.emoji-actions-menu-portal--compact')).toBeNull();
    } finally {
      view.unmount();
      anchor.remove();
      rect.mockRestore();
    }
  });

  it('remounts the anchored menu for another emoji without keeping the previous Popper', async () => {
    render(<EmojiActionsMenuController intl={intl} signedIn onSyncMutes={jest.fn()} />);
    const first = document.createElement('button');
    const second = document.createElement('button');
    document.body.append(first, second);
    try {
      act(() => {
        openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor: first, source: 'inline_status' });
      });
      await screen.findByRole('button', { name: 'Mute emoji' });
      const oldMenu = document.querySelector('[data-emoji-actions-menu="1"]');

      act(() => {
        openEmojiActions({ kind: 'unicode', native: '🥰' }, { anchor: second, source: 'inline_status' });
      });
      await screen.findByRole('button', { name: 'Mute emoji' });
      const newMenu = document.querySelector('[data-emoji-actions-menu="1"]');

      expect(newMenu).not.toBe(oldMenu);
      expect(document.querySelectorAll('[data-emoji-actions-menu="1"]')).toHaveLength(1);
      expect(document.querySelector('.emoji-actions-menu__preview')).not.toBeNull();
    } finally {
      first.remove();
      second.remove();
    }
  });

  it('keeps the menu open when a preview is touched or clicked with default no-op', async () => {
    render(<EmojiActionsMenuController intl={intl} signedIn onSyncMutes={jest.fn()} previewClickAction='none' />);
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    try {
      act(() => {
        openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
      });
      await screen.findByRole('button', { name: 'Mute emoji' });
      const preview = document.querySelector('.emoji-actions-menu__preview');

      fireEvent.touchEnd(preview);
      fireEvent.click(preview.querySelector('.emoji-actions-menu__preview-media'));
      expect(screen.getByRole('button', { name: 'Mute emoji' })).toBeTruthy();
      expect(copyText).not.toHaveBeenCalled();
    } finally {
      anchor.remove();
    }
  });

  it('copies by clicking the preview when configured and can close it instead', async () => {
    const view = render(<EmojiActionsMenuController intl={intl} signedIn onSyncMutes={jest.fn()} previewClickAction='copy' />);
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    try {
      act(() => {
        openEmojiActions({ kind: 'unicode', native: '😀' }, { anchor, source: 'standard_picker' });
      });
      await screen.findByRole('button', { name: 'Mute emoji' });
      fireEvent.click(document.querySelector('.emoji-actions-menu__preview'));
      await waitFor(() => expect(copyText).toHaveBeenCalledWith('😀'));
      expect(screen.getByRole('button', { name: 'Mute emoji' })).toBeTruthy();

      view.rerender(<EmojiActionsMenuController intl={intl} signedIn onSyncMutes={jest.fn()} previewClickAction='close' />);
      fireEvent.click(document.querySelector('.emoji-actions-menu__preview'));
      expect(document.querySelector('[data-emoji-actions-menu="1"]')).toBeNull();
    } finally {
      view.unmount();
      anchor.remove();
    }
  });

  it('uses the existing detail navigation and closes a mobile picker when preview is clicked', async () => {
    const history = { push: jest.fn() };
    const onCloseReactionModal = jest.fn();

    class RouterHarness extends React.Component {

      static childContextTypes = { router: PropTypes.object };

      getChildContext() {
        return { router: { history } };
      }

      render() {
        return this.props.children;
      }

    }

    render(
      <RouterHarness>
        <EmojiActionsMenuController
          intl={intl}
          signedIn
          layout='single-column'
          onCloseReactionModal={onCloseReactionModal}
          onSyncMutes={jest.fn(() => Promise.resolve())}
        />
      </RouterHarness>,
    );
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const reference = { kind: 'unicode', native: '😀' };
    try {
      act(() => {
        openEmojiActions(reference, { anchor, source: 'personal_picker' });
      });
      await screen.findByRole('button', { name: 'Emoji details' });
      fireEvent.click(document.querySelector('.emoji-actions-menu__preview-media'));
      expect(onCloseReactionModal).toHaveBeenCalledTimes(1);
      await waitFor(() => {
        expect(history.push).toHaveBeenCalledWith(detailPathForReference(reference));
      });
    } finally {
      anchor.remove();
    }
  });

});

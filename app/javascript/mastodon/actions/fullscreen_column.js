import { Map as ImmutableMap } from 'immutable';
import { defineMessages } from 'react-intl';
import { closeModal, openModal } from './modal';
import {
  replyInComposer,
  quoteInComposer,
  mentionInComposer,
  directInComposer,
} from './compose';
import { createComposer } from './composer';
import { selectComposer, selectPortableComposerSeed } from '../selectors/composer';
import { defaultMediaVisibility } from '../utils/media_display';
import {
  fullscreenComposerIdFor,
  getActiveFullscreenComposerId,
  initialFullscreenPresentation,
  setActiveFullscreenComposerId,
} from '../utils/fullscreen_column';
import { fullscreenLayerDepth } from '../features/fullscreen_column/overlay_history';
import { fullscreenAccountChoice } from '../features/fullscreen_column/choices';
import { resolveFullscreenSource, stripRouterBasename } from '../features/fullscreen_column/sources';

export const FULLSCREEN_COLUMN_OPEN = 'FULLSCREEN_COLUMN_OPEN';
export const FULLSCREEN_COLUMN_CLOSE = 'FULLSCREEN_COLUMN_CLOSE';
export const FULLSCREEN_COLUMN_PATCH = 'FULLSCREEN_COLUMN_PATCH';

const messages = defineMessages({
  replyConfirm: { id: 'confirmations.reply.confirm', defaultMessage: 'Reply' },
  replyMessage: { id: 'confirmations.reply.message', defaultMessage: 'Replying now will overwrite the message you are currently composing. Are you sure you want to proceed?' },
  quoteConfirm: { id: 'confirmations.quote.confirm', defaultMessage: 'Quote' },
  quoteMessage: { id: 'confirmations.quote.message', defaultMessage: 'Quoting now will overwrite the message you are currently composing. Are you sure you want to proceed?' },
});

const silentHistory = { push () {} };
let viewSerial = 0;

const nextViewId = () => {
  viewSerial += 1;
  return `fsview:${viewSerial}:${Date.now()}`;
};

export const closeFullscreenColumn = () => {
  setActiveFullscreenComposerId(null);

  return { type: FULLSCREEN_COLUMN_CLOSE };
};

export const patchFullscreenColumn = (patch) => ({
  type: FULLSCREEN_COLUMN_PATCH,
  patch,
});

const presentationFor = (state, source) => initialFullscreenPresentation(
  source.kind === 'account_media' ? 'media' : source.layoutMode,
  { shape: 'original', size: 'medium', visibility: defaultMediaVisibility() },
  source.kind === 'account_media' ? 'media' : state.getIn(['meta', 'fullscreen_default_mode'], 'source'),
);

export function openFullscreenColumn (input = {}) {
  return (dispatch, getState) => {
    const state = getState();

    if (state.getIn(['fullscreenColumn', 'open'])) return null;

    const source = resolveFullscreenSource(state, {
      ...input,
      pathname: stripRouterBasename(input.pathname || (typeof window !== 'undefined' ? window.location.pathname : '')),
    });

    if (!source) {
      return null;
    }

    const viewId = nextViewId();
    const composerId = fullscreenComposerIdFor(source.sourceKey);

    setActiveFullscreenComposerId(source.supportsComposer ? composerId : null);
    dispatch({
      type: FULLSCREEN_COLUMN_OPEN,
      viewId,
      composerId,
      source,
      anchorStatusId: input.anchorStatusId || null,
      presentation: presentationFor(state, source),
    });

    return viewId;
  };
}

// Enter the gallery as a history layer, preserving the previous presentation.
export const enterFullscreenMedia = (rowKey, anchorStatusId, anchorRowId = null, anchorOffset = null, browseMode = 'preview') => (dispatch, getState) => {
  const session = getState().get('fullscreenColumn');
  if (!session || session.get('composerOpen') || session.get('paths').size ||
      session.getIn(['presentation', 'appearance']) === 'media' || session.get('mediaReturn') ||
      getState().get('modal')?.size || !rowKey) return false;
  const presentation = session.get('presentation');
  dispatch(patchFullscreenColumn({
    mediaReturn: ImmutableMap({ presentation, anchorStatusId, anchorRowId, anchorOffset }),
    presentation: presentation.merge({ appearance: 'media', browseMode, selectedMedia: rowKey }),
    anchorStatusId: null,
    anchorRowId: null,
    anchorOffset: null,
  }));
  return true;
};

export const returnFullscreenMedia = () => (dispatch, getState) => {
  const session = getState().get('fullscreenColumn');
  const previous = session?.get('mediaReturn');
  if (!previous) return false;
  dispatch(patchFullscreenColumn(previous.merge({ mediaReturn: null, anchorRevision: (session.get('anchorRevision') || 0) + 1 })));
  return true;
};

// Keep the root history slot and overlay scope. The browse stream itself
// remounts on a new source; the background and each source's draft stay put.
export function switchFullscreenSource (input, anchorStatusId = null) {
  return (dispatch, getState) => {
    const state = getState();
    const session = state.get('fullscreenColumn');
    if (!session || session.get('composerOpen') || session.get('paths').size || state.get('modal')?.size) return false;
    const source = resolveFullscreenSource(state, input);
    if (!source || source.sourceKey === session.getIn(['source', 'sourceKey'])) return false;
    const composerId = fullscreenComposerIdFor(source.sourceKey);
    const presentation = session.get('presentation').merge({
      browseMode: 'grid',
      selectedMedia: null,
      ...(source.kind === 'account_media' ? { appearance: 'media' } : {}),
    });
    const sourceHistory = session.get('sourceHistory').push(ImmutableMap({ source: session.get('source'), composerId: session.get('composerId'), presentation: session.get('presentation'), anchorStatusId, anchorRowId: null, anchorOffset: null, mediaReturn: session.get('mediaReturn') || null }));
    dispatch(patchFullscreenColumn({ source, composerId, presentation, anchorStatusId: null, anchorRowId: null, anchorOffset: null, sourceHistory, mediaReturn: null }));
    setActiveFullscreenComposerId(source.supportsComposer ? composerId : null);
    return true;
  };
}

export const popFullscreenSource = () => (dispatch, getState) => {
  const session = getState().get('fullscreenColumn');
  const history = session?.get('sourceHistory');
  if (!history?.size) return false;
  const previous = history.last();
  dispatch(patchFullscreenColumn(previous.set('sourceHistory', history.pop())));
  setActiveFullscreenComposerId(previous.getIn(['source', 'supportsComposer']) ? previous.get('composerId') : null);
  return true;
};

export const rewindFullscreenToDepth = depth => (dispatch, getState) => {
  let session = getState().get('fullscreenColumn');
  while (session && fullscreenLayerDepth(session) > depth) {
    if (session.get('composerOpen')) dispatch(setFullscreenComposerOpen(false));
    else if (session.get('paths').size) dispatch(popFullscreenPath());
    else if (session.get('mediaReturn')) dispatch(returnFullscreenMedia());
    else if (session.get('sourceHistory')?.size) dispatch(popFullscreenSource());
    else dispatch(closeFullscreenColumn());
    const next = getState().get('fullscreenColumn');
    if (next === session) break;
    session = next;
  }
};

export const switchFullscreenAccount = (path, anchorStatusId) => (dispatch, getState) => {
  const input = fullscreenAccountChoice(getState(), path);
  return input ? dispatch(switchFullscreenSource(input, anchorStatusId)) : false;
};

export const startFullscreenOnLaunch = ({ pathname, title, firstLaunch }) => (dispatch, getState) => {
  const state = getState();
  const path = stripRouterBasename(pathname);
  if (firstLaunch || !state.getIn(['meta', 'me']) || state.getIn(['meta', 'fullscreen_on_start']) !== true) return null;
  if (!['/', '/timelines/home', '/getting-started', '/empty'].includes(path)) return null;
  return dispatch(openFullscreenColumn({ layoutScope: 'home', pathname: '/timelines/home', title, startup: true }));
};

export const setFullscreenComposerOpen = (composerOpen) => patchFullscreenColumn({ composerOpen: !!composerOpen });

// A reference from a media modal opens the composer underneath that modal.
// Drop every open modal in the same update so the existing history handoff
// can replace the modal entry instead of stacking the composer above it.
export function dismissFullscreenModals () {
  return (dispatch, getState) => {
    const stack = getState().get('modal');
    const count = stack && typeof stack.size === 'number' ? stack.size : 0;

    for (let index = 0; index < count; index += 1) {
      dispatch(closeModal());
    }
  };
}

export const pushFullscreenPath = (path) => (dispatch, getState) => {
  const current = getState().getIn(['fullscreenColumn', 'paths']);

  if (!current || !path) {
    return;
  }

  dispatch(patchFullscreenColumn({ paths: current.push(String(path)) }));
};

export const popFullscreenPath = () => (dispatch, getState) => {
  const current = getState().getIn(['fullscreenColumn', 'paths']);

  if (!current || current.isEmpty()) {
    dispatch(closeFullscreenColumn());
    return;
  }

  dispatch(patchFullscreenColumn({ paths: current.pop() }));
};

export const fullscreenModalScope = (state) => {
  const session = state.get('fullscreenColumn');

  if (!session || !session.get('open')) {
    return null;
  }

  return {
    viewId: session.get('viewId'),
    composerId: session.get('composerId'),
  };
};

// The composer that should receive a result captured when the user started
// the action. A later close or a different fullscreen must not retarget it,
// and must not open that other composer's popup.
export const capturedComposerDestination = (capturedComposerId, currentComposerId) => ({
  composerId: capturedComposerId || null,
  reveal: !!(capturedComposerId && capturedComposerId === currentComposerId),
});

const ensureFullscreenComposer = (dispatch, getState, composerId, reveal = true) => {
  if (!selectComposer(getState(), composerId)) {
    dispatch(createComposer(composerId, selectPortableComposerSeed(getState())));
  }

  if (reveal) {
    dispatch(setFullscreenComposerOpen(true));
  }
};

export function dispatchFullscreenCompose (kind, target, intl, composerIdOverride) {
  return (dispatch, getState) => {
    const state = getState();
    const sessionComposerId = state.getIn(['fullscreenColumn', 'composerId']);
    const composerId = composerIdOverride || sessionComposerId || getActiveFullscreenComposerId();
    const destination = capturedComposerDestination(composerId, sessionComposerId);

    if (!composerId || (!composerIdOverride && !state.get('fullscreenColumn'))) {
      return false;
    }

    const composer = selectComposer(state, composerId);
    const dirty = !!(composer && composer.get('dirty') && String(composer.get('text') || '').trim().length !== 0);
    const run = () => {
      ensureFullscreenComposer(dispatch, getState, composerId, !composerIdOverride || destination.reveal);

      if (kind === 'reply') {
        dispatch(replyInComposer(composerId, target, silentHistory));
      } else if (kind === 'quote') {
        dispatch(quoteInComposer(composerId, target, silentHistory));
      } else if (kind === 'mention') {
        dispatch(mentionInComposer(composerId, target, silentHistory));
      } else if (kind === 'direct') {
        dispatch(directInComposer(composerId, target, silentHistory));
      }
    };

    if ((kind === 'reply' || kind === 'quote') && dirty && intl) {
      const message = kind === 'quote' ? messages.quoteMessage : messages.replyMessage;
      const confirm = kind === 'quote' ? messages.quoteConfirm : messages.replyConfirm;

      dispatch(openModal('CONFIRM', {
        message: intl.formatMessage(message),
        confirm: intl.formatMessage(confirm),
        onConfirm: run,
      }));
    } else {
      run();
    }

    return true;
  };
}

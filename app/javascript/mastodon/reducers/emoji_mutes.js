import { Map as ImmutableMap, List as ImmutableList, fromJS } from 'immutable';
import { EMOJI_MUTES_APPLY, EMOJI_MUTES_IMPORT, EMOJI_MUTES_REVISION, EMOJI_MUTES_LOAD, EMOJI_MUTES_FAIL, EMOJI_MUTES_RESET, EMOJI_MUTES_DISABLE, EMOJI_MUTES_ENABLE, EMOJI_MUTES_IGNORE, EMOJI_MUTES_CONFIRM, EMOJI_MUTES_SYNC_SETTLED } from '../actions/emoji_mutes';
import { currentEmojiMuteBoot } from '../features/emoji/emoji_mute_availability';

// revision is the newest *observed* revision; appliedRevision is the version
// whose complete rules are in Redux. A background sync may observe a newer
// revision before its document arrives. Once this viewer has an established
// snapshot, that gap does not change the rules or the display. Before the
// first snapshot, and after a real viewer reset, unverified emoji stay hidden.
const boot = currentEmojiMuteBoot();
const initialState = ImmutableMap({
  revision: boot.fetch ? null : '0',
  appliedRevision: boot.fetch ? null : '0',
  phase: boot.fetch ? 'loading' : 'ready',
  failure: null,
  rules: ImmutableList(),
  availability: boot.availability,
  display: boot.display,
  // Confirmed OFF is a snapshot. Signed out and "still fetching" are not.
  established: boot.availability === 'disabled',
  syncPhase: 'idle',
  syncFailure: null,
});

function withDisplay(state) {
  const availability = state.get('availability');
  const phase = state.get('phase');
  const show = availability === 'disabled' || availability === 'temporary_ignore' || availability === 'signed_out';

  if (show) {
    return state.set('display', 'show');
  }

  if (snapshotEstablished(state)) {
    return state.set('display', 'apply');
  }

  return state.set('display', phase === 'ready' ? 'apply' : 'suppress');
}

// A displayable snapshot is either confirmed OFF or a complete applied
// document, including an empty confirmed list. Temporary ignore and a
// signed-out shell are displayable, but they are not snapshots a background
// sync must preserve: the next explicit load still verifies from scratch.
function snapshotEstablished(state) {
  if (!state) {
    return false;
  }

  if (state.get('established') === true) {
    return true;
  }

  if (state.get('established') === false) {
    return false;
  }

  const availability = state.get('availability');
  const phase = state.get('phase');
  const applied = state.get('appliedRevision');

  if (availability === 'signed_out' || availability === 'temporary_ignore') {
    return false;
  }

  if (availability === 'disabled') {
    return phase === 'ready';
  }

  return (availability === 'enabled' || availability === 'unknown') &&
    phase === 'ready' &&
    validRevision(applied) &&
    state.get('display') !== 'suppress';
}

function noteSync(state, syncPhase, syncFailure = state.get('syncFailure')) {
  return state
    .set('established', true)
    .set('syncPhase', syncPhase)
    .set('syncFailure', syncFailure);
}

const REVISION = /^(?:0|[1-9]\d*)$/;

const validRevision = value => value !== null && value !== undefined && REVISION.test(String(value));

const newer = (incoming, current) => {
  if (!validRevision(incoming)) {
    return false;
  }

  if (!validRevision(current)) {
    return true;
  }

  const left = String(incoming);
  const right = String(current);

  return left.length > right.length || (left.length === right.length && left > right);
};

const older = (incoming, current) => newer(current, incoming);

const applyDocument = (state, action, items) => {
  if (!validRevision(action.revision)) {
    // Old call sites without a document revision can update rules for
    // compatibility, but cannot mark the display ready.
    return state.get('revision') === null ? state.set('rules', fromJS(items || [])) : state;
  }

  const incoming = String(action.revision);
  const observed = state.get('revision');
  const applied = state.get('appliedRevision');

  if (older(incoming, observed) || older(incoming, applied)) {
    return state;
  }

  // 401/403 stays in force until a GET that actually adopted a document
  // dispatches the apply. A same-revision import must not reopen the UI.
  const failure = state.get('failure');
  if ((failure === 'unauthorized' || failure === 'forbidden') && !action.recovered) {
    return state;
  }

  // Revealing emoji for "ignore this view" is not a fetched rules document.
  // A later explicit retry must still be unverified until a real GET lands.
  const establishes = state.get('availability') !== 'temporary_ignore';

  return withDisplay(state
    .set('revision', newer(incoming, observed) ? incoming : observed || incoming)
    .set('appliedRevision', incoming)
    .set('rules', fromJS(items || []))
    .set('phase', 'ready')
    .set('failure', null)
    .set('established', establishes)
    .set('syncPhase', 'idle')
    .set('syncFailure', null));
};

export default function emojiMutes(state = initialState, action) {
  switch (action.type) {
  case EMOJI_MUTES_RESET:
    return initialState;
  case EMOJI_MUTES_DISABLE:
    // Turning effects off is not a collection revision. Keep the watermark
    // already observed, and do not replace it with the status projection 0.
    return withDisplay(state
      .set('availability', 'disabled')
      .set('phase', 'ready')
      .set('failure', null)
      .set('rules', ImmutableList())
      .set('appliedRevision', validRevision(state.get('appliedRevision')) ? state.get('appliedRevision') : '0')
      .set('established', true)
      .set('syncPhase', 'idle')
      .set('syncFailure', null));
  case EMOJI_MUTES_CONFIRM:
    if (snapshotEstablished(state)) {
      return noteSync(state, 'confirming', null);
    }

    return withDisplay(state
      .set('availability', 'unknown')
      .set('phase', 'loading')
      .set('failure', null)
      .set('rules', ImmutableList())
      .set('established', false)
      .set('syncPhase', 'confirming')
      .set('syncFailure', null));
  case EMOJI_MUTES_ENABLE:
    // Ending temporary ignore is an explicit load, not a background refresh.
    if (state.get('availability') !== 'temporary_ignore' && snapshotEstablished(state)) {
      return noteSync(state, 'loading', null);
    }

    return withDisplay(state
      .set('availability', 'enabled')
      .set('phase', 'loading')
      .set('failure', null)
      .set('rules', ImmutableList())
      .set('established', false)
      .set('syncPhase', 'loading')
      .set('syncFailure', null));
  case EMOJI_MUTES_IGNORE:
    return withDisplay(state
      .set('availability', 'temporary_ignore')
      .set('phase', 'ready')
      .set('failure', null)
      .set('rules', ImmutableList())
      .set('appliedRevision', '0')
      .set('established', false)
      .set('syncPhase', 'idle')
      .set('syncFailure', null));
  case EMOJI_MUTES_LOAD: {
    if (snapshotEstablished(state)) {
      return noteSync(state, 'loading', state.get('syncFailure'));
    }

    // Revalidation of an already current document need not hide the UI.
    if (!(action.verify || state.get('appliedRevision') === null || older(state.get('appliedRevision'), state.get('revision')))) {
      return state;
    }

    const next = state.set('phase', 'loading').set('syncPhase', 'loading');
    const failure = state.get('failure');

    if (failure === 'unauthorized' || failure === 'forbidden') {
      return withDisplay(next);
    }

    return withDisplay(next.set('failure', null));
  }
  case EMOJI_MUTES_SYNC_SETTLED:
    if (action.succeeded === true && snapshotEstablished(state)) {
      return state.set('syncPhase', 'idle').set('syncFailure', null);
    }

    if (snapshotEstablished(state) && state.get('syncPhase') === 'loading') {
      return state.set('syncPhase', 'idle');
    }

    return state;
  case EMOJI_MUTES_FAIL: {
    const incoming = action.failure === 'unauthorized' || action.failure === 'forbidden' ? action.failure : 'unavailable';
    const current = state.get('failure');
    const syncCurrent = state.get('syncFailure');
    let latched = null;

    if (current === 'unauthorized' || current === 'forbidden') {
      latched = current;
    } else if (syncCurrent === 'unauthorized' || syncCurrent === 'forbidden') {
      latched = syncCurrent;
    }

    const failure = incoming === 'unavailable' && latched ? latched : incoming;

    if (snapshotEstablished(state)) {
      return noteSync(state, 'error', failure);
    }

    return withDisplay(state
      .set('phase', 'error')
      .set('failure', failure)
      .set('established', false)
      .set('syncPhase', 'error')
      .set('syncFailure', failure));
  }
  case EMOJI_MUTES_IMPORT:
    return applyDocument(state, action, action.rules);
  case EMOJI_MUTES_APPLY:
    return applyDocument(action.availability ? state.set('availability', action.availability) : state, action, action.mutes);
  case EMOJI_MUTES_REVISION:
    if (!newer(action.revision, state.get('revision'))) {
      return state;
    }

    if (snapshotEstablished(state)) {
      return noteSync(state, 'stale', state.get('syncFailure'))
        .set('revision', String(action.revision));
    }

    return withDisplay(state
      .set('revision', String(action.revision))
      .set('phase', 'stale')
      .set('syncPhase', 'stale'));
  default:
    return state;
  }
}

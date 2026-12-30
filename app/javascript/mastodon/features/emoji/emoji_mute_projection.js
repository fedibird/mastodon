// Viewer projection for emoji-reaction updates.
//
// REST already returns the viewer's groups. Streaming is shared and still
// carries every identity in `parts`. When mute rules are loaded, drop hidden
// identities here so an older or unfiltered event cannot put them back.
// Rules are plain objects or Immutable maps. Text replacement and picker
// exclusion are not applied in this module.

const read = (value, key) => {
  if (!value) {
    return undefined;
  }

  return typeof value.get === 'function' ? value.get(key) : value[key];
};

const asArray = value => {
  if (!value) {
    return [];
  }

  return typeof value.toArray === 'function' ? value.toArray() : Array.from(value);
};

export const unicodeMatches = (stored, reactionName) => (
  typeof stored === 'string' && typeof reactionName === 'string' && stored === reactionName
);

const identityOf = part => read(part, 'identity') || {};

const hidesIdentity = (rules, identity) => asArray(rules).some(rule => {
  if (read(read(rule, 'effects'), 'hide_reactions') !== true) {
    return false;
  }

  const emoji = read(rule, 'emoji') || {};
  const kind = read(identity, 'kind');

  if (kind === 'unicode' || (!kind && read(identity, 'native'))) {
    return read(emoji, 'kind') === 'unicode' && unicodeMatches(read(emoji, 'native'), read(identity, 'native'));
  }

  if (read(emoji, 'kind') !== 'custom' || read(emoji, 'scope') !== read(identity, 'scope')) {
    return false;
  }

  if (read(identity, 'scope') === 'local') {
    return String(read(emoji, 'custom_emoji_id')) === String(read(identity, 'custom_emoji_id'));
  }

  return read(identity, 'scope') === 'remote'
    && read(emoji, 'domain') === read(identity, 'domain')
    && read(emoji, 'shortcode') === read(identity, 'shortcode');
});

const hideKey = rule => {
  if (read(read(rule, 'effects'), 'hide_reactions') !== true) {
    return null;
  }

  const emoji = read(rule, 'emoji') || {};

  if (read(emoji, 'kind') === 'unicode') {
    return `u:${read(emoji, 'native')}`;
  }

  if (read(emoji, 'scope') === 'local') {
    return `l:${read(emoji, 'custom_emoji_id')}`;
  }

  return `r:${read(emoji, 'domain')}:${read(emoji, 'shortcode')}`;
};

// Identities with hide_reactions, in a stable order. Used to see whether a
// newly applied document can still be projected from the reactions on screen.
export const hideReactionSignature = rules => asArray(rules).map(hideKey).filter(key => key !== null).sort().join('\n');

export const hideSignatureShrunk = (previous, next) => {
  const after = new Set(String(next || '').split('\n').filter(Boolean));

  return String(previous || '').split('\n').filter(Boolean).some(key => !after.has(key));
};

export const hideSignatureGrew = (previous, next) => {
  const before = new Set(String(previous || '').split('\n').filter(Boolean));

  return String(next || '').split('\n').filter(Boolean).some(key => !before.has(key));
};

// A notification reaction can name a local custom emoji by database id.
// The shortcode is not an identity: another local row may use the same one.
export const storedReactionHidden = (reaction, rules) => {
  const id = read(reaction, 'custom_emoji_id');
  const domain = read(reaction, 'domain');
  const local = id !== undefined && id !== null && id !== '' && (domain === undefined || domain === null || domain === '');

  if (local) {
    return asArray(rules).some(rule => {
      const emoji = read(rule, 'emoji') || {};

      return read(read(rule, 'effects'), 'hide_reactions') === true
        && read(emoji, 'kind') === 'custom'
        && read(emoji, 'scope') === 'local'
        && String(read(emoji, 'custom_emoji_id')) === String(id);
    });
  }

  return reactionNameHidden(read(reaction, 'name'), domain || null, rules);
};

// Optimistic add/remove only knows the reaction name and domain. A local
// custom mute is an id, so a shortcode alone is not enough to hide it.
export const reactionNameHidden = (name, domain, rules) => asArray(rules).some(rule => {
  if (read(read(rule, 'effects'), 'hide_reactions') !== true) {
    return false;
  }

  const emoji = read(rule, 'emoji') || {};

  if (domain) {
    return read(emoji, 'kind') === 'custom'
      && read(emoji, 'scope') === 'remote'
      && read(emoji, 'domain') === domain
      && read(emoji, 'shortcode') === name;
  }

  return read(emoji, 'kind') === 'unicode' && unicodeMatches(read(emoji, 'native'), name);
});

const partHidden = (part, rules) => hidesIdentity(rules, identityOf(part));

export const projectStreamReaction = (payload, rules) => {
  if (!payload || !rules || asArray(rules).length === 0) {
    return { hidden: false, payload };
  }

  const parts = payload.parts;

  if (!Array.isArray(parts)) {
    if (!payload.domain && !payload.url && reactionNameHidden(payload.name, null, rules)) {
      return { hidden: true, payload: { ...payload, count: 0, account_ids: [] } };
    }

    return { hidden: false, payload };
  }

  const hiddenIds = new Set();
  const kept = [];

  parts.forEach(part => {
    const ids = Array.isArray(part.account_ids) ? part.account_ids.map(String) : [];

    if (partHidden(part, rules)) {
      ids.forEach(id => hiddenIds.add(id));
    } else {
      kept.push({ ...part, account_ids: ids, count: ids.length });
    }
  });

  const accountIds = (payload.account_ids || []).map(String).filter(id => !hiddenIds.has(id));
  const next = { ...payload, parts: kept, count: accountIds.length, account_ids: accountIds };
  const previousRepresentative = representativeId(parts);
  const keptRepresentative = representativeId(kept);
  const ownsDisplay = part => {
    const url = read(part, 'url');
    const staticUrl = read(part, 'static_url');

    return (!!payload.url && url === payload.url) || (!!payload.static_url && staticUrl === payload.static_url);
  };
  const displayOwner = parts.find(ownsDisplay);
  const displaySurvives = !!displayOwner && kept.some(part => partEmojiId(part) && partEmojiId(part) === partEmojiId(displayOwner));

  if ((payload.url || payload.static_url) && !displaySurvives) {
    Object.assign(next, displayFromParts(kept));
  } else if (previousRepresentative && previousRepresentative !== keptRepresentative) {
    Object.assign(next, displayFromParts(kept));
  }

  if (accountIds.length === 0) {
    return { hidden: true, payload: next };
  }

  return { hidden: false, payload: next };
};

const partEmojiId = part => {
  const id = read(part, 'custom_emoji_id') || read(identityOf(part), 'custom_emoji_id');
  return id === undefined || id === null || id === '' ? null : String(id);
};

const representativeId = parts => {
  const ids = parts.map(partEmojiId).filter(id => id !== null);
  if (ids.length === 0) {
    return null;
  }

  return ids.slice().sort((left, right) => {
    if (left.length === right.length) {
      return left < right ? -1 : 1;
    }

    return left.length < right.length ? -1 : 1;
  })[0];
};

const displayFromParts = parts => {
  const chosen = parts.find(part => partEmojiId(part) === representativeId(parts));
  if (!chosen) {
    return { url: null, static_url: null, domain: null, width: null, height: null, alternate_name: null, ruby: null };
  }

  return {
    url: read(chosen, 'url') ?? null,
    static_url: read(chosen, 'static_url') ?? null,
    domain: read(chosen, 'domain') ?? null,
    width: read(chosen, 'width') ?? null,
    height: read(chosen, 'height') ?? null,
    alternate_name: read(chosen, 'alternate_name') ?? null,
    ruby: read(chosen, 'ruby') ?? null,
  };
};

const projectable = (group, rules) => {
  if (!rules || asArray(rules).length === 0) {
    return true;
  }

  if (Array.isArray(group.parts)) {
    return true;
  }

  return !group.domain && !group.url && !group.static_url;
};

// Status groups often have no top-level custom_emoji_id. The local id lives
// on parts[]. A name group keeps the parts the rules do not hide. A group
// with no parts still uses the notification-style id or unicode check.
// Count 0 with nothing hidden stays, so an ordinary removal can leave.
export const barVisibleReaction = (reaction, rules) => {
  if (!reaction) {
    return null;
  }

  const parts = read(reaction, 'parts');

  const partsAreList = !!parts && (Array.isArray(parts) || typeof parts.toArray === 'function');

  if (!partsAreList) {
    return storedReactionHidden(reaction, rules) ? null : reaction;
  }

  const list = typeof parts.toArray === 'function' ? parts.toArray() : parts;
  const plain = typeof reaction.toJS === 'function' ? reaction.toJS() : { ...reaction, parts: list };
  const result = projectStreamReaction(plain, rules);
  const kept = result.payload && Array.isArray(result.payload.parts) ? result.payload.parts.length : list.length;

  if (kept === list.length) {
    const payload = result.payload || {};
    const sameUrl = (read(reaction, 'url') || null) === (payload.url || null);
    const sameStatic = (read(reaction, 'static_url') || null) === (payload.static_url || null);

    if (sameUrl && sameStatic) {
      return reaction;
    }
  }

  if (result.hidden || !result.payload || result.payload.count <= 0) {
    return null;
  }

  return result.payload;
};

export const projectStatusReactions = (groups, rules) => {
  if (!Array.isArray(groups) || groups.some(group => !projectable(group, rules))) {
    return null;
  }

  return groups
    .map(group => projectStreamReaction(group, rules))
    .filter(result => !result.hidden && result.payload.count > 0)
    .map(result => result.payload);
};

export const reactionTokenStale = (current, incoming) => {
  if (current === null || current === undefined || incoming === null || incoming === undefined || incoming === '') {
    return false;
  }

  const left = String(incoming);
  const right = String(current);

  if (left === right) {
    return false;
  }

  if (left.length === right.length) {
    return left < right;
  }

  return left.length < right.length;
};

export const revisionStale = (current, incoming) => reactionTokenStale(current, incoming);

// The client-only marker lets a later, authenticated refresh recover a
// reaction list deliberately withheld while the mute document was unsettled.
// It contains no unfiltered reaction data and is cleared on an accepted import.
const keepPreviousReactions = (previous, status) => {
  if (!previous || typeof previous.get !== 'function') {
    const next = { ...status };
    delete next.emoji_reactions;
    delete next.emoji_reactions_count;
    delete next.emoji_mutes_revision;
    next.emoji_reactions_withheld = true;
    return next;
  }

  const reactions = previous.get('emoji_reactions');
  const next = {
    ...status,
    emoji_reactions_count: previous.get('emoji_reactions_count'),
    emoji_reactions_cache_token: previous.get('emoji_reactions_cache_token'),
    emoji_mutes_revision: previous.get('emoji_mutes_revision'),
  };

  // Missing reactions must stay absent rather than become an explicitly
  // undefined value in Immutable.js, which bypasses get(key, defaultValue).
  if (reactions && typeof reactions.toJS === 'function') {
    next.emoji_reactions = reactions.toJS();
  } else {
    delete next.emoji_reactions;
  }

  if (previous.get('emoji_reactions_withheld') === true || !reactions) {
    next.emoji_reactions_withheld = true;
  } else {
    delete next.emoji_reactions_withheld;
  }

  const restoreAt = previous.get('emoji_reactions_restore_at');

  if (restoreAt !== null && restoreAt !== undefined) {
    next.emoji_reactions_restore_at = restoreAt;
  } else {
    delete next.emoji_reactions_restore_at;
  }

  const projectedAt = previous.get('emoji_reactions_projected_at');

  if (projectedAt !== null && projectedAt !== undefined) {
    next.emoji_reactions_projected_at = projectedAt;
  } else {
    delete next.emoji_reactions_projected_at;
  }

  return next;
};

// Anonymous status updates have no viewer revision. Project them with the
// rules already fetched. Until that fetch has caught up, keep the reactions
// already on screen and still import the edited text.
const withRevision = (status, revision) => {
  if (revision === null || revision === undefined) {
    return status;
  }

  const current = status.emoji_mutes_revision;

  // Keep a revision that is already the same or newer. `revisionStale(stamp,
  // current)` is true only when the copy we would write is older.
  if (current !== null && current !== undefined && !revisionStale(revision, current)) {
    return status;
  }

  return { ...status, emoji_mutes_revision: revision };
};

// Before a snapshot exists, a revisioned status stays withheld. After one
// exists, a newer observed revision still renders with the applied rules.
// An older payload must not bring reactions back or lower the revision
// stored on the status. Server-filtered reactions are not reconstructed.
const previousMarker = (previous, key) => (
  previous && typeof previous.get === 'function' ? previous.get(key) : null
);

const reservationMet = (needed, incoming) => (
  needed === null || needed === undefined || (incoming !== null && incoming !== undefined && !revisionStale(String(needed), String(incoming)))
);

export const guardImportedReactions = (previous, status, rules, reactionsAccepted, appliedRevision, observedRevision, offProjection = false, projectionGeneration = 0) => {
  if (!status || typeof status !== 'object') {
    return status;
  }

  const fetchGeneration = status.emoji_mute_fetch_generation;

  if (Object.prototype.hasOwnProperty.call(status, 'emoji_mute_fetch_generation')) {
    status = { ...status };
    delete status.emoji_mute_fetch_generation;
  }

  const stampProjection = (accepted) => {
    if (!accepted || typeof accepted !== 'object' || !(Number(projectionGeneration) > 0)) {
      return accepted;
    }

    return { ...accepted, emoji_reactions_projected_at: projectionGeneration };
  };

  const incoming = status.emoji_mutes_revision;
  const current = previousMarker(previous, 'emoji_mutes_revision');
  const storedGeneration = previousMarker(previous, 'emoji_reactions_projected_at');
  const fetchFromOlderMode = fetchGeneration !== null && fetchGeneration !== undefined &&
    storedGeneration !== null && storedGeneration !== undefined &&
    Number(fetchGeneration) < Number(storedGeneration);
  const fetchBehindCurrentMode = fetchGeneration !== null && fetchGeneration !== undefined &&
    Number(projectionGeneration) > 0 && Number(fetchGeneration) < Number(projectionGeneration);
  const hasAppliedRevision = appliedRevision !== null && appliedRevision !== undefined;
  const observedAhead = hasAppliedRevision && observedRevision !== null && observedRevision !== undefined && revisionStale(observedRevision, appliedRevision);
  const waitingWithoutSnapshot = !hasAppliedRevision && observedRevision !== null && observedRevision !== undefined;

  // Effects-off statuses are stamped 0. That stamp may replace a higher
  // collection revision. A rev 0 payload is not authoritative once effects
  // are on again. A fetch that started under an older mode must not replace
  // reactions accepted under a later mode. Text from that payload still lands.
  const serverOff = offProjection === true && String(incoming) === '0';

  if (fetchFromOlderMode || fetchBehindCurrentMode) {
    return keepPreviousReactions(previous, status);
  }

  if (offProjection === true && current !== null && current !== undefined && String(current) === '0' && incoming !== null && incoming !== undefined && String(incoming) !== '0') {
    return keepPreviousReactions(previous, status);
  }

  // Revision 0 is also the stamp for an empty rule collection. It is an old
  // OFF body only when effects are on and the collection revision is not 0.
  // A same-mode rev 0 update, including a normal known-OFF boot, is accepted.
  const effectsOnWithCollection = offProjection !== true && hasAppliedRevision && String(appliedRevision) !== '0';

  if (effectsOnWithCollection && String(incoming) === '0' && previous && typeof previous.get === 'function') {
    return keepPreviousReactions(previous, status);
  }

  if (!serverOff && incoming !== null && incoming !== undefined && current !== null && current !== undefined && revisionStale(current, incoming)) {
    return keepPreviousReactions(previous, status);
  }

  if (serverOff) {
    const accepted = { ...status, emoji_mutes_revision: '0' };
    delete accepted.emoji_reactions_withheld;
    delete accepted.emoji_reactions_restore_at;
    return stampProjection(accepted);
  }

  // No applied snapshot yet, or the viewer has not accepted events: do not
  // reveal reactions. An established snapshot keeps using its rules.
  if (waitingWithoutSnapshot || !reactionsAccepted) {
    return keepPreviousReactions(previous, status);
  }

  const globallyStale = hasAppliedRevision && incoming !== null && incoming !== undefined && revisionStale(appliedRevision, incoming);
  // The server stamp can be newer than the rules we are allowed to render,
  // even when the revision event has not arrived yet. That list is projected
  // with the applied rules and marked for refetch. The server revision stays
  // on the status so an older payload cannot rewind it.
  const payloadAhead = hasAppliedRevision && incoming !== null && incoming !== undefined &&
    String(incoming) !== String(appliedRevision) && !revisionStale(appliedRevision, incoming);

  if (!payloadAhead && !observedAhead && !globallyStale && incoming !== null && incoming !== undefined) {
    const accepted = { ...status };
    const needed = previousMarker(previous, 'emoji_reactions_restore_at');
    delete accepted.emoji_reactions_withheld;

    if (reservationMet(needed, incoming) && (accepted.emoji_reactions_restore_at === undefined || accepted.emoji_reactions_restore_at === null)) {
      delete accepted.emoji_reactions_restore_at;
    } else if (needed !== null && needed !== undefined) {
      accepted.emoji_reactions_restore_at = needed;
    }

    return stampProjection(accepted);
  }

  const projected = projectStatusReactions(status.emoji_reactions, rules);

  if (!projected) {
    const kept = withRevision(keepPreviousReactions(previous, status), globallyStale ? appliedRevision : null);

    if (payloadAhead && kept && typeof kept === 'object') {
      return {
        ...kept,
        emoji_reactions_restore_at: String(incoming),
        emoji_mutes_revision: String(incoming),
      };
    }

    return kept;
  }

  const keptRevision = globallyStale || current === null || current === undefined ? appliedRevision : current;

  const accepted = {
    ...status,
    emoji_reactions: projected,
    emoji_reactions_count: projected.reduce((sum, group) => sum + Number(group.count || 0), 0),
  };

  if (payloadAhead) {
    delete accepted.emoji_reactions_withheld;
    accepted.emoji_reactions_restore_at = String(incoming);
    accepted.emoji_mutes_revision = String(incoming);
    return stampProjection(accepted);
  }

  const needed = previousMarker(previous, 'emoji_reactions_restore_at');

  if (incoming !== null && incoming !== undefined && !globallyStale && reservationMet(needed, incoming) && (accepted.emoji_reactions_restore_at === undefined || accepted.emoji_reactions_restore_at === null)) {
    delete accepted.emoji_reactions_restore_at;
  } else if (needed !== null && needed !== undefined) {
    accepted.emoji_reactions_restore_at = needed;
  } else {
    delete accepted.emoji_reactions_restore_at;
  }

  delete accepted.emoji_reactions_withheld;

  return stampProjection(withRevision(accepted, keptRevision));
};

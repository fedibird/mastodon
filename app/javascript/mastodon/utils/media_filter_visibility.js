import { List as ImmutableList, Map as ImmutableMap } from 'immutable';
import { me } from 'mastodon/initial_state';
import { toServerSideType } from './filters';

// Keep the media viewer consistent with makeGetStatus: active filters are
// context-aware and reconciled filterMatches override stale API "filtered"
// results. Hidden statuses stay non-navigable; warning-masked statuses are
// excluded until the reader explicitly chooses to show that post.
export const mediaStatusFiltered = (status, reblog, statusId, contextType, filterInfo = {}) => {
  const { filters, matches, generation = 0, revealedFilterStatusIds } = filterInfo;
  if (!status || !filters || filters.isEmpty()) {
    return false;
  }

  const shown = reblog || status;
  const owner = shown.get('account');
  const ownerId = owner && typeof owner.get === 'function' ? owner.get('id') : owner;
  if (ownerId !== null && ownerId !== undefined && me !== null && me !== undefined && ownerId === me) {
    return false;
  }

  const filterContext = toServerSideType(contextType || 'account');
  const now = Date.now();
  const active = filters.filter(filter => {
    const contexts = filter.get('context');
    const expires = filter.get('expires_at');
    return contexts && contexts.includes(filterContext) && (expires === null || expires === undefined || expires > now);
  });
  if (active.isEmpty()) {
    return false;
  }

  const overlay = id => {
    const match = id && matches?.getIn(['entries', String(id)]);
    return match?.get('resultGeneration') === generation && match.has('filterIds')
      ? match.get('filterIds').map(filterId => ImmutableMap({ filter: filterId }))
      : null;
  };
  const ownOverlay = overlay(statusId);
  const reblogOverlay = reblog && overlay(reblog.get('id'));
  const filterIdOf = result => {
    const filter = result?.get('filter');
    return String(filter?.get ? filter.get('id') || '' : filter || '');
  };
  let results = shown.get('filtered') || status.get('filtered') || ImmutableList();
  if (ownOverlay) {
    results = ownOverlay;
  } else if (reblogOverlay) {
    // A wrapper-specific status rule remains valid even when the original's
    // reconciled filter match is authoritative for its content.
    const rules = (status.get('filtered') || ImmutableList()).filter(result => {
      const id = filterIdOf(result);
      const definition = filters.get(id);
      if (!definition || !result.get('status_matches')?.some(match => String(match) === String(statusId))) return false;
      return !definition.has('statuses') || !!definition.get('statuses')?.some(rule => String(rule.get('status_id')) === String(statusId));
    });
    results = reblogOverlay.concat(rules);
  }

  // A manual "Show anyway" only overrides a warning. Hide actions must
  // never become navigable, even with an old temporary reveal in this view.
  const matching = results.filter(result => active.has(filterIdOf(result)));
  if (matching.some(result => active.getIn([filterIdOf(result), 'filter_action']) === 'hide')) {
    return true;
  }

  return !revealedFilterStatusIds?.has(statusId) && !matching.isEmpty();
};

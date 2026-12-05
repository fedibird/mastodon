import compareId from '../compare_id';

export const MEMBERSHIP_BATCH = 50;
export const BODY_BATCH = 20;
export const BATCHES_PER_CYCLE = 4;
export const HISTORY_PAGES_PER_CYCLE = 2;

const REASONS = ['routes_updated', 'source_deleted', 'source_restored', 'list_removed', 'subscription_removed'];

const decimalId = (value) => {
  const text = String(value === undefined || value === null ? '' : value).trim();

  return /^\d+$/.test(text) ? text : null;
};

// The public control payload has no delivery envelope, route id, or generation.
// feed_routes_revision is not a dedupe key: the same revision can name another
// status, and an older revision is not proof that a row can be removed.
export const parseControl = (payload) => {
  let body = payload;

  if (typeof payload === 'string') {
    try {
      body = JSON.parse(payload);
    } catch (error) {
      return { ok: false, reason: 'invalid_json' };
    }
  }

  if (!body || body.version !== 1 || REASONS.indexOf(body.reason) === -1) {
    return { ok: false, reason: 'invalid_control' };
  }

  const targets = [];

  (Array.isArray(body.targets) ? body.targets : []).forEach(target => {
    if (!target || typeof target !== 'object') {
      return;
    }

    if (target.type === 'home') {
      targets.push({ type: 'home' });
      return;
    }

    const id = decimalId(target.id);

    if (target.type === 'list' && id) {
      targets.push({ type: 'list', id });
    }
  });

  if (!targets.length) {
    return { ok: false, reason: 'invalid_control' };
  }

  return {
    ok: true,
    reason: body.reason,
    targets,
    revision: body.feed_routes_revision === undefined || body.feed_routes_revision === null ? '' : String(body.feed_routes_revision),
    subscriptionId: body.subscription_id === undefined || body.subscription_id === null ? '' : String(body.subscription_id),
    statusId: decimalId(body.status_id),
  };
};

export const sameTarget = (left, right) => {
  if (!left || !right || left.type !== right.type) {
    return false;
  }

  if (left.type === 'home') {
    return true;
  }

  return left.id === right.id;
};

export const targetsOverlap = (viewTargets, eventTargets) => {
  const left = viewTargets || [];
  const right = eventTargets || [];

  return left.some(item => right.some(other => sameTarget(item, other)));
};

export const responsePreservesDisplayed = (status) => status !== 200;

export const chunkIds = (ids, size) => {
  const list = (ids || []).filter(id => decimalId(id));
  const width = size > 0 ? size : list.length;
  const chunks = [];

  for (let index = 0; index < list.length; index += width) {
    chunks.push(list.slice(index, index + width));
  }

  return chunks;
};

export const HISTORY_PAGE_SIZE = 40;

// Soft re-audit interval. Disconnect fallbacks stay on their 20–40s poll and
// still fetch the ordinary since_id diff. This constant only decides when a
// soft trigger may start another full held-range audit after one has settled.
// Hard control, capability, and visibility changes do not wait. 120s is three
// to six fallback intervals: long enough that a stable disconnect does not
// rewalk a finished range on the next poll, short enough that a long outage
// still rechecks missed deletes, filters, and late posts. It is not a new timer.
export const SOFT_REAUDIT_INTERVAL_MS = 120000;

// The next slice of ids that this generation has not confirmed. Callers keep
// the per-request cap and the per-cycle batch budget; the checked set is how
// the following cycle reaches the tail.
export const budgetChunks = (ids, size, batches) => {
  const chunks = chunkIds(ids, size);
  const take = batches > 0 ? batches : 0;

  return {
    chunks: chunks.slice(0, take),
    remaining: chunks.length > take,
  };
};

// A row whose stream clock moved after the request is left untouched.
// feed_regenerating stays unconfirmed. Other unknown rows stay on screen.
// not_in_source, not_visible, and not_found leave this view only.
export const planMembership = ({ rows, movedSince }) => {
  const removeIds = [];
  const staleIds = [];
  const checkedIds = [];
  const moved = typeof movedSince === 'function' ? movedSince : () => false;

  (rows || []).forEach(row => {
    const id = decimalId(row && row.id);

    if (!id) {
      return;
    }

    if (moved(id)) {
      staleIds.push(id);
      return;
    }

    if (row.outcome === 'unknown' && row.reason === 'feed_regenerating') {
      staleIds.push(id);
      return;
    }

    if (row.outcome === 'not_in_source' || row.outcome === 'not_visible' || row.outcome === 'not_found') {
      removeIds.push(id);
    }

    if (row.outcome === 'member' || row.outcome === 'not_in_source' || row.outcome === 'not_visible' || row.outcome === 'not_found' || row.outcome === 'unknown' || row.outcome === 'invalid') {
      checkedIds.push(id);
    }
  });

  return { removeIds, staleIds, checkedIds };
};

export const loadedRanges = (items) => {
  const segments = segmentsOf(items);

  if (segments.length) {
    return segments.map(segment => ({
      key: segment[0],
      newest: segment[0],
      oldest: segment[segment.length - 1],
      ids: segment,
      empty: false,
      skip: false,
    }));
  }

  const hasGap = (items || []).some(id => id === null || id === undefined);

  return [{
    key: 'empty',
    newest: null,
    oldest: null,
    ids: [],
    empty: !hasGap,
    skip: hasGap,
  }];
};

// A full page that is still newer than the loaded edge continues. A short
// page, a 0/1 id range, and an empty range stop after the page that was asked.
export const nextHistoryCursor = (segment, statuses, pageSize) => {
  if (!segment || segment.empty || !segment.ids || segment.ids.length < 2) {
    return { done: true, cursor: null };
  }

  const page = statuses || [];

  if (page.length < pageSize) {
    return { done: true, cursor: null };
  }

  const oldestReturned = decimalId(page[page.length - 1] && page[page.length - 1].id);

  if (!oldestReturned || (segment.oldest && compareId(oldestReturned, segment.oldest) <= 0)) {
    return { done: true, cursor: null };
  }

  return { done: false, cursor: oldestReturned };
};

const segmentsOf = (items) => {
  const segments = [];
  let current = [];

  (items || []).forEach(id => {
    if (id === null || id === undefined) {
      if (current.length) {
        segments.push(current);
      }

      current = [];
      return;
    }

    current.push(String(id));
  });

  if (current.length) {
    segments.push(current);
  }

  return segments;
};

const insideSegment = (id, segment) => {
  if (!segment.length) {
    return false;
  }

  const newest = segment[0];
  const oldest = segment[segment.length - 1];

  return compareId(id, newest) < 0 && compareId(id, oldest) > 0;
};

// Insert ids that sit strictly inside a loaded contiguous run. Newer than the
// top and older than the loaded edge stay out, and a gap is not closed.
export const spliceHistory = (items, insertIds) => {
  const list = items || [];
  const segments = segmentsOf(list);
  const present = new Set(list.filter(id => id !== null && id !== undefined).map(id => String(id)));
  const inserted = [];

  (insertIds || []).forEach(value => {
    const id = decimalId(value);

    if (!id || present.has(id)) {
      return;
    }

    if (!segments.some(segment => insideSegment(id, segment))) {
      return;
    }

    present.add(id);
    inserted.push(id);
  });

  if (!inserted.length) {
    return { items: list.slice(), inserted };
  }

  const next = [];
  let segment = [];
  const flush = () => {
    if (!segment.length) {
      return;
    }

    const extra = inserted.filter(id => insideSegment(id, segment));

    extra.sort((left, right) => compareId(right, left));
    const merged = segment.concat(extra).sort((left, right) => compareId(right, left));

    merged.forEach(id => next.push(id));
    segment = [];
  };

  list.forEach(id => {
    if (id === null || id === undefined) {
      flush();
      next.push(null);
      return;
    }

    segment.push(String(id));
  });
  flush();

  return { items: next, inserted };
};

export const statusesInsideLoadedRange = (items, statuses) => {
  const ids = (statuses || []).map(status => status && status.id).filter(Boolean);
  const plan = spliceHistory(items, ids);
  const chosen = new Set(plan.inserted);

  return {
    inserted: plan.inserted,
    statuses: (statuses || []).filter(status => status && chosen.has(String(status.id))),
  };
};

// Older ids may follow a tail that the server has already shown is complete.
// A trailing null is an open gap, so the tail is not extended across it.
export const appendOlderThanTail = (items, insertIds) => {
  const list = items || [];

  if (!list.length || list[list.length - 1] === null || list[list.length - 1] === undefined) {
    return { items: list.slice(), inserted: [] };
  }

  const segments = segmentsOf(list);
  const last = segments[segments.length - 1];

  if (!last || !last.length || String(list[list.length - 1]) !== String(last[last.length - 1])) {
    return { items: list.slice(), inserted: [] };
  }

  const oldest = String(last[last.length - 1]);
  const present = new Set(list.filter(id => id !== null && id !== undefined).map(id => String(id)));
  const older = [];

  (insertIds || []).forEach(value => {
    const id = decimalId(value);

    if (!id || present.has(id) || older.indexOf(id) !== -1) {
      return;
    }

    if (compareId(id, oldest) < 0) {
      older.push(id);
      present.add(id);
    }
  });

  if (!older.length) {
    return { items: list.slice(), inserted: [] };
  }

  older.sort((left, right) => compareId(right, left));

  return { items: list.concat(older), inserted: older };
};

// The loaded list's final contiguous run, when that run is the real end.
export const exhaustedTailSegment = (items) => {
  const segments = loadedRanges(items).filter(segment => !segment.skip && !segment.empty && segment.oldest);
  const tail = segments[segments.length - 1];
  const list = items || [];

  if (!tail || !list.length || list[list.length - 1] === null || list[list.length - 1] === undefined) {
    return null;
  }

  if (String(list[list.length - 1]) !== String(tail.oldest)) {
    return null;
  }

  return tail;
};

// A short or empty older page finishes the exhausted tail. A full page continues
// from its oldest id, past the previously loaded edge.
export const nextExhaustedPage = (statuses, pageSize) => {
  const page = statuses || [];

  if (page.length < pageSize) {
    return { done: true, cursor: null };
  }

  const oldest = decimalId(page[page.length - 1] && page[page.length - 1].id);

  if (!oldest) {
    return { done: true, cursor: null };
  }

  return { done: false, cursor: oldest };
};

const newerId = (left, right) => compareId(left, right) > 0;

export const mergeCoverage = (intervals) => {
  const ordered = (intervals || [])
    .filter(item => item && item.lower && item.upper && compareId(item.lower, item.upper) < 0)
    .slice()
    .sort((left, right) => compareId(left.lower, right.lower) || compareId(left.upper, right.upper));
  const merged = [];

  ordered.forEach(item => {
    const last = merged[merged.length - 1];

    if (!last || compareId(item.lower, last.upper) > 0) {
      merged.push({ lower: item.lower, upper: item.upper });
      return;
    }

    if (compareId(item.upper, last.upper) > 0) {
      last.upper = item.upper;
    }
  });

  return merged;
};

export const ensureHistoryEntry = (history, scope) => {
  const current = history[scope];

  if (!current || !Array.isArray(current.covered)) {
    history[scope] = {
      covered: [],
      frozen: null,
      emptyDone: false,
      seedExpanded: false,
      singleId: null,
      exhausted: null,
    };
  }

  return history[scope];
};

export const freezeHistoryScope = (entry, items) => {
  if (entry.frozen) {
    return entry.frozen;
  }

  entry.frozen = loadedRanges(items).filter(segment => !segment.skip).map(segment => ({
    upper: segment.newest,
    lower: segment.oldest,
    empty: segment.empty === true,
    single: segment.empty !== true && (!segment.ids || segment.ids.length < 2),
  }));

  return entry.frozen;
};

const rangesOverlap = (segment, frozen) => (
  !segment.empty && !frozen.empty && segment.newest && frozen.upper && segment.oldest && frozen.lower
  && compareId(segment.newest, frozen.lower) >= 0
  && compareId(segment.oldest, frozen.upper) <= 0
);

const spanCovered = (covered, floor, cap) => {
  if (!floor || !cap || compareId(floor, cap) >= 0) {
    return true;
  }

  return (covered || []).some(interval => compareId(interval.lower, floor) <= 0 && compareId(interval.upper, cap) >= 0);
};

// The next unaudited hole inside [floor, cap). A partial walk continues at its
// cursor. Coverage above that cursor is not requested again, so a newer head
// outside this cap cannot pull the cursor back to the top.
const firstHole = (covered, floor, cap) => {
  if (!floor || !cap || compareId(floor, cap) >= 0 || spanCovered(covered, floor, cap)) {
    return null;
  }

  let cursor = cap;
  const relevant = (covered || [])
    .filter(interval => compareId(interval.upper, floor) > 0 && compareId(interval.lower, cap) < 0)
    .slice()
    .sort((left, right) => compareId(right.upper, left.upper));

  for (let index = 0; index < relevant.length; index += 1) {
    const interval = relevant[index];
    const top = compareId(interval.upper, cursor) < 0 ? interval.upper : cursor;

    if (compareId(top, cursor) < 0) {
      return { cursor, bound: top };
    }

    const bottom = newerId(interval.lower, floor) ? interval.lower : floor;

    if (compareId(bottom, cursor) < 0) {
      cursor = bottom;
    }
  }

  if (compareId(floor, cursor) < 0) {
    return { cursor, bound: floor };
  }

  return null;
};

const pieceFor = (segment, frozen) => {
  const cap = compareId(segment.newest, frozen.upper) < 0 ? segment.newest : frozen.upper;
  const floor = newerId(segment.oldest, frozen.lower) ? segment.oldest : frozen.lower;
  const single = frozen.single === true || !segment.ids || segment.ids.length < 2;

  if (!cap || !floor || compareId(floor, cap) > 0) {
    return null;
  }

  if (!single && compareId(floor, cap) >= 0) {
    return null;
  }

  return {
    cap,
    floor,
    single,
    oldest: segment.oldest,
  };
};

const singleDone = (entry, cap) => !!(entry.singles && entry.singles.has(String(cap)));

// A joined segment can cover several frozen spans. Each span is audited on its
// own. The gap the user filled between them is not part of this pass.
const taskForSegment = (entry, segment) => {
  if (!segment || segment.skip) {
    return null;
  }

  if (segment.empty) {
    const wantsSeed = (entry.frozen || []).some(item => item.empty) && !entry.emptyDone;

    return wantsSeed ? { kind: 'empty', oldest: null } : null;
  }

  const pieces = (entry.frozen || [])
    .filter(item => rangesOverlap(segment, item))
    .map(item => pieceFor(segment, item))
    .filter(Boolean);

  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index];

    if (piece.single) {
      if (singleDone(entry, piece.cap)) {
        continue;
      }

      return { kind: 'single', cursor: piece.cap, bound: piece.floor, oldest: piece.oldest };
    }

    const hole = firstHole(entry.covered, piece.floor, piece.cap);

    if (!hole) {
      continue;
    }

    return { kind: 'walk', cursor: hole.cursor, bound: hole.bound, oldest: piece.oldest };
  }

  return null;
};

// One page per loaded segment. The caller retries the same pass for the next hole.
export const nextHistoryTasks = (entry, items) => {
  const tasks = [];

  loadedRanges(items).forEach(segment => {
    const task = taskForSegment(entry, segment);

    if (task) {
      tasks.push(task);
    }
  });

  return tasks;
};

export const commitHistoryPage = (entry, task, statuses, pageSize) => {
  if (!task || task.kind === 'empty') {
    entry.emptyDone = true;
    return { retry: false, expandSeed: true };
  }

  if (task.kind === 'single') {
    if (!entry.singles) {
      entry.singles = new Set();
    }

    entry.singles.add(String(task.cursor));
    return { retry: false, expandSeed: false };
  }

  const cursor = nextHistoryCursor({
    empty: false,
    ids: [String(task.cursor), String(task.bound)],
    oldest: task.bound,
  }, statuses, pageSize);
  const previous = task.cursor;

  if (cursor.done || !cursor.cursor || cursor.cursor === previous) {
    entry.covered = mergeCoverage(entry.covered.concat([{ lower: task.bound, upper: previous }]));
    return { retry: false, expandSeed: false };
  }

  entry.covered = mergeCoverage(entry.covered.concat([{ lower: cursor.cursor, upper: previous }]));

  return { retry: !spanCovered(entry.covered, task.bound, previous), expandSeed: false };
};

export const expandSeededScope = (entry, items) => {
  if (entry.seedExpanded || !entry.frozen || !entry.frozen.every(item => item.empty)) {
    return false;
  }

  const seeded = loadedRanges(items).filter(segment => !segment.skip && !segment.empty);

  if (!seeded.length) {
    return false;
  }

  entry.seedExpanded = true;
  entry.frozen = seeded.map(segment => ({
    upper: segment.newest,
    lower: segment.oldest,
    empty: false,
    single: !segment.ids || segment.ids.length < 2,
  }));

  return true;
};

// The exhausted cursor is the loaded oldest id, not the segment head.
export const pendingExhaustedCursor = (entry, oldest) => {
  if (!oldest) {
    return null;
  }

  if (!entry.exhausted) {
    entry.exhausted = { done: false, cursor: String(oldest), edge: String(oldest) };
  }

  if (entry.exhausted.done) {
    return null;
  }

  // A newer loaded tail must not pull the cursor back. A full page that was
  // not inserted (filter, stream clock, trim) still advanced this cursor.
  return entry.exhausted.cursor;
};

export const noteExhaustedPage = (entry, requestedCursor, statuses, pageSize) => {
  const cursor = nextExhaustedPage(statuses, pageSize);

  if (!entry.exhausted) {
    entry.exhausted = { done: false, cursor: requestedCursor, edge: requestedCursor };
  }

  if (cursor.done || !cursor.cursor || cursor.cursor === requestedCursor) {
    entry.exhausted.done = true;
    entry.exhausted.cursor = null;
    return false;
  }

  entry.exhausted.done = false;
  entry.exhausted.cursor = cursor.cursor;
  return true;
};

// Interior ids stay inside a loaded run. An empty list can be seeded. A single
// loaded id can gain older neighbours below it. A null gap stays open.
// extendExhaustedTail also appends ids older than a confirmed, gap-free tail.
export const placeReconcileIds = (items, insertIds, options = {}) => {
  const list = (items || []).slice();
  const hasId = list.some(id => id !== null && id !== undefined);
  const hasGap = list.some(id => id === null || id === undefined);

  if (!hasId && !hasGap && options.seed) {
    const ids = [];

    (insertIds || []).forEach(value => {
      const id = decimalId(value);

      if (id && ids.indexOf(id) === -1) {
        ids.push(id);
      }
    });
    ids.sort((left, right) => compareId(right, left));

    return { items: ids, inserted: ids.slice() };
  }

  const interior = spliceHistory(list, insertIds);
  const segments = segmentsOf(interior.items);
  const last = segments[segments.length - 1];
  const extendSingle = !!(last && last.length === 1);
  const extendTail = options.extendExhaustedTail === true;

  if (!last || (!extendSingle && !extendTail)) {
    return interior;
  }

  const tail = appendOlderThanTail(interior.items, insertIds);

  if (!tail.inserted.length) {
    return interior;
  }

  return { items: tail.items, inserted: interior.inserted.concat(tail.inserted) };
};

const detachMovedBody = (status, movedSince) => {
  if (!status || typeof status !== 'object' || !status.id) {
    return status;
  }

  const copy = { ...status };

  ['reblog', 'quote'].forEach(field => {
    const nested = copy[field];

    if (!nested || typeof nested !== 'object' || !nested.id) {
      return;
    }

    if (movedSince(nested.id)) {
      copy[field] = String(nested.id);
    } else {
      copy[field] = detachMovedBody(nested, movedSince);
    }
  });

  return copy;
};

// Drop a body whose stream clock moved after the request, including a nested
// boost or quote. The parent keeps the id so the newer stored body stays.
export const isExternalStatus = (status) => {
  if (!status) {
    return false;
  }

  const read = (key) => (typeof status.get === 'function' ? status.get(key) : status[key]);
  const visibility = read('visibility_ex') || read('visibility');

  return visibility === 'external';
};

// Newest-first. A null gap stays where it is. The inserted id is a decimal
// string, so compareId never coerces a 64-bit snowflake through Number.
export const insertIdDescending = (ids, id) => {
  const value = decimalId(id);

  if (!value) {
    return (ids || []).slice();
  }

  const next = [];
  let placed = false;

  (ids || []).forEach(existing => {
    if (!placed && existing !== null && existing !== undefined && compareId(value, String(existing)) > 0) {
      next.push(value);
      placed = true;
    }

    next.push(existing);
  });

  if (!placed) {
    next.push(value);
  }

  return next;
};

export const protectStatusBodies = (statuses, movedSince) => (statuses || []).reduce((kept, status) => {
  if (!status || !status.id || movedSince(status.id)) {
    return kept;
  }

  kept.push(detachMovedBody(status, movedSince));
  return kept;
}, []);

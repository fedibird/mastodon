import { SOFT_REAUDIT_INTERVAL_MS, sameTarget, targetsOverlap } from './reconcile';

let ownerSeq = 0;

export const nextFeedOwner = () => {
  ownerSeq += 1;
  return `feed-owner-${ownerSeq}`;
};

const canonicalTargets = (targets) => {
  const list = [];

  (targets || []).forEach(item => {
    if (!list.some(other => sameTarget(item, other))) {
      list.push(item);
    }
  });

  return list;
};

const sameTargetList = (left, right) => {
  const first = canonicalTargets(left);
  const second = canonicalTargets(right);

  if (first.length !== second.length) {
    return false;
  }

  return first.every(item => second.some(other => sameTarget(item, other)));
};

// One browser session. A closed or replaced view keeps its token so a late
// response can see that it no longer matches. Status epochs move when a
// stream frame changes that id, independent of feed_routes_revision.
export const createExternalFeedSession = () => {
  let tokenSeq = 0;
  let capabilityEpoch = 0;
  let streamClock = 0;
  let disposed = false;
  const views = new Map();
  const statusEpochs = new Map();
  const statusClocks = new Map();
  // Home and list catch-up can run while that column is unmounted. The feed
  // generation is not the view token: a route change or a later open still
  // invalidates a page that started with no snapshot.
  const feedEpochs = new Map();

  const bumpFeed = (key) => {
    if (!key) {
      return;
    }

    feedEpochs.set(key, (feedEpochs.get(key) || 0) + 1);
  };

  const feedKeyForTarget = (target) => {
    if (!target) {
      return null;
    }

    if (target.type === 'home') {
      return 'home';
    }

    if (target.type === 'list' && target.id) {
      return `list:${target.id}`;
    }

    return null;
  };

  const current = (key) => {
    const view = views.get(key);

    if (!view || view.closed) {
      return null;
    }

    return view;
  };

  const stampFor = (view) => `${view.token}:${view.membershipEpoch}:${capabilityEpoch}:${view.passEpoch}`;

  // A hard boundary drops the previous completion so a later soft trigger
  // cannot treat the wiped plan as already finished.
  const abandonSettlement = (view) => {
    view.passOpen = true;
    view.lastCompletedAt = 0;
    view.passIntent = 'hard';
    view.passOutage = view.pendingOutage || 0;
    view.passCoversOutage = true;
    view.fallbackOutage = null;
  };

  return {
    open (key, meta = {}) {
      const owner = meta.owner || nextFeedOwner();
      const targets = canonicalTargets(meta.targets);
      const existing = current(key);

      // Same key and the same targets share one audit. Each column keeps its
      // own lease, so closing one twice cannot release the other.
      if (existing && sameTargetList(existing.targets, targets)) {
        existing.leases.add(owner);
        return existing.token;
      }

      if (existing) {
        existing.closed = true;
        existing.epoch += 1;
        existing.membershipEpoch += 1;
        existing.leases = new Set();
      }

      bumpFeed(key);
      tokenSeq += 1;

      const view = {
        key,
        token: tokenSeq,
        epoch: 0,
        membershipEpoch: 0,
        passEpoch: 0,
        closed: false,
        leases: new Set([owner]),
        targets,
        running: false,
        rerun: false,
        progress: null,
        passOpen: true,
        passIntent: 'open',
        disconnectAudit: false,
        lastCompletedAt: 0,
        settledPasses: 0,
        pendingOutage: 0,
        passOutage: 0,
        passCoversOutage: false,
        fallbackOutage: null,
        recheckOutage: null,
        handledOutage: null,
      };

      views.set(key, view);
      return view.token;
    },

    ownerCount (key) {
      const view = current(key);

      return view && view.leases ? view.leases.size : 0;
    },

    close (key, token, owner) {
      const view = views.get(key);

      if (!view || view.closed || view.token !== token || !view.leases) {
        return false;
      }

      let lease = owner;

      if (!lease) {
        if (view.leases.size !== 1) {
          return false;
        }

        lease = Array.from(view.leases)[0];
      }

      if (!view.leases.has(lease)) {
        return 'absent';
      }

      view.leases.delete(lease);

      if (view.leases.size > 0) {
        return 'held';
      }

      view.closed = true;
      view.epoch += 1;
      view.membershipEpoch += 1;
      view.running = false;
      view.rerun = false;
      view.progress = null;
      return 'closed';
    },

    invalidate (key) {
      const view = current(key);

      if (!view) {
        return;
      }

      view.epoch += 1;
      view.membershipEpoch += 1;
      abandonSettlement(view);
    },

    // A hard pass boundary. Budget retries of the pass that is already running
    // do not call this. Soft resumes do not either.
    beginPass (key) {
      const view = current(key);

      if (!view) {
        return false;
      }

      view.passEpoch += 1;
      view.passOpen = true;
      view.passIntent = 'audit';
      view.lastCompletedAt = 0;
      view.passOutage = view.pendingOutage || 0;
      view.passCoversOutage = true;
      view.fallbackOutage = null;
      return true;
    },

    // cause `recheck` is a true reconnect or a long-hidden tab. It starts a new
    // pass immediately. A later notice for that same outage does not, even
    // after the pass has settled. `fallback` is a disconnect poll. The first
    // one starts an audit when no pass is open. A fallback during a pass that
    // started before a real outage keeps one follow-up and does not abort the
    // pass. The next fallback after that pass settles starts one audit for
    // that outage. A recheck or hard pass that already covers the outage
    // absorbs the follow-up. A settled pass otherwise waits
    // SOFT_REAUDIT_INTERVAL_MS. `soft` is a short tab return or a column
    // refresh and uses that same interval. None of these add a timer.
    requestPass (key, cause) {
      const view = current(key);

      if (!view) {
        return 'absent';
      }

      const now = Date.now();
      const age = view.lastCompletedAt > 0 ? now - view.lastCompletedAt : Infinity;
      const bump = (coversOutage) => {
        view.passEpoch += 1;
        view.passOpen = true;
        view.lastCompletedAt = 0;
        view.passOutage = view.pendingOutage || 0;
        view.passCoversOutage = coversOutage === true;

        if (coversOutage === true) {
          view.fallbackOutage = null;
        }

        if (view.running) {
          view.rerun = true;
          return 'queued';
        }

        return 'start';
      };

      if (cause === 'recheck') {
        view.disconnectAudit = false;
        const outage = view.pendingOutage || 0;

        // Same outage: user, list, and Mix can all report one reconnect.
        // Settlement does not forget that generation. A later disconnect
        // advances pendingOutage, so that reconnect is a new pass.
        if (view.recheckOutage === outage && view.passIntent === 'recheck' && view.passOpen) {
          view.fallbackOutage = null;
          view.passCoversOutage = true;
          view.passOutage = outage;

          if (view.running) {
            view.rerun = true;
          }

          return view.running ? 'queued' : 'start';
        }

        if (view.handledOutage === outage && view.recheckOutage === outage && !view.passOpen) {
          view.fallbackOutage = null;
          return 'skip';
        }

        view.passIntent = 'recheck';
        view.recheckOutage = outage;
        return bump(true);
      }

      if (cause === 'fallback') {
        const outage = view.pendingOutage || 0;
        const first = !view.disconnectAudit;

        view.disconnectAudit = true;

        if ((view.running || view.passOpen) && outage > (view.passOutage || 0)) {
          view.fallbackOutage = outage;
        }

        if (view.running) {
          return 'queued';
        }

        if (view.passOpen) {
          return 'start';
        }

        if (view.fallbackOutage !== null && view.fallbackOutage > (view.passOutage || 0)) {
          view.passIntent = 'audit';
          return bump(true);
        }

        const covered = view.passCoversOutage && (view.passOutage || 0) >= outage;

        if (age >= SOFT_REAUDIT_INTERVAL_MS || (first && !covered)) {
          view.passIntent = 'audit';
          return bump(outage > (view.passOutage || 0));
        }

        return 'skip';
      }

      if (view.running) {
        return 'queued';
      }

      if (view.passOpen) {
        return 'start';
      }

      if (age >= SOFT_REAUDIT_INTERVAL_MS) {
        view.passIntent = 'audit';
        view.fallbackOutage = null;
        return bump(true);
      }

      return 'skip';
    },

    noteSettled (key, token, stamp) {
      const view = views.get(key);

      if (!view || view.closed || view.token !== token || !view.passOpen) {
        return false;
      }

      if (stamp !== stampFor(view)) {
        return false;
      }

      if (view.passIntent === 'recheck') {
        view.handledOutage = view.recheckOutage;
      }

      view.passOpen = false;
      view.passIntent = null;
      view.lastCompletedAt = Date.now();
      view.settledPasses = (view.settledPasses || 0) + 1;
      return true;
    },

    outagePending (key) {
      const view = current(key);

      if (!view) {
        return false;
      }

      const outage = view.pendingOutage || 0;

      return outage > 0 && view.recheckOutage !== outage;
    },

    // One disconnect, or one long-hidden return, for the views that will be
    // rechecked. Repeating it without a new call does not create an outage.
    noteOutage (spec = {}) {
      const keys = new Set(spec.keys || []);

      if (!spec.keys && !spec.targets) {
        views.forEach(view => {
          if (!view.closed) {
            keys.add(view.key);
          }
        });
      } else if (spec.targets) {
        views.forEach(view => {
          if (!view.closed && targetsOverlap(view.targets, spec.targets)) {
            keys.add(view.key);
          }
        });
      }

      keys.forEach(key => {
        const view = current(key);

        if (!view) {
          return;
        }

        view.pendingOutage = (view.pendingOutage || 0) + 1;
      });
    },

    noteControl (parsed) {
      const targets = parsed && parsed.targets || [];

      views.forEach(view => {
        if (view.closed || !targetsOverlap(view.targets, targets)) {
          return;
        }

        view.membershipEpoch += 1;
        abandonSettlement(view);
      });

      targets.forEach(target => bumpFeed(feedKeyForTarget(target)));
    },

    // A new reconnect supersedes an in-flight catch-up for this feed, including
    // one that started while no view was registered.
    noteReconnect (key) {
      bumpFeed(key);
    },

    feedEpoch (key) {
      return feedEpochs.get(key) || 0;
    },

    noteStatus (id) {
      const key = String(id);
      const next = (statusEpochs.get(key) || 0) + 1;

      statusEpochs.set(key, next);
      streamClock += 1;
      statusClocks.set(key, streamClock);
      return next;
    },

    // Clock at the moment a request is built. An epoch that already existed
    // is not a conflict; only a clock that moves after this marker is.
    streamMarker () {
      return streamClock;
    },

    statusMovedSince (id, marker) {
      return (statusClocks.get(String(id)) || 0) > (marker || 0);
    },

    statusEpoch (id) {
      return statusEpochs.get(String(id)) || 0;
    },

    statusEpochsFor (ids) {
      const snapshot = {};

      (ids || []).forEach(id => {
        snapshot[String(id)] = statusEpochs.get(String(id)) || 0;
      });

      return snapshot;
    },

    snapshot (key, token, extra = {}) {
      const view = views.get(key);

      if (disposed || !view || view.closed || view.token !== token) {
        return null;
      }

      return {
        key,
        token: view.token,
        epoch: view.epoch,
        membershipEpoch: view.membershipEpoch,
        passEpoch: view.passEpoch,
        capabilityEpoch,
        permitted: extra.permitted === true,
        visibilitiesKey: extra.visibilitiesKey || '',
        sessionId: extra.sessionId,
        definitionFingerprint: extra.definitionFingerprint,
        statusEpochs: extra.statusEpochs || {},
        streamClock,
        settledPasses: view.settledPasses || 0,
        stamp: stampFor(view),
      };
    },

    isOpen (key, token) {
      const view = views.get(key);

      return !disposed && !!view && !view.closed && view.token === token;
    },

    passStamp (key, token) {
      const view = views.get(key);

      if (disposed || !view || view.closed || view.token !== token) {
        return null;
      }

      return stampFor(view);
    },

    // Checked ids and history cursors belong to one view token and one
    // membership/capability generation. A control event starts a new plan.
    progress (key, token) {
      const view = views.get(key);

      if (disposed || !view || view.closed || view.token !== token) {
        return null;
      }

      const stamp = `${view.token}:${view.membershipEpoch}:${capabilityEpoch}:${view.passEpoch}`;

      if (!view.progress || view.progress.stamp !== stamp) {
        view.progress = {
          stamp,
          membershipChecked: new Set(),
          bodyChecked: new Set(),
          history: {},
        };
      }

      return view.progress;
    },

    accept (snapshot) {
      if (!snapshot || disposed) {
        return { ok: false, reason: 'disposed' };
      }

      if (snapshot.capabilityEpoch !== capabilityEpoch) {
        return { ok: false, reason: 'capability' };
      }

      const view = views.get(snapshot.key);

      if (!view || view.closed || view.token !== snapshot.token || view.epoch !== snapshot.epoch) {
        return { ok: false, reason: 'view' };
      }

      if (view.membershipEpoch !== snapshot.membershipEpoch) {
        return { ok: false, reason: 'membership' };
      }

      if (view.passEpoch !== snapshot.passEpoch) {
        return { ok: false, reason: 'pass' };
      }

      const staleIds = Object.keys(snapshot.statusEpochs || {}).filter(id => (statusEpochs.get(id) || 0) !== snapshot.statusEpochs[id]);

      return { ok: true, staleIds };
    },

    openViews () {
      return Array.from(views.values()).filter(view => !view.closed).map(view => ({
        key: view.key,
        token: view.token,
        targets: view.targets.slice(),
      }));
    },

    matchingViews (targets) {
      return this.openViews().filter(view => targetsOverlap(view.targets, targets));
    },

    claim (key, token) {
      const view = views.get(key);

      if (disposed || !view || view.closed || view.token !== token) {
        return false;
      }

      if (view.running) {
        view.rerun = true;
        return false;
      }

      view.running = true;
      view.rerun = false;
      return true;
    },

    finish (key, token) {
      const view = views.get(key);

      if (!view || view.token !== token) {
        return { again: false, current: false };
      }

      view.running = false;

      if (view.closed || disposed) {
        view.rerun = false;
        return { again: false, current: false };
      }

      const again = view.rerun === true;

      view.rerun = false;
      return { again, current: true };
    },

    dispose () {
      disposed = true;
      capabilityEpoch += 1;
      views.forEach(view => {
        view.closed = true;
        view.epoch += 1;
        view.membershipEpoch += 1;
      });
    },

    capabilityMarker () {
      return capabilityEpoch;
    },

    capabilityCurrent (marker) {
      return !disposed && marker === capabilityEpoch;
    },

    bumpCapability () {
      capabilityEpoch += 1;
    },

    // Jest reuses this module. Logout keeps dispose() sticky; tests call this
    // so a later example is not rejected as signed out.
    resetForTests () {
      disposed = false;
      capabilityEpoch += 1;
      views.clear();
      statusEpochs.clear();
      statusClocks.clear();
      feedEpochs.clear();
      streamClock = 0;
    },
  };
};

export const externalFeedSession = createExternalFeedSession();

import { SOFT_REAUDIT_INTERVAL_MS, targetsOverlap } from './reconcile';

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

  return {
    open (key, meta = {}) {
      const existing = current(key);

      // Another column of the same home, list, or mix keeps the open audit.
      // Closing one owner must not drop the view the other column still holds.
      if (existing) {
        existing.owners += 1;
        return existing.token;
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
        owners: 1,
        targets: meta.targets || [],
        running: false,
        rerun: false,
        progress: null,
        passOpen: true,
        passIntent: 'open',
        disconnectAudit: false,
        lastCompletedAt: 0,
        settledPasses: 0,
      };

      views.set(key, view);
      return view.token;
    },

    ownerCount (key) {
      const view = current(key);

      return view ? view.owners : 0;
    },

    close (key, token) {
      const view = views.get(key);

      if (!view || view.closed || view.token !== token) {
        return false;
      }

      view.owners = Math.max(0, (view.owners || 1) - 1);

      if (view.owners > 0) {
        return 'held';
      }

      view.closed = true;
      view.epoch += 1;
      view.membershipEpoch += 1;
      return 'closed';
    },

    invalidate (key) {
      const view = current(key);

      if (!view) {
        return;
      }

      view.epoch += 1;
      view.membershipEpoch += 1;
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
      return true;
    },

    // cause `recheck` is a true reconnect or a long-hidden tab. It starts a new
    // pass immediately. `fallback` is a disconnect poll: the first one starts
    // the audit, later ones only continue it, and a settled pass waits
    // SOFT_REAUDIT_INTERVAL_MS. `soft` is a short tab return or a column
    // refresh and uses that same interval. None of these add a timer.
    requestPass (key, cause) {
      const view = current(key);

      if (!view) {
        return 'absent';
      }

      const now = Date.now();
      const age = view.lastCompletedAt > 0 ? now - view.lastCompletedAt : Infinity;
      const bump = () => {
        view.passEpoch += 1;
        view.passOpen = true;
        view.lastCompletedAt = 0;

        if (view.running) {
          view.rerun = true;
          return 'queued';
        }

        return 'start';
      };

      if (cause === 'recheck') {
        view.disconnectAudit = false;

        if (view.passIntent === 'recheck' && view.passOpen) {
          if (view.running) {
            view.rerun = true;
          }

          return view.running ? 'queued' : 'start';
        }

        view.passIntent = 'recheck';
        return bump();
      }

      if (cause === 'fallback') {
        const first = !view.disconnectAudit;

        view.disconnectAudit = true;

        if (view.running) {
          return 'queued';
        }

        if (view.passOpen) {
          return 'start';
        }

        if (first || age >= SOFT_REAUDIT_INTERVAL_MS) {
          view.passIntent = 'audit';
          return bump();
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
        return bump();
      }

      return 'skip';
    },

    noteSettled (key, token, passEpoch) {
      const view = views.get(key);

      if (!view || view.closed || view.token !== token || view.passEpoch !== passEpoch) {
        return false;
      }

      view.passOpen = false;
      view.passIntent = null;
      view.lastCompletedAt = Date.now();
      view.settledPasses = (view.settledPasses || 0) + 1;
      return true;
    },

    noteControl (parsed) {
      const targets = parsed && parsed.targets || [];

      views.forEach(view => {
        if (view.closed || !targetsOverlap(view.targets, targets)) {
          return;
        }

        view.membershipEpoch += 1;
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
      };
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
      const again = view.rerun && !view.closed && !disposed;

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

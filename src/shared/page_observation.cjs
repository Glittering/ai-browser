// shared/page_observation.cjs — bounded observation tokens and per-tab change journal.
//
// This module does not observe the DOM. It stores facts reported by the existing
// preload watcher and binds a full DOM/AX tree read to an immutable observation.
// Layout geometry and paint state are intentionally excluded from semantic identity.
'use strict';

const crypto = require('node:crypto');

const JOURNAL_LIMIT = 128;
const OBSERVATION_LIMIT = 32;
const CHANGE_LIMIT = 32;
const NOTICE_TEXT_LIMIT = 240;
const RECONCILE_SCAN_LIMIT = 8192;
const SAFE_EVENT_TYPES = new Set([
  'target_state_changed',
  'content_changed',
  'focus_changed',
  'notice',
  'url_changed',
  'document_replaced',
]);

const SEMANTIC_KEYS = [
  'id', 'role', 'label', 'text', 'type', 'states', 'actions', 'editor_type',
  'checked', 'selected', 'expanded', 'disabled', 'readonly', 'required',
  'href', 'url', 'name', 'placeholder', 'multiple', 'child_ids',
];

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v === undefined || typeof v === 'function') continue;
    out[key] = canonicalValue(v);
  }
  return out;
}

function semanticNode(node) {
  if (!node || typeof node !== 'object' || node.volatile === true) return null;
  const out = {};
  for (const key of SEMANTIC_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
    let value = node[key];
    if (key === 'states' || key === 'actions') {
      if (Array.isArray(value)) value = [...new Set(value.map(String))].sort();
    }
    if (key === 'label' || key === 'text' || key === 'placeholder' || key === 'name') {
      if (typeof value === 'string') value = value.replace(/\s+/g, ' ').trim();
    }
    out[key] = canonicalValue(value);
  }
  if (Array.isArray(node.children)) out.children = node.children.map(semanticNode).filter(Boolean);
  return out;
}

function semanticHash(tree) {
  const body = JSON.stringify(semanticNode(tree));
  return 'sha256:' + crypto.createHash('sha256').update(body).digest('hex');
}

function hashNode(node) {
  const body = JSON.stringify(semanticNode(node));
  return 'sha256:' + crypto.createHash('sha256').update(body).digest('hex');
}

function collectTargetFacts(tree) {
  const fingerprints = new Map();
  const parents = new Map();
  const walk = (node, parentId, volatileAncestor = false) => {
    if (!node || typeof node !== 'object') return;
    const id = typeof node.id === 'string' && node.id ? node.id : null;
    const volatile = volatileAncestor || node.volatile === true;
    if (id) {
      parents.set(id, parentId || null);
      if (!volatile) {
        const childIds = (Array.isArray(node.children) ? node.children : [])
          .filter((child) => child && child.volatile !== true)
          .map((child) => child && typeof child.id === 'string' ? child.id : null)
          .filter(Boolean).slice(0, 128);
        fingerprints.set(id, hashNode({ ...node, children: [], child_ids: childIds }));
      }
    }
    const nextParent = id || parentId || null;
    for (const child of Array.isArray(node.children) ? node.children : []) walk(child, nextParent, volatile);
  };
  walk(tree, null);
  return { fingerprints, parents };
}

function ancestorChain(parents, id) {
  const out = [];
  let parent = parents && parents.get(id);
  let depth = 0;
  while (parent && depth++ < 32) {
    out.push(parent);
    parent = parents.get(parent);
  }
  return out;
}

function createState({ tabId, webContents, initialDocumentEpoch = 0, watcherReady = false } = {}) {
  if (tabId === undefined || tabId === null) throw new TypeError('tabId is required');
  if (!webContents || typeof webContents !== 'object') throw new TypeError('webContents identity is required');
  return {
    tabId,
    webContents,
    documentEpoch: Math.max(0, Number(initialDocumentEpoch) || 0),
    semanticRevision: 0,
    eventCursor: 0,
    journal: [],
    observations: new Map(),
    watcherReady: watcherReady === true,
    observationBaselines: new Map(),
  };
}

function setWatcherReady(state, ready = true) {
  if (!state) return false;
  state.watcherReady = ready === true;
  return state.watcherReady;
}

function boundedString(value, max) {
  if (value === undefined || value === null) return undefined;
  return String(value).slice(0, max);
}

function boundedIds(value, max = 24) {
  if (!Array.isArray(value)) return undefined;
  const ids = [...new Set(value.filter((x) => typeof x === 'string' && x).map((x) => x.slice(0, 120)))].slice(0, max);
  return ids.length ? ids : undefined;
}

function normalizeChange(change) {
  if (!change || typeof change !== 'object') return null;
  const type = String(change.type || '');
  if (!SAFE_EVENT_TYPES.has(type)) return null;
  const out = { type };
  const targetId = boundedString(change.target_id || change.targetId, 120);
  if (targetId) out.target_id = targetId;
  const ancestorIds = boundedIds(change.ancestor_ids || change.ancestorIds, 16);
  if (ancestorIds) out.ancestor_ids = ancestorIds;
  const removedIds = boundedIds(change.removed_ids || change.removedIds, 24);
  if (removedIds) out.removed_ids = removedIds;
  const affectedIds = boundedIds(change.affected_ids || change.affectedIds, 24);
  if (affectedIds) out.affected_ids = affectedIds;
  if (change.scope === 'document') out.scope = 'document';
  for (const key of ['attribute', 'severity', 'source', 'url', 'frame_id', 'reason']) {
    const value = boundedString(change[key], key === 'url' ? 300 : 80);
    if (value !== undefined) out[key] = value;
  }
  for (const key of ['added', 'removed']) {
    const n = Number(change[key]);
    if (Number.isFinite(n) && n >= 0) out[key] = Math.min(100000, Math.trunc(n));
  }
  if (type === 'notice') {
    out.text = boundedString(change.text, NOTICE_TEXT_LIMIT) || '';
    if (!out.severity) out.severity = 'info';
    out.source = out.source || 'semantic_notice';
  }
  return out;
}

function appendChange(state, change, options = {}) {
  if (!state) return null;
  const clean = normalizeChange(change);
  if (!clean) return null;
  const now = Number(options.at);
  state.eventCursor += 1;
  state.semanticRevision += 1;
  const entry = {
    cursor: state.eventCursor,
    document_epoch: state.documentEpoch,
    semantic_revision: state.semanticRevision,
    at: Number.isFinite(now) ? now : Date.now(),
    ...clean,
  };
  state.journal.push(entry);
  if (state.journal.length > JOURNAL_LIMIT) state.journal.splice(0, state.journal.length - JOURNAL_LIMIT);
  return entry;
}

function appendDocumentReplacement(state, data = {}) {
  if (!state) return null;
  state.documentEpoch += 1;
  return appendChange(state, {
    type: 'document_replaced',
    frame_id: data.frame_id || data.frameId,
    url: data.url,
    reason: data.reason || 'frame_navigation',
  }, { at: data.at });
}

function getChanges(state, since = 0) {
  if (!state) return { ok: false, error: 'no-observation-state' };
  const cursor = Number(since);
  if (!Number.isSafeInteger(cursor) || cursor < 0) return { ok: false, error: 'invalid-cursor' };
  if (cursor > state.eventCursor) return { ok: false, error: 'cursor-ahead' };
  const oldest = state.journal.length ? state.journal[0].cursor : state.eventCursor + 1;
  const truncated = cursor < oldest - 1;
  const pending = truncated ? [] : state.journal.filter((entry) => entry.cursor > cursor);
  const events = pending.slice(0, CHANGE_LIMIT);
  const nextCursor = events.length ? events[events.length - 1].cursor : cursor;
  return {
    ok: true,
    tab: state.tabId,
    since: cursor,
    next_cursor: nextCursor,
    has_more: pending.length > events.length,
    document_epoch: state.documentEpoch,
    semantic_revision: state.semanticRevision,
    history_truncated: truncated,
    resync_required: truncated,
    events,
  };
}

function recentNotices(state) {
  return state.journal.filter((entry) => entry.type === 'notice').slice(-10);
}

function registerObservation(state, tree, options = {}) {
  if (!state) throw new TypeError('observation state is required');
  const projection = boundedString(options.projection || 'full', 80) || 'full';
  const hash = semanticHash(tree);
  const facts = collectTargetFacts(tree);
  const previous = state.observationBaselines.get(projection);
  if (previous) {
    const since = previous.event_cursor;
    const alreadyRecorded = state.journal.filter((event) => event.cursor > since);
    const ids = new Set([
      ...previous.facts.fingerprints.keys(),
      ...facts.fingerprints.keys(),
    ]);
    let scanned = 0;
    let overflow = false;
    for (const id of ids) {
      if (++scanned > RECONCILE_SCAN_LIMIT) { overflow = true; break; }
      const oldHash = previous.facts.fingerprints.get(id);
      const nextHash = facts.fingerprints.get(id);
      if (oldHash === nextHash) continue;
      const oldAncestors = ancestorChain(previous.facts.parents, id);
      if (alreadyRecorded.some((event) => eventTouchesTarget(event, id, oldAncestors))) continue;
      appendChange(state, {
        type: 'content_changed',
        target_id: id,
        ancestor_ids: oldAncestors,
        ...(nextHash === undefined ? { removed_ids: [id] } : {}),
        source: 'snapshot_reconcile',
      });
    }
    if (overflow) {
      appendChange(state, {
        type: 'content_changed', scope: 'document', source: 'snapshot_reconcile_overflow',
        reason: 'target_reconciliation_scan_limit',
      });
    }
  }
  const id = 'obs-' + crypto.randomBytes(16).toString('hex');
  const observation = {
    id,
    tab: state.tabId,
    document_epoch: state.documentEpoch,
    semantic_revision: state.semanticRevision,
    event_cursor: state.eventCursor,
    snapshot_hash: hash,
    captured_at: new Date().toISOString(),
    watcher_ready: state.watcherReady,
    coverage: options.coverage || 'main-document-mutations; all-frame-document-navigation',
    projection,
    recent_notices: recentNotices(state),
  };
  state.observations.set(id, {
    ...observation,
    webContents: state.webContents,
    targetParents: facts.parents,
  });
  while (state.observations.size > OBSERVATION_LIMIT) {
    const oldest = state.observations.keys().next().value;
    state.observations.delete(oldest);
  }
  state.observationBaselines.delete(projection);
  state.observationBaselines.set(projection, { event_cursor: state.eventCursor, hash, facts });
  while (state.observationBaselines.size > 8) state.observationBaselines.delete(state.observationBaselines.keys().next().value);
  return observation;
}

function eventTouchesTarget(event, target, ancestors = []) {
  if (!target) return false;
  const ancestorSet = new Set(ancestors);
  if (event.target_id === target || (event.ancestor_ids || []).includes(target) || (event.affected_ids || []).includes(target)) return true;
  for (const id of event.removed_ids || []) {
    if (id === target || ancestorSet.has(id)) return true;
  }
  // Ancestor state changes alter every descendant's interactivity/visibility.
  // Ancestor child-list changes do not: adding a sibling must not invalidate
  // every action in that container. Removing a target/ancestor is covered above.
  if (event.type === 'target_state_changed' && event.target_id && ancestorSet.has(event.target_id)) return true;
  return false;
}

function checkAction(state, input = {}) {
  const fail = (reason, extra = {}) => ({ status: 'stale', allowed: false, reason, changes: [], ...extra });
  if (!state) return fail('observation_state_missing');
  const token = state.observations.get(String(input.observationId || ''));
  if (!token) return fail('unknown_observation');
  if (input.tabId !== state.tabId || token.tab !== input.tabId) return fail('tab_mismatch');
  if (!input.webContents || input.webContents !== state.webContents || token.webContents !== state.webContents) return fail('webcontents_mismatch');
  if (!state.watcherReady || !token.watcher_ready) return fail('watcher_not_ready');
  if (token.document_epoch !== state.documentEpoch) return fail('document_replaced');
  const oldest = state.journal.length ? state.journal[0].cursor : state.eventCursor + 1;
  if (token.event_cursor < oldest - 1) return fail('history_truncated', { resync_required: true });
  const changes = state.journal.filter((entry) => entry.cursor > token.event_cursor);
  if (changes.some((entry) => entry.type === 'document_replaced')) return fail('document_replaced', { changes: changes.slice(0, CHANGE_LIMIT) });
  if (changes.some((entry) => entry.type === 'notice')) return fail('unread_notice', { changes: changes.filter((e) => e.type === 'notice').slice(0, CHANGE_LIMIT) });
  if (changes.some((entry) => entry.type === 'url_changed')) return fail('page_context_changed', { changes: changes.slice(0, CHANGE_LIMIT) });
  if (input.action === 'press' && changes.some((entry) => entry.type === 'focus_changed')) {
    return fail('focus_changed', { changes: changes.filter((e) => e.type === 'focus_changed').slice(0, CHANGE_LIMIT) });
  }
  if (input.target && !token.targetParents.has(String(input.target))) return fail('target_not_in_observation');
  if (changes.some((entry) => entry.scope === 'document' || (entry.type === 'content_changed' && !entry.target_id && !(entry.affected_ids || []).length))) {
    return fail('unscoped_change', { changes: changes.slice(0, CHANGE_LIMIT) });
  }
  const ancestors = ancestorChain(token.targetParents, String(input.target || ''));
  const targetChange = changes.find((entry) => eventTouchesTarget(entry, String(input.target || ''), ancestors));
  if (targetChange) return fail('target_changed', { changes: changes.filter((e) => eventTouchesTarget(e, String(input.target || ''), ancestors)).slice(0, CHANGE_LIMIT) });
  if (!changes.length) return { status: 'fresh', allowed: true, changes: [] };
  return { status: 'changed', allowed: true, changes: changes.slice(0, CHANGE_LIMIT) };
}

module.exports = {
  JOURNAL_LIMIT,
  OBSERVATION_LIMIT,
  CHANGE_LIMIT,
  NOTICE_TEXT_LIMIT,
  RECONCILE_SCAN_LIMIT,
  createState,
  setWatcherReady,
  appendChange,
  appendDocumentReplacement,
  getChanges,
  registerObservation,
  checkAction,
  semanticHash,
  semanticNode,
  collectTargetFacts,
};

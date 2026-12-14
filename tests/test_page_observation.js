// Page Observation version, bounded event journal, and action freshness contract.
import { describe, it, expect } from 'vitest';
import pageObservation from '../src/shared/page_observation.cjs';

const {
  JOURNAL_LIMIT,
  OBSERVATION_LIMIT,
  createState,
  appendChange,
  appendDocumentReplacement,
  setWatcherReady,
  getChanges,
  registerObservation,
  checkAction,
  semanticHash,
} = pageObservation;

function tree(label = 'Continue', bounds = { x: 10, y: 20, width: 100, height: 30 }) {
  return {
    id: 'root', role: 'root', children: [
      { id: 'e:main', role: 'main', label: 'Main', children: [
        { id: 'e:continue', role: 'button', label, states: ['visible', 'enabled'], actions: ['click'], bounds, children: [] },
        { id: 'e:other', role: 'button', label: 'Other', states: ['visible', 'enabled'], actions: ['click'], children: [] },
      ] },
    ],
  };
}

function readyState() {
  const s = createState({ tabId: 7, webContents: { id: 70 }, initialDocumentEpoch: 2 });
  setWatcherReady(s, true);
  return s;
}

describe('page observation semantic identity', () => {
  it('PO-001: geometry-only changes do not change semantic hash', () => {
    expect(semanticHash(tree('Continue', { x: 10, y: 20, width: 100, height: 30 })))
      .toBe(semanticHash(tree('Continue', { x: 500, y: 300, width: 100, height: 30 })));
  });

  it('PO-002: semantic label/state changes do change the hash', () => {
    expect(semanticHash(tree('Continue'))).not.toBe(semanticHash(tree('Submit')));
  });

  it('PO-002b: explicitly volatile subtrees do not affect semantic hash', () => {
    const a = { id: 'root', role: 'root', children: [
      { id: 'e:main', role: 'main', label: 'Main', children: [] },
      { id: 'e:carousel', role: 'generic', volatile: true, label: 'Slide A', children: [{ id: 'e:slide', role: 'text', volatile: true, label: 'Slide A' }] },
    ] };
    const b = { id: 'root', role: 'root', children: [
      { id: 'e:main', role: 'main', label: 'Main', children: [] },
      { id: 'e:carousel', role: 'generic', volatile: true, label: 'Slide B', children: [{ id: 'e:slide', role: 'text', volatile: true, label: 'Slide B' }] },
    ] };
    expect(semanticHash(a)).toBe(semanticHash(b));
  });

  it('PO-003: all form-control values are excluded from hash projection', () => {
    const a = { id: 'root', role: 'root', children: [{ id: 'e:input', role: 'textbox', type: 'text', label: 'Account', value: 'alpha-secret', states: ['visible'] }] };
    const b = { id: 'root', role: 'root', children: [{ id: 'e:input', role: 'textbox', type: 'text', label: 'Account', value: 'beta-secret', states: ['visible'] }] };
    expect(semanticHash(a)).toBe(semanticHash(b));
  });
});

describe('bounded change journal', () => {
  it('PO-010: short-lived notices remain in the journal after their nodes disappear', () => {
    const s = readyState();
    appendChange(s, { type: 'notice', severity: 'error', text: 'Save failed', target_id: 'e:toast' }, { at: 100 });
    // The node disappearing is a later event; the notice must remain retrievable.
    appendChange(s, { type: 'content_changed', target_id: 'e:toast', removed: 1 }, { at: 200 });
    const changes = getChanges(s, 0);
    expect(changes.events.map((e) => e.type)).toEqual(['notice', 'content_changed']);
    expect(changes.events[0].text).toBe('Save failed');
  });

  it('PO-011: cursors are monotonic and semantic revisions advance only for meaningful events', () => {
    const s = readyState();
    appendChange(s, { type: 'volatile_activity', target_id: 'e:video' });
    expect(s.eventCursor).toBe(0);
    expect(s.semanticRevision).toBe(0);
    appendChange(s, { type: 'target_state_changed', target_id: 'e:continue', attribute: 'disabled', value: 'true' });
    expect(s.eventCursor).toBe(1);
    expect(s.semanticRevision).toBe(1);
  });

  it('PO-012: retention is bounded and old cursors explicitly require resync', () => {
    const s = readyState();
    for (let i = 0; i < JOURNAL_LIMIT + 9; i++) {
      appendChange(s, { type: 'content_changed', target_id: `e:${i}`, added: 1 });
    }
    expect(s.journal).toHaveLength(JOURNAL_LIMIT);
    const old = getChanges(s, 0);
    expect(old.history_truncated).toBe(true);
    expect(old.resync_required).toBe(true);
    const current = getChanges(s, s.eventCursor - 1);
    expect(current.history_truncated).toBe(false);
    expect(current.events).toHaveLength(1);
  });

  it('PO-015: getChanges pages through more than 32 events without skipping cursors', () => {
    const s = readyState();
    for (let i = 0; i < 40; i++) appendChange(s, { type: 'content_changed', target_id: `e:${i}` });
    const first = getChanges(s, 0);
    expect(first.events).toHaveLength(32);
    expect(first.has_more).toBe(true);
    expect(first.next_cursor).toBe(32);
    const second = getChanges(s, first.next_cursor);
    expect(second.events.map((e) => e.cursor)).toEqual(Array.from({ length: 8 }, (_, i) => i + 33));
    expect(second.has_more).toBe(false);
  });

  it('PO-013: returned event metadata is bounded and excludes arbitrary payload fields', () => {
    const s = readyState();
    appendChange(s, {
      type: 'notice', severity: 'error', text: 'x'.repeat(1000),
      target_id: 'e:toast', html: '<script>secret</script>', value: 'secret',
    });
    const e = getChanges(s, 0).events[0];
    expect(e.text).toHaveLength(240);
    expect(e).not.toHaveProperty('html');
    expect(e).not.toHaveProperty('value');
  });

  it('PO-014: document replacement increments document epoch and enters journal', () => {
    const s = readyState();
    appendDocumentReplacement(s, { frame_id: 'main', url: 'https://example.test/new' });
    expect(s.documentEpoch).toBe(3);
    expect(getChanges(s, 0).events[0]).toMatchObject({ type: 'document_replaced', document_epoch: 3 });
  });
});

describe('observation tokens and conditional actions', () => {
  it('PO-020: a full tree read issues an opaque token with epoch/revision/cursor/hash', () => {
    const s = readyState();
    const o = registerObservation(s, tree(), { coverage: 'main-document' });
    expect(o).toMatchObject({ document_epoch: 2, semantic_revision: 0, event_cursor: 0, watcher_ready: true });
    expect(o.id).toMatch(/^obs-/);
    expect(o.snapshot_hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(registerObservation(s, tree(), {}).id).not.toBe(o.id);
  });

  it('PO-021: repeated identical reads do not manufacture semantic revisions', () => {
    const s = readyState();
    const first = registerObservation(s, tree(), {});
    const second = registerObservation(s, tree(), {});
    expect(second.snapshot_hash).toBe(first.snapshot_hash);
    expect(second.semantic_revision).toBe(first.semantic_revision);
    expect(s.eventCursor).toBe(0);
  });

  it('PO-022: a hash change between reads with no journal event is reconciled as a missed change', () => {
    const s = readyState();
    registerObservation(s, tree(), {});
    const next = registerObservation(s, tree('Submit'), {});
    expect(next.semantic_revision).toBe(1);
    expect(getChanges(s, 0).events[0]).toMatchObject({ type: 'content_changed', source: 'snapshot_reconcile' });
  });

  it('PO-022b: snapshot reconciliation catches a missed target mutation despite unrelated journal traffic', () => {
    const s = readyState();
    const first = registerObservation(s, tree(), {});
    appendChange(s, { type: 'target_state_changed', target_id: 'e:other', attribute: 'disabled' });
    const second = registerObservation(s, tree('Continue updated'), {});
    const reconciliation = getChanges(s, first.event_cursor).events;
    expect(reconciliation.some((e) => e.source === 'snapshot_reconcile' && e.target_id === 'e:continue')).toBe(true);
    expect(checkAction(s, { observationId: first.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'target_changed' });
    expect(second.event_cursor).toBeGreaterThan(first.event_cursor + 1);
  });

  it('PO-022c: an unobserved unrelated target change does not invalidate a different target', () => {
    const s = readyState();
    const first = registerObservation(s, tree(), {});
    registerObservation(s, tree('Continue changed'), {});
    expect(checkAction(s, { observationId: first.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:other' }))
      .toMatchObject({ status: 'changed', allowed: true });
  });

  it('PO-022d: volatile target identity remains available while volatile text is excluded', () => {
    const s = readyState();
    const a = { id: 'root', role: 'root', children: [
      { id: 'e:video-play', role: 'button', label: 'Play', volatile: true, actions: ['click'], children: [] },
      { id: 'e:main', role: 'main', label: 'Main', children: [] },
    ] };
    const b = { id: 'root', role: 'root', children: [
      { id: 'e:video-play', role: 'button', label: 'Pause', volatile: true, actions: ['click'], children: [] },
      { id: 'e:main', role: 'main', label: 'Main', children: [] },
    ] };
    const first = registerObservation(s, a, { projection: 'dom:interactive' });
    registerObservation(s, b, { projection: 'dom:interactive' });
    expect(s.eventCursor).toBe(0);
    expect(checkAction(s, { observationId: first.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:video-play' }))
      .toMatchObject({ status: 'fresh', allowed: true });
  });

  it('PO-022e: different tree projections do not look like page content removal', () => {
    const s = readyState();
    registerObservation(s, tree(), { projection: 'dom:full' });
    const interactiveOnly = { id: 'root', role: 'root', children: [tree().children[0].children[0]] };
    const second = registerObservation(s, interactiveOnly, { projection: 'dom:interactive' });
    expect(second.semantic_revision).toBe(0);
    expect(s.eventCursor).toBe(0);
    const changedFull = registerObservation(s, tree('Changed'), { projection: 'dom:full' });
    expect(changedFull.semantic_revision).toBe(1);
  });

  it('PO-023: fresh based_on allows an unchanged target', () => {
    const s = readyState();
    const o = registerObservation(s, tree(), {});
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'fresh', allowed: true });
  });

  it('PO-024: unrelated semantic changes are reported but do not block an unchanged target', () => {
    const s = readyState();
    const o = registerObservation(s, tree(), {});
    appendChange(s, { type: 'target_state_changed', target_id: 'e:other', attribute: 'disabled', value: 'true' });
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'changed', allowed: true, changes: [{ target_id: 'e:other' }] });
  });

  it('PO-025: changes to the target or its ancestor block before dispatch', () => {
    const s = readyState();
    const o = registerObservation(s, tree(), {});
    appendChange(s, { type: 'target_state_changed', target_id: 'e:continue', attribute: 'disabled', value: 'true' });
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'target_changed' });
  });

  it('PO-025b: ancestor disabled state blocks descendants, while sibling insertion does not', () => {
    const s = readyState();
    const o = registerObservation(s, tree(), {});
    appendChange(s, { type: 'target_state_changed', target_id: 'e:main', attribute: 'disabled', value: 'true' });
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'target_changed' });

    const s2 = readyState();
    const o2 = registerObservation(s2, tree(), {});
    appendChange(s2, { type: 'content_changed', target_id: 'e:main', added_ids: ['e:new-sibling'], added: 1 });
    expect(checkAction(s2, { observationId: o2.id, tabId: 7, webContents: s2.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'changed', allowed: true });
  });

  it('PO-025c: journal removal of the target blocks it even when only the parent mutation was observed', () => {
    const s = readyState();
    const o = registerObservation(s, tree(), {});
    appendChange(s, { type: 'content_changed', target_id: 'e:main', removed_ids: ['e:continue'], removed: 1 });
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'target_changed' });
  });

  it('PO-025d: reconciliation handles DSM-sized trees above the old 512-node cutoff', () => {
    const s = readyState();
    const makeTree = (changed = false) => ({ id: 'root', role: 'root', children: Array.from({ length: 900 }, (_, i) => ({
      id: `e:${i}`, role: 'button', label: changed && i === 1 ? 'Changed target' : `Button ${i}`,
      states: ['visible', 'enabled'], actions: ['click'], children: [],
    })) });
    const firstTree = makeTree(false);
    const o = registerObservation(s, firstTree, {});
    appendChange(s, { type: 'target_state_changed', target_id: 'e:0', attribute: 'disabled', value: 'true' });
    registerObservation(s, makeTree(true), {});
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:1' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'target_changed' });
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:2' }))
      .toMatchObject({ status: 'changed', allowed: true });
  });

  it('PO-026: unread notices block the next based-on action even if the notice disappeared', () => {
    const s = readyState();
    const o = registerObservation(s, tree(), {});
    appendChange(s, { type: 'notice', severity: 'error', text: 'Permission denied' });
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'unread_notice' });
  });

  it('PO-027: focus movement blocks press but not unrelated clicks', () => {
    const s = readyState();
    const o = registerObservation(s, tree(), {});
    appendChange(s, { type: 'focus_changed', target_id: 'e:other' });
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'press' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'focus_changed' });
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'changed', allowed: true });
  });

  it('PO-028: navigation, lost history, unknown token, or unready watcher fail closed', () => {
    const s = readyState();
    const o = registerObservation(s, tree(), {});
    appendDocumentReplacement(s, { url: 'https://example.test/next' });
    expect(checkAction(s, { observationId: o.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'document_replaced' });
    expect(checkAction(s, { observationId: 'obs-does-not-exist', tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'unknown_observation' });
    setWatcherReady(s, false);
    const newer = registerObservation(s, tree(), {});
    expect(checkAction(s, { observationId: newer.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'watcher_not_ready' });
  });

  it('PO-029: tokens cannot cross tabs or WebContents identities and are bounded', () => {
    const s = readyState();
    const first = registerObservation(s, tree(), {});
    expect(checkAction(s, { observationId: first.id, tabId: 8, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'tab_mismatch' });
    expect(checkAction(s, { observationId: first.id, tabId: 7, webContents: { id: 70 }, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'webcontents_mismatch' });
    for (let i = 0; i < OBSERVATION_LIMIT + 3; i++) registerObservation(s, tree(`Button ${i}`), {});
    expect(s.observations.size).toBe(OBSERVATION_LIMIT);
    expect(checkAction(s, { observationId: first.id, tabId: 7, webContents: s.webContents, action: 'click', target: 'e:continue' }))
      .toMatchObject({ status: 'stale', allowed: false, reason: 'unknown_observation' });
  });
});

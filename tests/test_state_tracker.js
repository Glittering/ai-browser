// tests/test_state_tracker.js — Tests for preload/watcher.cjs (the runtime tracker)
// @vitest-environment jsdom
//
// watcher.cjs is CommonJS and emits side effects through an injected
// onEvent(event, data) callback (bridge.js wires it to ipcRenderer). Here we
// inject a collector and assert on the real emitted events.

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const htmlPath = resolve(__dirname, 'test_pages/dynamic_content.html');
const dynamicHTML = readFileSync(htmlPath, 'utf-8');

let startTracking, stopTracking;
let extractTree;
let events = [];

async function loadModule(pathStr) {
  const mod = await import(pathStr);
  return mod.default || mod;
}

function emitted(eventType) {
  return events.filter(e => e.event === eventType);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Discovery: any emitted state_changed whose changes satisfy predicate
function anyChange(eventType, predicate) {
  return emitted(eventType).some(ev => (ev.data.changes || []).some(predicate));
}

beforeAll(async () => {
  document.documentElement.innerHTML = dynamicHTML;
  await new Promise(r => setTimeout(r, 600));
  registerDynamicHandlers();
  const ex = await loadModule('../src/preload/extractor.cjs');
  extractTree = ex.extractTree;
  const w = await loadModule('../src/preload/watcher.cjs');
  startTracking = w.startTracking;
  stopTracking = w.stopTracking;
});

// Register all event handlers from dynamic_content.html inline script
function registerDynamicHandlers() {
  let childCount = 1;
  document.getElementById('btn-insert-child').addEventListener('click', () => {
    const target = document.getElementById('mutation-target');
    const p = document.createElement('p');
    p.id = `p-child-${childCount}`;
    p.textContent = `Child ${childCount}`;
    target.appendChild(p);
    childCount++;
  });

  document.getElementById('btn-remove-child').addEventListener('click', () => {
    const target = document.getElementById('mutation-target');
    const lastChild = target.lastElementChild;
    if (lastChild && lastChild.id.startsWith('p-child-') && lastChild.id !== 'p-child-0') {
      target.removeChild(lastChild);
    }
  });

  let disabledState = false;
  document.getElementById('btn-toggle-disabled').addEventListener('click', () => {
    disabledState = !disabledState;
    document.getElementById('btn-insert-child').disabled = disabledState;
  });
}

beforeEach(async () => {
  // Reset page, re-extract (assigns data-ai-id), start a fresh watcher
  document.documentElement.innerHTML = dynamicHTML;
  await sleep(600);
  registerDynamicHandlers();
  extractTree();
  events = [];
  startTracking({ onEvent: (event, data) => events.push({ event, data }) });
});

afterEach(() => {
  stopTracking();
});

describe('watcher.cjs — state/dom tracking (runtime tracker)', () => {
  it('ST-RT-001: DOM insertion broadcasts state_changed/dom_changed', async () => {
    document.getElementById('btn-insert-child').click();
    await sleep(650); // wait past MUTATION_FLUSH_DELAY (500ms)
    const hasAdded = anyChange('state_changed', c => c.type === 'dom_changed' && c.added > 0);
    expect(hasAdded).toBe(true);
  });

  it('ST-RT-002: DOM removal broadcasts dom_changed with removed>0', async () => {
    // Insert one child first so there's something to remove
    document.getElementById('btn-insert-child').click();
    await sleep(650);
    events = []; // discard the insert event
    document.getElementById('btn-remove-child').click();
    await sleep(650);
    const hasRemoved = anyChange('state_changed', c => c.type === 'dom_changed' && c.removed > 0);
    expect(hasRemoved).toBe(true);
  });

  it('ST-RT-003: disabled attribute change broadcasts state_changed', async () => {
    document.getElementById('btn-toggle-disabled').click();
    await sleep(650);
    const hasDisabled = anyChange('state_changed', c => c.type === 'state_changed' && c.attribute === 'disabled');
    expect(hasDisabled).toBe(true);
  });

  it('ST-RT-004: unrelated attribute changes do not broadcast', async () => {
    // style.color is not in the observed attributeFilter
    const p0 = document.getElementById('p-child-0');
    p0.style.color = 'red';
    // A <p> child is not itself data-ai-id'd (no id); even if it were, style is
    // not tracked. No state_changed should arrive before the scan timer fires.
    await sleep(650);
    expect(emitted('state_changed')).toHaveLength(0);
  });

  it('ST-RT-005: stopTracking stops further broadcasts', async () => {
    stopTracking();
    document.getElementById('btn-insert-child').click();
    await sleep(650);
    expect(emitted('state_changed').length).toBe(0);
  });
});
describe('watcher.cjs — observation journal signals', () => {
  function hasObservationChange(predicate) {
    return emitted('observation_change').some((ev) => (ev.data.changes || []).some(predicate));
  }

  it('ST-OBS-001: captures a short-lived role=alert before it disappears', async () => {
    const notice = document.createElement('div');
    notice.setAttribute('role', 'alert');
    notice.textContent = 'Permission denied';
    notice.getBoundingClientRect = () => ({ left: 20, top: 20, right: 220, bottom: 48, width: 200, height: 28 });
    document.body.appendChild(notice);
    await sleep(30);
    notice.remove();
    await sleep(30);
    expect(emitted('notice_appeared').some((ev) => ev.data.text === 'Permission denied')).toBe(true);
  });

  it('ST-OBS-001b: captures text updates several descendants inside an existing live region', async () => {
    const alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    const span = document.createElement('span');
    alert.appendChild(span);
    alert.getBoundingClientRect = () => ({ left: 5, top: 5, right: 205, bottom: 35, width: 200, height: 30 });
    document.body.appendChild(alert);
    await sleep(20);
    events = [];
    span.textContent = 'Quota exceeded';
    await sleep(30);
    expect(emitted('notice_appeared').some((ev) => ev.data.text === 'Quota exceeded')).toBe(true);
  });

  it('ST-OBS-002: records characterData changes immediately with target identity', async () => {
    const target = document.createElement('button');
    target.setAttribute('data-ai-id', 'e:dynamic-button');
    target.textContent = 'Before';
    document.body.appendChild(target);
    await sleep(20);
    events = [];
    target.firstChild.nodeValue = 'After';
    await sleep(30);
    expect(hasObservationChange((c) => c.type === 'content_changed' && c.target_id === 'e:dynamic-button')).toBe(true);
  });

  it('ST-OBS-003: ignores mutations inside explicit volatile regions', async () => {
    const volatile = document.createElement('div');
    volatile.setAttribute('data-ai-volatile', 'true');
    const child = document.createElement('span');
    volatile.appendChild(child);
    document.body.appendChild(volatile);
    await sleep(20);
    events = [];
    child.textContent = 'frame 2';
    await sleep(30);
    expect(emitted('observation_change')).toHaveLength(0);
  });

  it('ST-OBS-007: removing a subtree with more than 24 observed IDs is explicitly fail-closed', async () => {
    const parent = document.createElement('div');
    parent.setAttribute('data-ai-id', 'e:large-parent');
    const subtree = document.createElement('section');
    for (let i = 0; i < 40; i++) {
      const child = document.createElement('button');
      child.setAttribute('data-ai-id', `e:removed-${i}`);
      subtree.appendChild(child);
    }
    parent.appendChild(subtree);
    document.body.appendChild(parent);
    await sleep(20);
    events = [];
    subtree.remove();
    await sleep(30);
    const changes = emitted('observation_change').flatMap((event) => event.data.changes || []);
    expect(changes.some((change) => change.type === 'content_changed' && change.scope === 'document')).toBe(true);
  });

  it('ST-OBS-006: semantic name and destination attributes are journaled', async () => {
    const button = document.createElement('a');
    button.setAttribute('data-ai-id', 'e:named-link');
    button.href = '/before';
    button.textContent = 'Open';
    document.body.appendChild(button);
    await sleep(20);
    events = [];
    button.setAttribute('aria-labelledby', 'new-label');
    button.setAttribute('href', '/after');
    await sleep(30);
    const changes = emitted('observation_change').flatMap((event) => event.data.changes || []);
    expect(changes.some((change) => change.target_id === 'e:named-link' && change.attribute === 'aria-labelledby')).toBe(true);
    expect(changes.some((change) => change.target_id === 'e:named-link' && change.attribute === 'href')).toBe(true);
  });

  it('ST-OBS-005: interaction-state attributes inside a volatile region are still journaled', async () => {
    const region = document.createElement('div');
    region.setAttribute('data-ai-volatile', 'true');
    const button = document.createElement('button');
    button.setAttribute('data-ai-id', 'e:volatile-action');
    region.appendChild(button);
    document.body.appendChild(region);
    await sleep(20);
    events = [];
    button.setAttribute('disabled', 'true');
    await sleep(30);
    expect(hasObservationChange((c) => c.type === 'target_state_changed' && c.target_id === 'e:volatile-action' && c.attribute === 'disabled')).toBe(true);
  });

  it('ST-OBS-004: explicit alert semantics win over volatile-region suppression', async () => {
    const volatile = document.createElement('div');
    volatile.setAttribute('data-ai-volatile', 'true');
    const notice = document.createElement('div');
    notice.setAttribute('role', 'alert');
    notice.textContent = 'Playback failed';
    notice.getBoundingClientRect = () => ({ left: 5, top: 5, right: 155, bottom: 35, width: 150, height: 30 });
    volatile.appendChild(notice);
    document.body.appendChild(volatile);
    await sleep(30);
    expect(emitted('notice_appeared').some((ev) => ev.data.text === 'Playback failed')).toBe(true);
  });
});

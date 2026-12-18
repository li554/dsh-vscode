// Host + client unit checks for the bundled progress-narration plugin.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { runInNewContext } = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'bundled', 'dsh-plugin-progress-narration');
const CLIENT_SOURCE = fs.readFileSync(path.join(PLUGIN_DIR, 'client.js'), 'utf8');

let failures = 0;
function check(label, ok, detail = '') {
  if (ok) {
    console.log('  ok   ' + label);
    return;
  }
  failures++;
  console.log('  FAIL ' + label + (detail ? '  ' + detail : ''));
}

function applyWith(mode, options = {}) {
  const sections = [];
  const contexts = [];
  const ctx = {
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => {};
      },
      context(context) {
        contexts.push(context);
        return () => {};
      },
    },
  };
  const config = { mode };
  if (options.rootsOnly === false) config.rootsOnly = false;
  return { ctx, sections, contexts, result: applyWith.mod.apply(ctx, config) };
}
applyWith.mod = null;

function assistantToolCall() {
  return { role: 'assistant', content: [{ type: 'tool-call', name: 'exec' }] };
}
function assistantWithText() {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'progress update' }, { type: 'tool-call', name: 'exec' }],
  };
}
function toolResult() {
  return { role: 'tool', content: [{ type: 'text', text: 'ok' }] };
}
function silentSession(steps, origin = 'user') {
  const messages = [];
  for (let i = 0; i < steps; i += 1) messages.push(assistantToolCall(), toolResult());
  return { header: { origin }, deriveMessages: () => messages };
}
function sessionFrom(messages, origin = 'user') {
  return { header: { origin }, deriveMessages: () => messages };
}

function findElement(node, matches) {
  if (!node || typeof node !== 'object') return undefined;
  if (typeof node.type === 'function') return findElement(node.type(node.props), matches);
  if (matches(node)) return node;
  for (const child of node.children || []) {
    const match = findElement(child, matches);
    if (match) return match;
  }
  return undefined;
}

function mountSlider() {
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    createRef: () => ({ current: null }),
    useRef: (current) => ({ current }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
  };
  const modules = {
    react,
    'react-dom': { createPortal: (node) => node },
    '@deepseek-ai/dsh-client-ui-primitives': {
      MenuSurface: 'dialog',
      useAnchoredPosition: () => ({ top: 10, left: 10 }),
    },
  };
  const slots = new Map();
  const writes = [];
  const form = {
    getSnapshot: () => ({ status: 'ready', value: { mode: 'balanced' } }),
    set: (field, value) => writes.push([field, value]),
  };
  const load = ({ factory }) => factory((name) => modules[name]).apply({
    slots: {
      inject: (_name, register) => register(),
      register: ({ name }, component) => slots.set(name, component),
    },
    configForms: { get: () => form },
  });
  runInNewContext(CLIENT_SOURCE, { window: { __ModuleLoader__: { load } }, document: { body: {} } });

  const trigger = findElement(slots.get('conversation.input.right')(), (node) => node.type === 'button');
  trigger.props.onClick();
  const slider = findElement(slots.get('shell.overlay')(), (node) => node.props?.role === 'slider');
  const captures = new Set();
  const track = {
    getBoundingClientRect: () => ({ left: 100, width: 306 }),
    focus() {},
    setPointerCapture: (id) => captures.add(id),
    hasPointerCapture: (id) => captures.has(id),
    releasePointerCapture: (id) => captures.delete(id),
  };
  slider.props.ref.current = track;
  const content = slider.children.find((node) => node.props?.ref);
  if (content) content.props.ref.current = { getBoundingClientRect: () => ({ left: 103, width: 300 }) };
  const pointer = (handler, pointerId, clientX) => slider.props[handler]({
    currentTarget: track, button: 0, pointerId, clientX, preventDefault() {},
  });
  return { slots, pointer, writes, captures };
}

(async () => {
  const mod = await import(pathToFileURL(path.join(PLUGIN_DIR, 'index.js')).href);
  applyWith.mod = mod;
  console.log('Host plugin checks');
  check('Config schema is exported (schemastery loaded)', Boolean(mod.Config));
  check('inject declares systemPrompt and agents', Array.isArray(mod.inject) && mod.inject.includes('systemPrompt') && mod.inject.includes('agents'));

  const gentle = applyWith('gentle');
  check('registers narration:policy section at order 10300', gentle.sections.length === 1 && gentle.sections[0].name === 'narration:policy' && gentle.sections[0].order === 10300);
  check('registers narration:silence context at order 9000', gentle.contexts.length === 1 && gentle.contexts[0].name === 'narration:silence' && gentle.contexts[0].order === 9000);
  check('gentle policy text', gentle.sections[0].text().includes('每 4–6 次工具调用'));
  check('balanced policy text', applyWith('balanced').sections[0].text().includes('每 2–3 次工具调用'));
  check('chatty policy text', applyWith('chatty').sections[0].text().includes('每完成一步'));
  for (const [alias, expected] of [['克制', '4–6'], ['标准', '2–3'], ['话多', '每完成一步'], ['quiet', '4–6'], ['normal', '2–3'], ['verbose', '每完成一步'], ['unknown', '2–3']]) {
    check(`mode alias ${alias} -> ${expected}`, applyWith(alias).sections[0].text().includes(expected));
  }

  for (const [mode, below, at] of [['gentle', 5, 6], ['balanced', 2, 3], ['chatty', 1, 2]]) {
    const run = applyWith(mode);
    const silentBelow = run.contexts[0].text({ agent: { session: silentSession(below) } });
    const silentAt = run.contexts[0].text({ agent: { session: silentSession(at) } });
    check(`${mode}: no reminder below threshold (${below})`, silentBelow === '', JSON.stringify(silentBelow));
    check(`${mode}: reminder at threshold (${at})`, silentAt.includes('[播报提醒]') && silentAt.includes(`连续 ${at} 步`), JSON.stringify(silentAt));
  }

  const rooted = applyWith('balanced').contexts[0];
  check('root agent with user origin gets reminder', rooted.text({ agent: { session: silentSession(4, 'user') } }).includes('[播报提醒]'));
  check('root agent with missing origin gets reminder', rooted.text({ agent: { session: silentSession(4, undefined) } }).includes('[播报提醒]'));
  check('subagent (origin=subagent) is skipped by default', rooted.text({ agent: { session: silentSession(4, 'subagent') } }) === '');
  const unrestricted = applyWith('balanced', { rootsOnly: false }).contexts[0];
  check('rootsOnly=false allows subagent reminder', unrestricted.text({ agent: { session: silentSession(4, 'subagent') } }).includes('[播报提醒]'));
  check('missing agent returns empty string', rooted.text({}) === '' && rooted.text(undefined) === '');

  const textStops = rooted.text({
    agent: {
      session: sessionFrom([
        assistantToolCall(), toolResult(), assistantToolCall(), toolResult(),
        assistantWithText(), toolResult(),
      ]),
    },
  });
  check('assistant prose stops silent-step counting', textStops === '', JSON.stringify(textStops));
  const throwing = rooted.text({ agent: { session: { header: { origin: 'user' }, deriveMessages() { throw new Error('boom'); } } } });
  check('deriveMessages failure falls back to empty string', throwing === '', JSON.stringify(throwing));
  check('ctx without agents service still produces reminders (no roots() dependency)', rooted.text({ agent: { session: silentSession(4, 'user') } }).includes('[播报提醒]'));

  let volatileMode = 'gentle';
  const volatile = applyWith({ get: () => volatileMode });
  check('volatile mode initial value', volatile.sections[0].text().includes('4–6'));
  volatileMode = 'chatty';
  check('volatile mode change updates policy', volatile.sections[0].text().includes('每完成一步'));
  check('volatile mode change updates threshold', volatile.contexts[0].text({ agent: { session: silentSession(2) } }).includes('[播报提醒]'));

  console.log('Client checks');
  try {
    const { slots, pointer, writes, captures } = mountSlider();
    check('client registers conversation.input.right trigger', slots.has('conversation.input.right'));
    check('client registers shell.overlay menu', slots.has('shell.overlay'));
    pointer('onPointerDown', 1, 253);
    pointer('onPointerMove', 1, 353);
    pointer('onPointerDown', 2, 153);
    pointer('onPointerMove', 2, 153);
    pointer('onPointerUp', 2, 153);
    pointer('onPointerCancel', 2, 153);
    pointer('onLostPointerCapture', 2, 153);
    check('only initiating pointer changes state', writes.length === 0 && captures.size === 1 && captures.has(1));
    pointer('onPointerUp', 1, 353);
    pointer('onLostPointerCapture', 1, 353);
    check('pointer release commits chatty mode', JSON.stringify(writes) === JSON.stringify([['mode', 'chatty']]), JSON.stringify(writes));

    const second = mountSlider();
    second.pointer('onPointerDown', 1, 253);
    second.pointer('onPointerMove', 1, 353);
    second.pointer('onPointerCancel', 1, 353);
    second.pointer('onPointerUp', 1, 353);
    check('pointer cancel discards preview', second.writes.length === 0 && second.captures.size === 0);
    second.pointer('onPointerDown', 2, 153);
    second.pointer('onPointerUp', 2, 153);
    check('subsequent click selects gentle', JSON.stringify(second.writes) === JSON.stringify([['mode', 'gentle']]), JSON.stringify(second.writes));
  } catch (error) {
    failures++;
    console.log('  FAIL client checks threw: ' + (error && error.stack ? error.stack : String(error)));
  }

  console.log('RESULT: ' + (failures === 0 ? 'PASS' : `FAIL (${failures} check(s))`));
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

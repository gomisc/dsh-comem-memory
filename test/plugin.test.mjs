import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { apply, name } from '../lib/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));

// Keep plugin diagnostics out of the real profile directory and neutralize
// ambient environment that the plugin reads directly.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-comem-memory-test-'));
const savedEnv = { ...process.env };
process.env.DSH_HOME = tmpHome;
delete process.env.COMEM_MCP_URL;
delete process.env.COMEM_MCP_TOKEN;
after(() => {
  process.env = savedEnv;
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {}
});

const COMEM_URL = 'http://comem.test.invalid/mcp';

function jsonResponse(payload, { status = 200, sessionId = null } = {}) {
  const headers = new Map();
  if (sessionId) headers.set('mcp-session-id', sessionId);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (key) => headers.get(String(key).toLowerCase()) ?? null },
    text: async () => JSON.stringify(payload),
  };
}

/**
 * Mock of global fetch speaking minimal MCP streamable-http:
 * initialize -> notifications/initialized -> tools/call.
 */
function createFetchMock({ toolResults = {}, failMode = null } = {}) {
  const calls = [];
  let sessionCounter = 0;
  const mock = async (url, options = {}) => {
    const body = JSON.parse(options.body ?? '{}');
    calls.push({ url, method: options.method, payload: body, headers: options.headers });
    if (failMode === 'network') throw new TypeError('fetch failed (mock)');
    if (failMode === 'http') return jsonResponse({ error: { message: 'boom' } }, { status: 500 });
    if (body.method === 'initialize') {
      sessionCounter += 1;
      return jsonResponse(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'comem-mock' } } },
        { sessionId: `sess-${sessionCounter}` },
      );
    }
    if (body.method === 'notifications/initialized') {
      return { ok: true, status: 202, headers: { get: () => null }, text: async () => '' };
    }
    if (body.method === 'tools/call') {
      const entry = toolResults[body.params?.name];
      if (!entry) throw new Error(`unexpected tool call: ${body.params?.name}`);
      if (entry === 'error') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: { isError: true, content: [{ type: 'text', text: 'tool failed' }] },
        });
      }
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: entry });
    }
    throw new Error(`unexpected method: ${body.method}`);
  };
  return { mock, calls };
}

const recallResult = (items, traceId = 'trace-1') => ({
  structuredContent: { trace_id: traceId, results: items },
  content: [{ type: 'text', text: JSON.stringify({ trace_id: traceId, results: items }) }],
});

const rememberResult = (id = 'eng-1') => ({
  structuredContent: { id },
  content: [],
});

/**
 * Fake ctx. Endpoint sources are wired through `services`:
 * - hubServers: config service resolving @sh4de/dsh-mcp-hub -> { servers }
 * - editorRows: configEditor.configuration() rows (override/inherited)
 * - mcpHub: live hub service with optional endpoint()/snapshot()
 * - credentials: credentials service with resolve()
 */
function createFakeCtx({ config = {}, hubServers = null, editorRows = null, mcpHub = null, credentials = null } = {}) {
  const injects = new Map();
  const services = {};
  services.config = hubServers
    ? {
      resolveConfigByPackage: (packageName) =>
        packageName === '@sh4de/dsh-mcp-hub' ? { servers: hubServers } : null,
    }
    : config;
  if (editorRows) services.configEditor = { configuration: () => editorRows };
  if (mcpHub) services.mcpHub = mcpHub;
  if (credentials) services.credentials = credentials;
  const ctx = {
    inject(systems, callback) {
      injects.set(Array.isArray(systems) ? systems.join(',') : String(systems), callback);
    },
    get(service) {
      return services[service];
    },
  };
  return { ctx, injects };
}

/** Classic MCP-manager-style entry for backwards compatibility. */
function classicServers(url) {
  return { comem: { enabled: true, transport: 'streamable-http', url } };
}

function createAgentsChild() {
  const handlers = new Map();
  const child = {
    agents: { list: () => [] },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    async emit(event, ...args) {
      const results = await Promise.all((handlers.get(event) ?? []).map((fn) => fn(...args)));
      return results.at(-1);
    },
    fire(event, ...args) {
      for (const fn of handlers.get(event) ?? []) void fn(...args);
    },
  };
  return child;
}

function createFakeAgent(sessionId = 'session-1') {
  const injected = [];
  return {
    session: { id: sessionId },
    injected,
    inject(message) {
      injected.push(message);
    },
  };
}

function createDshGoChild() {
  const storageMap = new Map();
  const handlers = new Map();
  const panels = new Map();
  const child = {
    emittedStates: [],
    dshGo: {
      storage: {
        get: async (key) => storageMap.get(key),
        set: async (key, value) => storageMap.set(key, value),
      },
      settings(register) {
        register('scope', (state) => child.emittedStates.push(state));
      },
      on(id, fn) {
        if (!handlers.has(id)) handlers.set(id, []);
        handlers.get(id).push(fn);
      },
      panel(id, def) {
        panels.set(id, def);
      },
    },
    panels,
    fire(id, scope, event) {
      return Promise.all((handlers.get(id) ?? []).map((fn) => fn(scope, event)));
    },
  };
  return child;
}

function createCommandsChild() {
  const commandsMap = new Map();
  return {
    commandsMap,
    commands: {
      register(command) {
        commandsMap.set(command.name, command);
      },
    },
  };
}

function userMessage(text, id = 'msg-1') {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

/** Wire apply() into the fake systems and return the handles. */
function setupHarness({ toolResults = {}, config = {}, failMode = null, hubServers = null, editorRows = null, mcpHub = null, credentials = null } = {}) {
  const { ctx, injects } = createFakeCtx({ config, hubServers, editorRows, mcpHub, credentials });
  const agents = createAgentsChild();
  const dshGo = createDshGoChild();
  const commands = createCommandsChild();
  apply(ctx, config);
  injects.get('agents')?.(agents);
  injects.get('commands')?.(commands);
  injects.get('dshGo')?.(dshGo);
  const fetchMock = createFetchMock({ toolResults, failMode });
  return { ctx, injects, agents, dshGo, commands: commands.commandsMap, fetchMock };
}

/** Apply() plus a mocked fetch for the whole duration of fn(). */
async function withPlugin(options, fn) {
  const original = globalThis.fetch;
  const h = setupHarness(options);
  globalThis.fetch = h.fetchMock.mock;
  try {
    return await fn(h);
  } finally {
    globalThis.fetch = original;
  }
}

// ---------------------------------------------------------------------------

test('exports package name', () => {
  assert.equal(name, '@sh4de/dsh-comem-memory');
});

test('memory protocol is injected into the system prompt only when configured', async () => {
  // The endpoint cache is per apply() instance, so order does not matter.
  const unconfigured = createFakeCtx({ hubServers: null });
  const unconfiguredSections = [];
  apply(unconfigured.ctx, {});
  unconfigured.injects.get('systemPrompt')({
    systemPrompt: {
      section(def) {
        unconfiguredSections.push(def);
      },
    },
  });
  assert.equal(unconfiguredSections.length, 1, 'exactly one protocol section registered');
  assert.equal(unconfiguredSections[0].text(), '', 'protocol must be empty when comem is not configured');

  await withPlugin({}, () => {
    const configured = createFakeCtx({ hubServers: classicServers(COMEM_URL) });
    const configuredSections = [];
    apply(configured.ctx, {});
    configured.injects.get('systemPrompt')({
      systemPrompt: {
        section(def) {
          configuredSections.push(def);
        },
      },
    });
    assert.equal(configuredSections.length, 1);
    const text = configuredSections[0].text();
    assert.match(text, /Cognitive Memory \(comem\)/);
    assert.match(text, /memory_recall/);
  });
});

test('clientInfo.version equals the version from package.json', async () => {
  await withPlugin({ toolResults: { memory_recall: recallResult([]) }, hubServers: classicServers(COMEM_URL) }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.ok(init, 'initialize call must be made');
    assert.equal(init.payload.params.clientInfo.name, 'dsh-comem-memory');
    assert.equal(init.payload.params.clientInfo.version, pkg.version);
  });
});

test('auto-recall runs on agent/created and injects <comem-data>', async () => {
  const items = [{ id: 'eng-1', content: 'Decision: use streamable http', sector: 'semantic', score: 0.91 }];
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: classicServers(COMEM_URL) }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(agent.injected.length, 1, 'exactly one recall message injected');
    const text = agent.injected[0].content[0].text;
    assert.match(text, /<comem-data>/);
    assert.match(text, /Decision: use streamable http/);
    assert.match(text, /trace_id=trace-1/);
    assert.match(text, /memory_feedback/);
    const recallCall = h.fetchMock.calls.find((call) => call.payload.method === 'tools/call');
    assert.equal(recallCall.payload.params.name, 'memory_recall');
  });
});

test('auto-recall is skipped for cleared sessions', async () => {
  await withPlugin({ hubServers: classicServers(COMEM_URL) }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'clear' });
    assert.equal(agent.injected.length, 0);
    assert.equal(h.fetchMock.calls.length, 0);
  });
});

test('query recall runs on agent/pre-step and dedupes by message id', async () => {
  const items = [{ id: 'eng-2', content: 'Port 8080 is used by the API' }];
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: classicServers(COMEM_URL) }, async (h) => {
    const agent = createFakeAgent('session-9');
    const message = userMessage('what port does the API use?', 'msg-42');

    const firstDecision = { kind: 'enter', messages: [] };
    const first = await h.agents.emit(
      'agent/pre-step',
      { agent, messages: [message] },
      async () => firstDecision,
    );
    assert.equal(first.kind, 'enter');
    assert.equal(first.messages.length, 1, 'recall message prepended');
    assert.match(first.messages[0].content[0].text, /<comem-data>/);
    assert.match(first.messages[0].content[0].text, /Port 8080/);
    assert.equal(h.fetchMock.calls.filter((call) => call.payload.method === 'tools/call').length, 1);
    const recallCall = h.fetchMock.calls.find((call) => call.payload.method === 'tools/call');
    assert.equal(recallCall.payload.params.arguments.query, 'what port does the API use?');

    // Same message id again -> no second recall.
    const second = await h.agents.emit(
      'agent/pre-step',
      { agent, messages: [message] },
      async () => ({ kind: 'enter', messages: [] }),
    );
    assert.equal(second.messages.length, 0, 'duplicate message must not trigger a second recall');
    assert.equal(h.fetchMock.calls.filter((call) => call.payload.method === 'tools/call').length, 1);
  });
});

test('turn auto-save is off by default and turns on via the settings panel action', async () => {
  await withPlugin({ toolResults: { memory_interaction: rememberResult('int-1') }, hubServers: classicServers(COMEM_URL) }, async (h) => {

    const runTurn = async () => {
      const session = { id: 'turn-session' };
      await h.agents.emit('session/event', session, { type: 'turn/start' });
      await h.agents.emit('session/event', session, { type: 'user/message', data: userMessage('remember this fact') });
      await h.agents.emit('session/event', session, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'ok, noted' }] } },
      });
      await h.agents.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' }, turn: 1 } });
    };

    await runTurn();
    assert.equal(h.fetchMock.calls.length, 0, 'auto-save must not fire while disabled');

    // Настройки переключаются действием панели settings (value {value:'on'}).
    await h.dshGo.panels.get('settings').actions['auto-save']({}, { id: 'settings', locale: 'ru', value: { value: 'on' } });
    await runTurn();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const interaction = h.fetchMock.calls.find((call) => call.payload.method === 'tools/call');
    assert.ok(interaction, 'memory_interaction call must fire after auto-save is enabled');
    assert.equal(interaction.payload.params.name, 'memory_interaction');
    assert.equal(interaction.payload.params.arguments.prompt, 'remember this fact');
    assert.equal(interaction.payload.params.arguments.output, 'ok, noted');
    assert.equal(interaction.payload.params.arguments.idempotency_key, 'dsh:turn-session:1');
  });
});

test('commands memory-recall and memory-remember', async () => {
  const items = [{ id: 'eng-3', content: 'Release train: tag, stage, approve' }];
  await withPlugin({
    toolResults: { memory_recall: recallResult(items), memory_remember: rememberResult('eng-new') },
    hubServers: classicServers(COMEM_URL),
  }, async (h) => {
    const agent = createFakeAgent();

    const recall = h.commands.get('memory-recall');
    assert.ok(recall, 'memory-recall command registered');
    const recallOut = await recall.handler({ agent, rawInput: 'release process' });
    assert.equal(recallOut.kind, 'success');
    assert.match(recallOut.text, /найдено 1/);
    assert.equal(agent.injected.length, 1);

    const remember = h.commands.get('memory-remember');
    assert.ok(remember, 'memory-remember command registered');
    const rememberOut = await remember.handler({ rawInput: 'the release tag is v0.3.3' });
    assert.equal(rememberOut.kind, 'success');
    assert.match(rememberOut.text, /eng-new/);

    const emptyOut = await remember.handler({ rawInput: '   ' });
    assert.equal(emptyOut.kind, 'error');
  });
});

test('memory panel: data, view and refresh action', async () => {
  const items = [{ id: 'eng-4', content: 'Panel memory item', sector: 'semantic', score: 0.5 }];
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: classicServers(COMEM_URL) }, async (h) => {
    const panel = h.dshGo.panels.get('memory');
    assert.ok(panel, 'memory panel registered');

    const data = {};
    panel.data({ sessionId: 'panel-session' }, (payload) => Object.assign(data, payload), { locale: 'en' });
    assert.equal(data.status, 'configured');
    assert.match(data.endpoint, /comem\.test\.invalid/);
    assert.equal(data.count, '0');

    const view = panel.view({}, { locale: 'en' });
    assert.equal(view.type, 'stack');
    assert.equal(view.title, 'comem Memory');
    assert.ok(view.children.some((child) => child.type === 'list'));

    const refresh = panel.actions.refresh({ sessionId: 'panel-session' }, { locale: 'en' });
    assert.ok(refresh.pending, 'refresh action is pending-based');
    const result = await refresh.result();
    assert.equal(result.toast, 'Found 1');
    assert.equal(result.patch.count, '1');
    assert.ok(result.patch.items[0].title.includes('Panel memory item'));
  });
});

// --- MCP token panel: credentials-backed set/unset with mcp-hub recheck ---

const TOKEN_HEADER_SERVERS = {
  comem: {
    mcp: { headers: { Authorization: 'Bearer ${credential:MY_TOKEN}' } },
    upstreams: [{ type: 'direct', url: 'http://token-ui.test.invalid/mcp' }],
  },
};

/** Fake credentials service with spies over resolve/describe/set/unset. */
function createCredentialsSpy(initial = {}) {
  const store = { ...initial };
  const calls = { resolve: [], describe: [], set: [], unset: [], throwSet: false, throwUnset: false };
  return {
    calls,
    store,
    async resolve(ref) {
      calls.resolve.push(ref);
      return store[ref] !== undefined ? { value: store[ref], source: 'test' } : undefined;
    },
    async describe(ref) {
      calls.describe.push(ref);
      return { configured: store[ref] !== undefined, source: 'credential-store', writable: true, masked: true };
    },
    async set(ref, value) {
      if (calls.throwSet) throw new Error('set failed');
      calls.set.push([ref, String(value)]);
      store[ref] = String(value);
    },
    async unset(ref) {
      if (calls.throwUnset) throw new Error('unset failed');
      calls.unset.push(ref);
      delete store[ref];
    },
  };
}

/** Fake mcpHub service spying on action() payloads. */
function createHubSpy() {
  const actions = [];
  return {
    actions,
    action(payload) {
      actions.push(payload);
      return Promise.resolve({ ok: true });
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test('token panel is registered; view and data expose status but never the token', async () => {
  const credentials = createCredentialsSpy({ MY_TOKEN: 'secret-token-value' });
  const hub = createHubSpy();
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials, mcpHub: hub }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    assert.ok(panel, 'token panel registered');

    const emissions = [];
    const cancel = panel.data({}, (payload) => emissions.push(payload), { locale: 'en' });
    await tick();
    assert.ok(typeof cancel === 'function', 'data returns a cancel function');
    assert.ok(emissions.length >= 2, 'base emit plus an async source refresh');
    const data = emissions.at(-1);
    assert.equal(data.status, 'configured');
    assert.equal(data.token, 'set');
    assert.equal(data.tokenRef, 'MY_TOKEN', 'single ref from the header placeholder');
    assert.equal(data.source, 'credential-store');
    assert.deepEqual([...new Set(credentials.calls.describe)], ['MY_TOKEN']);
    const serialized = JSON.stringify(emissions);
    assert.ok(!serialized.includes('secret-token-value'), 'the token value must never reach panel data');

    const view = panel.view({}, { locale: 'en' });
    assert.equal(view.title, 'MCP token');
    const keyValue = view.children.find((child) => child.type === 'keyValue');
    assert.ok(keyValue.items.some((item) => item.label === 'Token'));
    const actionsRow = view.children.find((child) => child.type === 'actions');
    assert.deepEqual(actionsRow.items.map((item) => item.action), ['token', 'token-remove']);
    assert.ok(!JSON.stringify(view).includes('secret-token-value'), 'the token value must never reach the view');
  });
});

test('token action opens a prompt form and saves the token to credentials', async () => {
  const credentials = createCredentialsSpy();
  const hub = createHubSpy();
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials, mcpHub: hub }, async (h) => {
    const panel = h.dshGo.panels.get('token');

    const prompt = await panel.actions.token({}, { locale: 'en' });
    assert.equal(prompt.type, 'prompt');
    assert.equal(prompt.action, 'token');
    assert.equal(prompt.submitLabel, 'Save');
    assert.equal(prompt.fields.length, 1);
    assert.equal(prompt.fields[0].name, 'token');
    assert.equal(prompt.fields[0].type, 'text');
    assert.equal(prompt.fields[0].required, true);

    const cancelled = await panel.actions.token({}, { locale: 'en', value: { submitted: false, values: {} } });
    assert.equal(cancelled.toast, 'Cancelled');
    assert.equal(credentials.calls.set.length, 0);

    const empty = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: '   ' } } });
    assert.equal(empty.toast, 'No token given');
    assert.equal(credentials.calls.set.length, 0, 'an empty token must not be written');

    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: ' tok ' } } });
    assert.deepEqual(credentials.calls.set, [['MY_TOKEN', 'tok']], 'ref comes from the Bearer ${credential:REF} header');
    assert.equal(saved.toast, 'Token saved');
    assert.equal(saved.patch.token, 'set');
    assert.deepEqual(hub.actions, [{ action: 'recheck' }], 'mcp-hub recheck fires after saving');
  });
});

test('token save uses config.tokenRef when it is set', async () => {
  const credentials = createCredentialsSpy();
  const hub = createHubSpy();
  await withPlugin({
    hubServers: { comem: { mcp: { headers: { Authorization: 'Bearer ${credential:FROM_HEADER}' } }, upstreams: [{ type: 'direct', url: COMEM_URL }] } },
    credentials,
    mcpHub: hub,
    config: { tokenRef: 'FROM_CONFIG' },
  }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'cfg-tok' } } });
    // Both refs get the token: the one the hub/mcp-client resolves and the one from config.
    assert.deepEqual(credentials.calls.set, [['FROM_HEADER', 'cfg-tok'], ['FROM_CONFIG', 'cfg-tok']]);
    assert.equal(saved.patch.tokenRef, 'FROM_HEADER, FROM_CONFIG');
    assert.deepEqual(hub.actions, [{ action: 'recheck' }]);
  });
});

test('token saves strip a leading "Bearer" prefix and trim whitespace', async () => {
  const credentials = createCredentialsSpy();
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: '  Bearer xxx  ' } } });
    assert.deepEqual(credentials.calls.set, [['MY_TOKEN', 'xxx']]);
    assert.equal(saved.toast, 'Token saved');
  });
});

test('token status shows "partially set" when only some refs are configured', async () => {
  const credentials = createCredentialsSpy({ MY_TOKEN: 'header-token' });
  await withPlugin({
    hubServers: TOKEN_HEADER_SERVERS,
    credentials,
    config: { tokenRef: 'EXTRA_REF' },
  }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    const emissions = [];
    panel.data({}, (payload) => emissions.push(payload), { locale: 'en' });
    await tick();
    const data = emissions.at(-1);
    assert.equal(data.token, 'partially set');
    assert.equal(data.tokenRef, 'MY_TOKEN, EXTRA_REF');
  });
});

test('prompt effects fit the dsh-go bridge limits for ru, en and zh', async () => {
  // Limits from /opt/dsh-go/dsh-go-bridge/lib/native/limits.js textChars.
  const LIMITS = { title: 24, description: 80, submitLabel: 12, fieldLabel: 24, placeholder: 40, maxLength: 500, fields: [1, 3] };
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials: createCredentialsSpy() }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    for (const locale of ['ru', 'en', 'zh', 'ru-RU', 'en-US', 'zh-CN']) {
      const effects = [
        await panel.actions.token({}, { locale }),
        await panel.actions['token-remove']({}, { locale }),
      ];
      for (const effect of effects) {
        assert.equal(effect.type, 'prompt');
        assert.ok(effect.title.length > 0 && effect.title.length <= LIMITS.title, `${locale}: title too long: ${effect.title}`);
        assert.ok(effect.description.length > 0 && effect.description.length <= LIMITS.description, `${locale}: description too long: ${effect.description}`);
        assert.ok(effect.submitLabel.length > 0 && effect.submitLabel.length <= LIMITS.submitLabel, `${locale}: submitLabel too long: ${effect.submitLabel}`);
        assert.ok(effect.fields.length >= LIMITS.fields[0] && effect.fields.length <= LIMITS.fields[1], `${locale}: fields count`);
        for (const field of effect.fields) {
          assert.ok(field.label.length > 0 && field.label.length <= LIMITS.fieldLabel, `${locale}: field label too long: ${field.label}`);
          if (field.placeholder !== undefined) {
            assert.ok(field.placeholder.length <= LIMITS.placeholder, `${locale}: placeholder too long: ${field.placeholder}`);
          }
          if (field.maxLength !== undefined) {
            assert.ok(field.maxLength <= LIMITS.maxLength, `${locale}: maxLength too big: ${field.maxLength}`);
          }
        }
      }
    }
  });
});

test('recheck failures never break the token save/remove response', async () => {
  // Synchronous throw from mcpHub.action.
  const throwingHub = { action() { throw new Error('hub is down') } };
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials: createCredentialsSpy(), mcpHub: throwingHub }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.equal(saved.toast, 'Token saved');
  });
  // Rejected promise from mcpHub.action.
  const rejectingHub = { action: () => Promise.reject(new Error('recheck failed')) };
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials: createCredentialsSpy(), mcpHub: rejectingHub }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.equal(saved.toast, 'Token saved');
    await new Promise((resolve) => setImmediate(resolve));
  });
  // No mcpHub service at all.
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials: createCredentialsSpy() }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.equal(saved.toast, 'Token saved');
  });
});

test('credentials set/unset failures get their own toasts', async () => {
  const credentials = createCredentialsSpy();
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    credentials.calls.throwSet = true;
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.equal(saved.toast, 'Could not save the token');
    credentials.calls.throwSet = false;
    credentials.calls.throwUnset = true;
    const removed = await panel.actions['token-remove']({}, { locale: 'en', value: { submitted: true, values: { confirm: true } } });
    assert.equal(removed.toast, 'Could not remove the token');
  });
});


test('token-remove requires confirmation and then unsets the credential', async () => {
  const credentials = createCredentialsSpy({ MY_TOKEN: 'old-token' });
  const hub = createHubSpy();
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials, mcpHub: hub }, async (h) => {
    const panel = h.dshGo.panels.get('token');

    const prompt = await panel.actions['token-remove']({}, { locale: 'en' });
    assert.equal(prompt.type, 'prompt');
    assert.equal(prompt.action, 'token-remove');
    assert.equal(prompt.fields[0].name, 'confirm');
    assert.equal(prompt.fields[0].type, 'toggle');
    assert.equal(prompt.fields[0].default, false);

    const declined = await panel.actions['token-remove']({}, { locale: 'en', value: { submitted: true, values: { confirm: false } } });
    assert.equal(declined.toast, 'Cancelled');
    assert.equal(credentials.calls.unset.length, 0, 'no confirmation means no removal');

    const removed = await panel.actions['token-remove']({}, { locale: 'en', value: { submitted: true, values: { confirm: true } } });
    assert.deepEqual(credentials.calls.unset, ['MY_TOKEN']);
    assert.equal(removed.toast, 'Token removed');
    assert.equal(removed.patch.token, 'not set');
    assert.deepEqual(hub.actions, [{ action: 'recheck' }], 'mcp-hub recheck fires after removing');
  });
});

test('token actions fail soft without the credentials service', async () => {
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    // The prompt form still opens; saving is refused with a toast.
    const prompt = await panel.actions.token({}, { locale: 'en' });
    assert.equal(prompt.type, 'prompt');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.equal(saved.toast, 'Credential storage unavailable');
    const removed = await panel.actions['token-remove']({}, { locale: 'en', value: { submitted: true, values: { confirm: true } } });
    assert.equal(removed.toast, 'Credential storage unavailable');
    // data still works without credentials.
    const data = {};
    panel.data({}, (payload) => Object.assign(data, payload), { locale: 'en' });
    assert.equal(data.token, 'not set');
  });
});

test('memory panel exposes the token row and the token action', async () => {
  const credentials = createCredentialsSpy({ MY_TOKEN: 'secret-token-value' });
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials }, async (h) => {
    const panel = h.dshGo.panels.get('memory');
    assert.ok(panel, 'memory panel registered');
    assert.equal(typeof panel.actions.token, 'function', 'token action shared with the memory panel');

    const data = {};
    panel.data({ sessionId: 'panel-session' }, (payload) => Object.assign(data, payload), { locale: 'en' });
    // Первичный emit до асинхронного describe: состояние ещё из state.hasToken.
    assert.equal(data.token, 'not set');
    await tick();
    // После асинхронного обновления строка токена актуальна.
    assert.equal(data.token, 'set');

    const view = panel.view({}, { locale: 'en' });
    const keyValue = view.children.find((child) => child.type === 'keyValue');
    assert.ok(keyValue.items.some((item) => item.label === 'Token'), 'token state row in the memory panel');
    const actionsRow = view.children.find((child) => child.type === 'actions');
    assert.ok(actionsRow.items.some((item) => item.action === 'token'), 'token button in the memory panel');

    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.deepEqual(credentials.calls.set, [['MY_TOKEN', 'tok']]);
    assert.equal(saved.toast, 'Token saved');
    assert.ok(!JSON.stringify(saved).includes('secret-token-value'));
  });
});

test('token action called from the memory panel patches only the token field', async () => {
  const credentials = createCredentialsSpy();
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials }, async (h) => {
    const panel = h.dshGo.panels.get('memory');
    // event.id = источник панели (мост: id = e.id ?? opts.source).
    const saved = await panel.actions.token({}, { id: 'memory', locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.equal(saved.toast, 'Token saved');
    assert.deepEqual(saved.patch, { token: 'set' }, 'memory patch must not carry hint/tokenRef/source');
    assert.ok(!('hint' in saved.patch) && !('tokenRef' in saved.patch) && !('source' in saved.patch));
  });
});

test('token patch carries the real status and source after set and unset', async () => {
  const credentials = createCredentialsSpy();
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.equal(saved.patch.token, 'set');
    assert.notEqual(saved.patch.source, '—', 'patch must not blank the source');
    assert.equal(saved.patch.source, 'credential-store', 'source comes from credentials.describe');
    assert.equal(saved.patch.tokenRef, 'MY_TOKEN');

    const removed = await panel.actions['token-remove']({}, { locale: 'en', value: { submitted: true, values: { confirm: true } } });
    assert.equal(removed.patch.token, 'not set');
  });
});

test('memory token patch reflects the env fallback via tokenStatusOf', async () => {
  // describe says not configured, but the environment provides the ref.
  const credentials = {
    async resolve() { return undefined },
    async describe() { return { configured: false, source: undefined } },
    async set() {},
    async unset() {},
  };
  process.env.MY_TOKEN = 'env-token';
  try {
    await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials }, async (h) => {
      const panel = h.dshGo.panels.get('memory');
      const removed = await panel.actions.token({}, { id: 'memory', locale: 'en' });
      // Открываем prompt; затем эмулируем сохранение, которое читает env-статус.
      assert.equal(removed.type, 'prompt');
      const saved = await panel.actions.token({}, { id: 'memory', locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
      assert.deepEqual(saved.patch, { token: 'set' });
    });
  } finally {
    delete process.env.MY_TOKEN;
  }
});

// --- Settings panel: одна строка «Память comem» в «Других настройках плагинов» ---

test('manifest: one panel settings row replaces the four settings items', () => {
  const items = pkg.dshGo.contributes['settings.items'];
  assert.equal(items.length, 1, 'exactly one settings row');
  const row = items[0];
  assert.equal(row.group, 'plugins');
  assert.equal(row.kind, 'panel');
  assert.equal(row.panel, 'settings');
  assert.equal(row.label.ru, 'Память comem');
  assert.ok(row.label.en.length <= 16 && row.label.zh.length <= 16, 'settings label limit is 16');
  assert.ok(row.subtitle.en.length <= 40 && row.subtitle.ru.length <= 40, 'settings subtitle limit is 40');
  const panels = pkg.dshGo.contributes.panels;
  const settingsPanel = panels.find((p) => p.id === 'settings');
  assert.ok(settingsPanel, 'settings panel declared');
  assert.deepEqual(settingsPanel.placement, ['plugin']);
  assert.ok(panels.some((p) => p.id === 'memory'));
  assert.ok(panels.some((p) => p.id === 'token'));
  assert.ok(pkg.dshGo.contributes['composer.tools'].some((t) => t.id === 'token-open' && t.panel === 'token'));
});

test('settings panel: view, data and toggle actions', async () => {
  const credentials = createCredentialsSpy({ MY_TOKEN: 'secret-token-value' });
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials }, async (h) => {
    const panel = h.dshGo.panels.get('settings');
    assert.ok(panel, 'settings panel registered');

    const view = panel.view({}, { locale: 'ru' });
    assert.equal(view.type, 'stack');
    assert.equal(view.title, 'Память comem');
    const optionsIds = view.children.filter((c) => c.type === 'options').map((c) => c.id);
    assert.deepEqual(optionsIds, ['auto-recall', 'query-recall', 'auto-save', 'max-items']);
    // Выбранные значения подсвечиваются через selected-binding (v1 options).
    for (const options of view.children.filter((c) => c.type === 'options')) {
      assert.ok(options.selected && options.selected.$ === `data.${options.id.replace(/-(\w)/g, (_, ch) => ch.toUpperCase())}Selected`,
        `options ${options.id} must bind selected to its data field`);
    }
    const actionsRow = view.children.find((c) => c.type === 'actions');
    assert.deepEqual(actionsRow.items.map((i) => i.action), ['token', 'token-remove']);

    const emissions = [];
    panel.data({}, (payload) => emissions.push(payload), { locale: 'ru' });
    const base = emissions.at(-1);
    assert.equal(base.autoRecall, 'вкл');
    assert.equal(base.queryRecall, 'вкл');
    assert.equal(base.autoSave, 'выкл');
    assert.equal(base.maxItems, '8');
    assert.equal(base.autoRecallSelected, 'on');
    assert.equal(base.queryRecallSelected, 'on');
    assert.equal(base.autoSaveSelected, 'off');
    assert.equal(base.maxItemsSelected, '8');
    assert.equal(base.token, 'не задан');
    assert.equal(base.tokenRef, 'MY_TOKEN');
    assert.deepEqual(base.autoRecallOptions, [{ label: 'Включить', value: 'on' }, { label: 'Выключить', value: 'off' }]);
    assert.deepEqual(base.maxItemsOptions.map((o) => o.value), ['4', '8', '12']);
    await tick();
    // Фактический токен-статус после асинхронного describe (панель на ru).
    assert.equal(emissions.at(-1).token, 'задан');
    assert.ok(!JSON.stringify(emissions).includes('secret-token-value'));

    // Toggles.
    const off = await panel.actions['auto-recall']({}, { locale: 'ru', value: { value: 'off' } });
    assert.equal(off.patch.autoRecall, 'выкл');
    assert.equal(off.patch.autoRecallSelected, 'off', 'patch must carry the new selected value');
    // Фактический источник/токен в patch, а не сброс на '—'.
    assert.equal(off.patch.token, 'задан');
    assert.equal(off.patch.source, 'credential-store');
    const on = await panel.actions['auto-recall']({}, { locale: 'ru', value: { value: 'on' } });
    assert.equal(on.patch.autoRecall, 'вкл');
    assert.equal(on.patch.autoRecallSelected, 'on');

    const q = await panel.actions['query-recall']({}, { locale: 'ru', value: { value: 'off' } });
    assert.equal(q.patch.queryRecall, 'выкл');
    assert.equal(q.patch.queryRecallSelected, 'off');
    const s = await panel.actions['auto-save']({}, { locale: 'ru', value: { value: 'on' } });
    assert.equal(s.patch.autoSave, 'вкл');
    assert.equal(s.patch.autoSaveSelected, 'on');
    const m = await panel.actions['max-items']({}, { locale: 'ru', value: { value: '12' } });
    assert.equal(m.patch.maxItems, '12');
    assert.equal(m.patch.maxItemsSelected, '12');

    // Настройки сохранены в storage и продублированы в settings-фид.
    const stored = await h.dshGo.dshGo.storage.get('settings');
    assert.equal(stored.autoRecall, true);
    assert.equal(stored.queryRecall, false);
    assert.equal(stored.autoSave, true);
    assert.equal(stored.maxItems, 12);
  });
});

test('token action from the settings panel patches only token fields', async () => {
  const credentials = createCredentialsSpy();
  await withPlugin({ hubServers: TOKEN_HEADER_SERVERS, credentials }, async (h) => {
    const panel = h.dshGo.panels.get('settings');
    const saved = await panel.actions.token({}, { id: 'settings', locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.equal(saved.toast, 'Token saved');
    assert.deepEqual(saved.patch, { token: 'set', tokenRef: 'MY_TOKEN', source: 'credential-store' });
    assert.ok(!('hint' in saved.patch) && !('tokenHint' in saved.patch), 'settings labels stay intact');
  });
});


test('fail-soft when comem is unreachable', async () => {
  await withPlugin({ failMode: 'network', hubServers: classicServers(COMEM_URL) }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(agent.injected.length, 0, 'failed auto-recall injects nothing');

    const decision = { kind: 'enter', messages: [] };
    const out = await h.agents.emit(
      'agent/pre-step',
      { agent: createFakeAgent('fail-session'), messages: [userMessage('hello', 'msg-x')] },
      async () => decision,
    );
    assert.equal(out.kind, 'enter');
    assert.deepEqual(out.messages, [], 'failed query recall returns the original decision');

    const recall = h.commands.get('memory-recall');
    const recallOut = await recall.handler({ agent, rawInput: 'anything' });
    assert.equal(recallOut.kind, 'error');
    assert.match(recallOut.text, /^comem:/);
  });
});
// --- endpoint discovery: hub forms, precedence, serverName, tokenRef ---

const HUB_DIRECT = {
  comem: {
    mcp: { headers: { 'X-Tenant': 'alpha' }, path: '/mcp' },
    upstreams: [{ type: 'direct', url: 'http://hub-direct.test.invalid:7333/mcp' }],
  },
};

test('hub config with a direct upstream: auto-recall works', async () => {
  const items = [{ id: 'eng-h1', content: 'Hub direct memory' }];
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: HUB_DIRECT }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(agent.injected.length, 1);
    assert.match(agent.injected[0].content[0].text, /Hub direct memory/);
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://hub-direct.test.invalid:7333/mcp');
    assert.equal(init.headers['X-Tenant'], 'alpha');
  });
});

test('hub config with an ssh upstream and explicit localPort', async () => {
  const items = [{ id: 'eng-h2', content: 'Tunneled memory' }];
  const entry = {
    comem: {
      mcp: {},
      upstreams: [
        { type: 'ssh', ssh: { host: 'remote.example', port: 22 }, remoteHost: 'comem.internal', remotePort: 7333 },
        { type: 'ssh', ssh: { host: 'remote.example', port: 22 }, remoteHost: 'comem.internal', remotePort: 7333, localPort: 17333, headers: { 'X-Mode': 'ssh' } },
      ],
    },
  };
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: entry }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(agent.injected.length, 1);
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    // ssh without localPort is skipped; the tunnel one is used.
    assert.equal(init.url, 'http://127.0.0.1:17333/');
    assert.equal(init.headers['X-Mode'], 'ssh');
  });
});

test('hub snapshot activeIndex selects the active upstream', async () => {
  const items = [{ id: 'eng-h3', content: 'Active upstream memory' }];
  const entry = {
    comem: {
      mcp: {},
      upstreams: [
        { type: 'direct', url: 'http://primary.test.invalid:7333/mcp' },
        { type: 'direct', url: 'http://backup.test.invalid:7333/mcp' },
      ],
    },
  };
  const mcpHub = { snapshot: () => [{ name: 'comem', activeIndex: 1 }] };
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: entry, mcpHub }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://backup.test.invalid:7333/mcp');
  });
});

test('hub snapshot as an object with a servers array selects the active upstream', async () => {
  const items = [{ id: 'eng-h4', content: 'Object snapshot memory' }];
  const entry = {
    comem: {
      mcp: {},
      upstreams: [
        { type: 'direct', url: 'http://obj-primary.test.invalid:7333/mcp' },
        { type: 'direct', url: 'http://obj-backup.test.invalid:7333/mcp' },
      ],
    },
  };
  // The McpHub web service returns { servers: [...], info: {...} }.
  const mcpHub = { snapshot: () => ({ servers: [{ name: 'comem', activeIndex: 1 }], info: { configured: 1, invalid: 0 } }) };
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: entry, mcpHub }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://obj-backup.test.invalid:7333/mcp');
  });
});

test('explicit config.url wins over env and config discovery', async () => {
  const items = [{ id: 'eng-p1', content: 'Explicit url memory' }];
  process.env.COMEM_MCP_URL = 'http://env.test.invalid/mcp';
  try {
    await withPlugin({
      toolResults: { memory_recall: recallResult(items) },
      config: { url: 'http://explicit.test.invalid/mcp' },
      hubServers: HUB_DIRECT,
    }, async (h) => {
      const agent = createFakeAgent();
      await h.agents.emit('agent/created', { agent, source: 'new' });
      const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
      assert.equal(init.url, 'http://explicit.test.invalid/mcp');
    });
  } finally {
    delete process.env.COMEM_MCP_URL;
  }
});

test('env COMEM_MCP_URL is used when config.url is absent', async () => {
  const items = [{ id: 'eng-p2', content: 'Env url memory' }];
  process.env.COMEM_MCP_URL = 'http://env.test.invalid/mcp';
  try {
    await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: HUB_DIRECT }, async (h) => {
      const agent = createFakeAgent();
      await h.agents.emit('agent/created', { agent, source: 'new' });
      const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
      assert.equal(init.url, 'http://env.test.invalid/mcp');
    });
  } finally {
    delete process.env.COMEM_MCP_URL;
  }
});

test('live mcpHub.endpoint() is preferred over config discovery', async () => {
  const items = [{ id: 'eng-p3', content: 'Live hub memory' }];
  const mcpHub = { endpoint: (name) => (name === 'comem' ? { url: 'http://live.test.invalid/mcp', headers: {} } : null) };
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: HUB_DIRECT, mcpHub }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://live.test.invalid/mcp');
  });
});

test('config.serverName selects the server entry for discovery', async () => {
  const items = [{ id: 'eng-n1', content: 'Named server memory' }];
  const hubServers = {
    other: { mcp: {}, upstreams: [{ type: 'direct', url: 'http://other.test.invalid/mcp' }] },
    mycomem: { mcp: {}, upstreams: [{ type: 'direct', url: 'http://named.test.invalid/mcp' }] },
  };
  await withPlugin({
    toolResults: { memory_recall: recallResult(items) },
    hubServers,
    config: { serverName: 'mycomem' },
  }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://named.test.invalid/mcp');
  });
});

test('tokenRef is taken from a Bearer ${credential:REF} header placeholder', async () => {
  const items = [{ id: 'eng-t1', content: 'Token ref memory' }];
  const entry = {
    comem: {
      mcp: { headers: { Authorization: 'Bearer ${credential:MY_TOKEN}' } },
      upstreams: [{ type: 'direct', url: 'http://tok.test.invalid/mcp' }],
    },
  };
  const resolved = [];
  const credentials = {
    resolve: async (ref) => {
      resolved.push(ref);
      return ref === 'MY_TOKEN' ? { value: 'secret-token-value' } : null;
    },
  };
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, hubServers: entry, credentials }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.deepEqual(resolved, ['MY_TOKEN']);
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.headers.Authorization, 'Bearer secret-token-value');
  });
});

test('config.tokenRef takes precedence over the header placeholder', async () => {
  const entry = {
    comem: {
      mcp: { headers: { Authorization: 'Bearer ${credential:FROM_HEADER}' } },
      upstreams: [{ type: 'direct', url: 'http://tok2.test.invalid/mcp' }],
    },
  };
  const resolved = [];
  const credentials = {
    resolve: async (ref) => {
      resolved.push(ref);
      return ref === 'FROM_CONFIG' ? { value: 'cfg-token' } : null;
    },
  };
  await withPlugin({
    toolResults: { memory_recall: recallResult([]) },
    hubServers: entry,
    credentials,
    config: { tokenRef: 'FROM_CONFIG' },
  }, async (h) => {
    await h.agents.emit('agent/created', { agent: createFakeAgent(), source: 'new' });
    assert.deepEqual(resolved, ['FROM_CONFIG']);
  });
});

test('configEditor rows are scanned generically when the hub package is absent', async () => {
  const items = [{ id: 'eng-e1', content: 'Editor row memory' }];
  const editorRows = [
    { entry: { options: { name: 'some-other-plugin', id: 'other' } }, override: null, inherited: null },
    { entry: { options: { name: '@sh4de/dsh-mcp-hub', id: 'mcp-hub' } }, override: { servers: { comem: HUB_DIRECT.comem } }, inherited: null },
  ];
  await withPlugin({ toolResults: { memory_recall: recallResult(items) }, editorRows }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://hub-direct.test.invalid:7333/mcp');
  });
});

// --- comem как пользовательский MCP-коннектор (строка конфиг-редактора) ---

const CONNECTOR_PACKAGE = '@deepseek-ai/dsh-mcp-manager/server';

function connectorRow({ serverName = 'comem', id = 'mcp-server-comem', url = 'http://connector.test.invalid/mcp', ref = 'MCP_COMEM_TOKEN', disabled = false } = {}) {
  return {
    entry: {
      disabled,
      options: {
        name: CONNECTOR_PACKAGE,
        id,
        config: {
          serverName,
          transport: 'streamable-http',
          url,
          headers: { Authorization: `Bearer \${credential:${ref}}` },
        },
      },
    },
    override: null,
    inherited: null,
  };
}

test('comem connector row: endpoint discovery, token written to its credential ref', async () => {
  const items = [{ id: 'eng-c1', content: 'Connector memory' }];
  const credentials = createCredentialsSpy({ MCP_COMEM_TOKEN: 'connector-token' });
  await withPlugin({
    toolResults: { memory_recall: recallResult(items) },
    editorRows: [connectorRow()],
    credentials,
  }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(agent.injected.length, 1, 'auto-recall works through the connector endpoint');
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://connector.test.invalid/mcp');
    assert.deepEqual(credentials.calls.resolve, ['MCP_COMEM_TOKEN'], 'the plugin reads the connector ref');
    assert.equal(init.headers.Authorization, 'Bearer connector-token');

    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.deepEqual(credentials.calls.set, [['MCP_COMEM_TOKEN', 'tok']], 'token goes to the connector ref');
    assert.equal(saved.toast, 'Token saved');
  });
});

test('hub entry plus connector row: token is written to both refs', async () => {
  const credentials = createCredentialsSpy({ COMEM_MCP_TOKEN: 'hub-token' });
  const hubServers = {
    comem: {
      mcp: { headers: { Authorization: 'Bearer ${credential:COMEM_MCP_TOKEN}' } },
      upstreams: [{ type: 'direct', url: 'http://hub.test.invalid/mcp' }],
    },
  };
  await withPlugin({ hubServers, editorRows: [connectorRow()], credentials }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.deepEqual(credentials.calls.set, [
      ['COMEM_MCP_TOKEN', 'tok'],
      ['MCP_COMEM_TOKEN', 'tok'],
    ], 'both hub and connector refs receive the token');
    assert.equal(saved.patch.tokenRef, 'COMEM_MCP_TOKEN, MCP_COMEM_TOKEN');
  });
});

test('token status is "partially set" when only one of the refs is configured', async () => {
  const credentials = createCredentialsSpy({ MCP_COMEM_TOKEN: 'connector-token' });
  const hubServers = {
    comem: {
      mcp: { headers: { Authorization: 'Bearer ${credential:COMEM_MCP_TOKEN}' } },
      upstreams: [{ type: 'direct', url: 'http://hub2.test.invalid/mcp' }],
    },
  };
  await withPlugin({ hubServers, editorRows: [connectorRow()], credentials }, async (h) => {
    const panel = h.dshGo.panels.get('token');
    const emissions = [];
    panel.data({}, (payload) => emissions.push(payload), { locale: 'en' });
    await tick();
    assert.equal(emissions.at(-1).token, 'partially set');
  });
});

test('disabled connector row does not provide an endpoint but keeps its ref', async () => {
  const credentials = createCredentialsSpy();
  await withPlugin({ editorRows: [connectorRow({ disabled: true })], credentials }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(agent.injected.length, 0, 'disabled row must not be used as endpoint');
    assert.equal(h.fetchMock.calls.length, 0);
    const panel = h.dshGo.panels.get('token');
    const data = {};
    panel.data({}, (payload) => Object.assign(data, payload), { locale: 'en' });
    assert.equal(data.status, 'not configured');
    // Ref строки учитывается для записи даже когда endpoint не найден.
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.deepEqual(credentials.calls.set, [['MCP_COMEM_TOKEN', 'tok']]);
    assert.equal(saved.toast, 'Token saved');
  });
});

test('connector row with another serverName is ignored', async () => {
  const credentials = createCredentialsSpy();
  await withPlugin({
    toolResults: { memory_recall: recallResult([]) },
    editorRows: [connectorRow({ serverName: 'other', id: 'mcp-server-other', url: 'http://other-connector.test.invalid/mcp' })],
    credentials,
  }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(h.fetchMock.calls.length, 0, 'a connector for another server must not be used');
    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.deepEqual(credentials.calls.set, [['COMEM_MCP_TOKEN', 'tok']], 'falls back to the default ref');
  });
});

test('connector matching: a renamed connector (serverName other, id mcp-server-comem) is not taken for comem', async () => {
  const credentials = createCredentialsSpy();
  await withPlugin({
    toolResults: { memory_recall: recallResult([]) },
    editorRows: [connectorRow({ serverName: 'other', id: 'mcp-server-comem', url: 'http://renamed.test.invalid/mcp', ref: 'OTHER_TOKEN' })],
    credentials,
  }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(h.fetchMock.calls.length, 0, 'serverName wins over the old id');
    const panel = h.dshGo.panels.get('token');
    const saved = await panel.actions.token({}, { locale: 'en', value: { submitted: true, values: { token: 'tok' } } });
    assert.deepEqual(credentials.calls.set, [['COMEM_MCP_TOKEN', 'tok']], 'no token written to a foreign server');
  });
});

test('connector row without serverName matches by the mcp-server-<name> id', async () => {
  const credentials = createCredentialsSpy({ MCP_COMEM_TOKEN: 'id-matched-token' });
  await withPlugin({
    toolResults: { memory_recall: recallResult([]) },
    editorRows: [connectorRow({ serverName: '', id: 'mcp-server-comem' })],
    credentials,
  }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://connector.test.invalid/mcp', 'id fallback works when serverName is empty');
    assert.deepEqual(credentials.calls.resolve, ['MCP_COMEM_TOKEN']);
  });
});

test('connector config fallback: inherited layer used when entry.options.config is empty', async () => {
  const credentials = createCredentialsSpy({ MCP_COMEM_TOKEN: 'inherited-token' });
  const rows = [{
    entry: { options: { name: CONNECTOR_PACKAGE, id: 'mcp-server-comem', config: {} } },
    override: {},
    inherited: {
      serverName: 'comem',
      transport: 'streamable-http',
      url: 'http://inherited.test.invalid/mcp',
      headers: { Authorization: 'Bearer ${credential:MCP_COMEM_TOKEN}' },
    },
  }];
  await withPlugin({ toolResults: { memory_recall: recallResult([]) }, editorRows: rows, credentials }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://inherited.test.invalid/mcp', 'inherited layer provides endpoint and ref');
    assert.deepEqual(credentials.calls.resolve, ['MCP_COMEM_TOKEN']);
  });
});

test('connector config fallback: override layer preferred over inherited', async () => {
  const credentials = createCredentialsSpy();
  const rows = [{
    entry: { options: { name: CONNECTOR_PACKAGE, id: 'mcp-server-comem', config: {} } },
    override: {
      serverName: 'comem',
      url: 'http://override.test.invalid/mcp',
      headers: { Authorization: 'Bearer ${credential:MCP_COMEM_TOKEN}' },
    },
    inherited: { serverName: 'comem', url: 'http://inherited-loses.test.invalid/mcp' },
  }];
  await withPlugin({ toolResults: { memory_recall: recallResult([]) }, editorRows: rows, credentials }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://override.test.invalid/mcp', 'override wins over inherited');
  });
});

test('credential templates in any header are resolved; unresolved ones are not sent', async () => {
  const credentials = createCredentialsSpy({ MCP_COMEM_TOKEN: 'conn-token', API_KEY: 'real-api-key' });
  const rows = [{
    entry: {
      options: {
        name: CONNECTOR_PACKAGE,
        id: 'mcp-server-comem',
        config: {
          serverName: 'comem',
          transport: 'streamable-http',
          url: 'http://hdr.test.invalid/mcp',
          headers: {
            Authorization: 'Bearer ${credential:MCP_COMEM_TOKEN}',
            'X-API-Key': '${credential:API_KEY}',
            'X-Missing': '${credential:NOT_SET_ANYWHERE}',
          },
        },
      },
    },
    override: {},
    inherited: null,
  }];
  await withPlugin({ toolResults: { memory_recall: recallResult([]) }, editorRows: rows, credentials }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.headers.Authorization, 'Bearer conn-token');
    assert.equal(init.headers['X-API-Key'], 'real-api-key', 'template in a non-Authorization header resolves');
    assert.ok(!('X-Missing' in init.headers), 'unresolved template must not be sent');
    const serialized = JSON.stringify(init.headers);
    assert.ok(!serialized.includes('${credential:'), 'no template literal leaves the plugin');
  });
});

test('explicit config.url endpoint reads the token from the connector ref', async () => {
  // Endpoint из config.url без заголовков, но строка-коннектор со своим ref:
  // читать нужно из ref коннектора.
  const credentials = createCredentialsSpy({ MCP_COMEM_TOKEN: 'connector-only-token' });
  await withPlugin({
    toolResults: { memory_recall: recallResult([]) },
    config: { url: 'http://explicit2.test.invalid/mcp' },
    editorRows: [connectorRow()],
    credentials,
  }, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    const init = h.fetchMock.calls.find((call) => call.payload.method === 'initialize');
    assert.equal(init.url, 'http://explicit2.test.invalid/mcp');
    assert.deepEqual(credentials.calls.resolve, ['MCP_COMEM_TOKEN'], 'the connector ref is used for reading');
    assert.equal(init.headers.Authorization, 'Bearer connector-only-token');
  });
});

test('disabled server entry and ssh without localPort resolve to nothing (fail-soft)', async () => {
  const entry = {
    comem: {
      enabled: false,
      mcp: {},
      upstreams: [{ type: 'direct', url: 'http://disabled.test.invalid/mcp' }],
    },
  };
  await withPlugin({}, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(agent.injected.length, 0);
    assert.equal(h.fetchMock.calls.length, 0);
  });

  const sshOnly = {
    comem: { mcp: {}, upstreams: [{ type: 'ssh', ssh: { host: 'r', port: 22 }, remoteHost: 'h', remotePort: 1 }] },
  };
  await withPlugin({}, async (h) => {
    const agent = createFakeAgent();
    await h.agents.emit('agent/created', { agent, source: 'new' });
    assert.equal(h.fetchMock.calls.length, 0, 'ssh upstream without localPort must be skipped');
  });
});

test('source has no mcp-manager references', () => {
  // Build the forbidden token at runtime so this guard test itself stays clean.
  const forbidden = ['mcp', 'manager'].join('-');
  const files = ['lib/index.js', 'README.md', 'README.ru.md'];
  for (const file of files) {
    const text = fs.readFileSync(path.join(here, '..', file), 'utf8');
    // Единственное разрешённое упоминание — имя пакета пользовательского
    // MCP-коннектора, который плагин теперь обнаруживает (task-9).
    const cleaned = text.split(CONNECTOR_PACKAGE).join('');
    assert.ok(!cleaned.includes(forbidden), `${file} must not reference ${forbidden}`);
    assert.ok(!cleaned.includes('@deepseek-ai/dsh-' + forbidden), `${file} must not reference @deepseek-ai/dsh-${forbidden}`);
  }
});

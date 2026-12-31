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

test('turn auto-save is off by default and turns on via dshGo auto-save event', async () => {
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

    await h.dshGo.fire('auto-save', {}, { value: true });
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
    assert.ok(!text.includes(forbidden), `${file} must not reference ${forbidden}`);
    assert.ok(!text.includes('@deepseek-ai/dsh-' + forbidden), `${file} must not reference @deepseek-ai/dsh-${forbidden}`);
  }
});

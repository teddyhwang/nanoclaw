import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '../../types.js';
import { requestAddMcpServerHold, requestInstallPackagesHold, validateAddMcpServer } from './request.js';

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
  approve: vi.fn(),
  group: vi.fn(),
  config: vi.fn(),
}));
vi.mock('../approvals/index.js', () => ({ notifyAgent: mocks.notify, requestApproval: mocks.approve }));
vi.mock('../../db/agent-groups.js', () => ({ getAgentGroup: mocks.group }));
vi.mock('../../db/container-configs.js', () => ({ getContainerConfig: mocks.config }));
vi.mock('../../env.js', () => ({ readEnvFile: () => ({}) }));

vi.mock('./mcp-review.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mcp-review.js')>();
  return {
    ...actual,
    reviewMcpServer: actual.createMcpReviewer([
      { name: 'docs', command: 'fixture' },
      { name: 'docs', url: 'https://example.invalid/mcp' },
    ]),
  };
});

const session = { agent_group_id: 'fixture' } as Session;
const server = { name: 'docs', command: 'fixture' };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.group.mockResolvedValue({ id: 'fixture', name: 'Agent' });
  mocks.config.mockResolvedValue(undefined);
});

function question(): string {
  expect(mocks.approve).toHaveBeenCalledOnce();
  return mocks.approve.mock.calls[0][0].question;
}

describe('add_mcp_server approval', () => {
  it.each([
    { ...server, env: { API_KEY: 'INERT_MARKER' } },
    { ...server, args: ['--token', 'INERT_MARKER'] },
    { ...server, env: { 'INERT_MARKER invalid': 'public' } },
    { ...server, name: 'INERT_MARKER]' },
    { name: 'docs', url: 'https://example.invalid/mcp?api_key=INERT_MARKER' },
    { name: 'docs', url: 'https://example.invalid/mcp', headers: { Authorization: 'INERT_MARKER' } },
  ])('rejects without echoing input at both boundaries (%#)', async (content) => {
    expect(await validateAddMcpServer(content, session)).toBe(false);
    await requestAddMcpServerHold(content, session);
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledTimes(2);
    for (const [, text] of mocks.notify.mock.calls) {
      expect(text).toMatch(/^add_mcp_server failed:/);
      expect(text).not.toContain('INERT_MARKER');
      expect(text).toContain('operator setup');
    }
  });

  it('rejects missing groups', async () => {
    mocks.group.mockResolvedValue(undefined);
    expect(await validateAddMcpServer(server, session)).toBe(false);
    expect(mocks.notify).toHaveBeenCalledWith(session, expect.stringContaining('group not found'));
  });

  it('checks plugin ownership again before creating a hold', async () => {
    expect(await validateAddMcpServer(server, session)).toBe(true);
    mocks.config.mockResolvedValue({ mcp_servers: JSON.stringify({ docs: { command: 'fixture', plugin: 'sample' } }) });
    await requestAddMcpServerHold(server, session);
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(session, expect.stringContaining('owned by a plugin'));
  });

  it('shows the normalized public payload, including empty args and env', async () => {
    await requestAddMcpServerHold(server, session);
    expect(question()).toContain('name: "docs"\ncommand: "fixture"\nargs: []\nenv: {}');
    expect(mocks.approve).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'add_mcp_server', payload: { ...server, args: [], env: {} } }),
    );
  });

  it('refuses a spoofed or incomplete preview rather than hiding fields', async () => {
    await requestAddMcpServerHold({ ...server, args: ['\u0060\u0060\u0060\nenv: sample', 'a\u202eb'] }, session);
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(session, expect.stringContaining('operator setup'));
  });

  it('accepts a card of exactly 1500 bytes and rejects one byte over at both boundaries', async () => {
    await requestAddMcpServerHold(server, session);
    const name = 'Agent' + 'a'.repeat(1500 - Buffer.byteLength(question()));
    mocks.approve.mockClear();
    mocks.group.mockResolvedValue({ id: 'fixture', name });
    await requestAddMcpServerHold(server, session);
    expect(Buffer.byteLength(question())).toBe(1500);
    mocks.group.mockResolvedValue({ id: 'fixture', name: name + 'a' });
    expect(await validateAddMcpServer(server, session)).toBe(false);
    await requestAddMcpServerHold(server, session);
    expect(mocks.approve).toHaveBeenCalledOnce();
    expect(mocks.notify).toHaveBeenCalledTimes(2);
  });
});

it('quotes the install_packages reason on one line', async () => {
  await requestInstallPackagesHold({ apt: ['fixture'], reason: 'sample\n`x`' }, session);
  expect(question().split('\n')).toEqual([
    'Agent "Agent" is attempting to install a package + rebuild container:',
    'apt: fixture',
    'Reason: "sample\\n\\u0060x\\u0060"',
  ]);
});

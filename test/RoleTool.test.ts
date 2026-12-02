import { describe, test, expect, mock, spyOn, beforeEach, afterEach } from 'bun:test';
import { MessageContext } from '../src/core/MessageContext';
import { RoleTool } from '../src/tools/RoleTool';
import type { ToolResult } from '../src/tools/BaseTool';

/** Extract text from a ToolResult, handling ToolError and ToolResponse variants. */
function resultText(result: ToolResult): string {
  if (typeof result === 'string') return result;
  if ('text' in result && typeof result.text === 'string') return result.text;
  if ('message' in result) return (result as { message: string }).message;
  return '';
}
import { AuthService } from '../src/utils/AuthService';

import { IdentityService } from '../src/utils/IdentityService';

const createMockCtx = (overrides: Partial<MessageContext> = {}): MessageContext => ({
  platform: 'whatsapp',
  chatId: 'chat-1',
  senderId: 'user-1@s.whatsapp.net',
  senderName: 'User',
  text: '',
  isGroup: false,
  isBotMentioned: false,
  hasMedia: false,
  language: 'en',
  messageType: 'conversation',
  messageId: 'msg-1',
  mediaReady: Promise.resolve(),
  reply: mock(async () => {}),
  react: mock(async () => {}),
  checkPermissions: mock(async () => true),
  resolveRoles: mock(async () => ['user']),
  rawMessage: {},
  ...overrides,
} as MessageContext);

describe('RoleTool', () => {
  const tool = new RoleTool();
  const spies: Array<ReturnType<typeof spyOn>> = [];
  let listRolesSpy: ReturnType<typeof spyOn>;
  let accessProfileSpy: ReturnType<typeof spyOn>;
  let removeRoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    // spy on service methods
    spies.push(spyOn(AuthService, 'getUserRoles').mockResolvedValue([]));
    accessProfileSpy = spyOn(AuthService, 'getAccessProfile').mockResolvedValue({
      roles: ['user'],
      privileges: { maxMessagesPerWindow: 10, rateLimitWindowSec: 60, contextLimit: 20, maxDownloadMb: 25 },
    });
    spies.push(accessProfileSpy);
    listRolesSpy = spyOn(AuthService, 'listRoles').mockResolvedValue([]);
    spies.push(listRolesSpy);
    spies.push(spyOn(AuthService, 'setRole').mockResolvedValue(undefined));
    removeRoleSpy = spyOn(AuthService, 'removeRole').mockResolvedValue(true);
    spies.push(removeRoleSpy);
    spies.push(spyOn(AuthService, 'getEffectivePrivileges').mockResolvedValue({ maxMessagesPerWindow: 10, rateLimitWindowSec: 60, contextLimit: 20, maxDownloadMb: 25 }));
    spies.push(spyOn(AuthService, 'getPrivilegesForRole').mockResolvedValue({ maxMessagesPerWindow: 10, rateLimitWindowSec: 60, contextLimit: 20, maxDownloadMb: 25 }));
    spies.push(spyOn(AuthService, 'getDefaultPrivileges').mockReturnValue({ maxMessagesPerWindow: 10, rateLimitWindowSec: 60, contextLimit: 20, maxDownloadMb: 25 }));
    spies.push(spyOn(AuthService, 'setPrivilegeOverride').mockResolvedValue(undefined));
    spies.push(spyOn(AuthService, 'resetPrivilegesToDefaults').mockResolvedValue(undefined));
    spies.push(spyOn(IdentityService, 'getIdentity').mockImplementation(async () => null));
    spies.push(spyOn(IdentityService, 'getAllJids').mockImplementation(async (jid: string) => [jid]));
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    spies.length = 0;
  });

  test('basic properties', () => {
    expect(tool.name).toBe('role');
    expect(tool.aliases).toContain('roles');
    expect(tool.aliases).toContain('permission');
    expect(tool.aliases).toContain('perm');
    expect(tool.category).toBe('admin');
    expect(tool.permissions).toBe('user');
  });

  test('action=check returns roles and privileges for sender', async () => {
    const ctx = createMockCtx();
    const result = await tool.execute({ action: 'check' }, ctx);
    const text = resultText(result);
    expect(text).toContain('Role info');
    expect(text).toContain('*`user`*');
    expect(AuthService.getAccessProfile).toHaveBeenCalledWith(['user']);
  });

  test('action=list with empty list returns list_empty', async () => {
    const ctx = createMockCtx();
    const result = await tool.execute({ action: 'list' }, ctx);
    const text = resultText(result);
    expect(text).toContain('No roles assigned');
  });

  test('action=list with roles returns formatted list', async () => {
    listRolesSpy.mockResolvedValue([
      { userId: '628123@s.whatsapp.net', role: 'admin', scope: 'chat-1', grantedBy: 'owner@s.whatsapp.net' },
    ]);
    const ctx = createMockCtx();
    const result = await tool.execute({ action: 'list' }, ctx);
    const text = resultText(result);
    expect(text).toContain('*`admin`*');
  });

  test('action=privs returns privilege details', async () => {
    const ctx = createMockCtx();
    const result = await tool.execute({ action: 'privs', role: 'user' }, ctx);
    const text = resultText(result);
    expect(text).toContain('Privileges');
    expect(text).toContain('maxMessagesPerWindow');
  });

  test('action=grant without user returns error', async () => {
    const ctx = createMockCtx({ resolveRoles: mock(async () => ['admin']) });
    const result = await tool.execute({ action: 'grant', role: 'premium' }, ctx);
    const text = resultText(result);
    expect(text).toContain('specify a user');
  });

  test('action=grant with valid user and admin caller works', async () => {
    const ctx = createMockCtx({
      resolveRoles: mock(async () => ['admin']),
      mentionedIds: ['628999@s.whatsapp.net'],
    });
    const result = await tool.execute({ action: 'grant', user: 'mentioned', role: 'premium' }, ctx);
    const text = resultText(result);
    expect(text).toContain('Granted');
    expect(AuthService.setRole).toHaveBeenCalled();
  });

  test('action=revoke removes role', async () => {
    const ctx = createMockCtx({
      resolveRoles: mock(async () => ['admin']),
      mentionedIds: ['628999@s.whatsapp.net'],
    });
    const result = await tool.execute({ action: 'revoke', user: 'mentioned', role: 'user' }, ctx);
    const text = resultText(result);
    expect(text).toContain('Revoked');
    expect(AuthService.removeRole).toHaveBeenCalled();
  });

  test('action=revoke without a specific role is rejected (privilege escalation guard)', async () => {
    // Even an unprivileged caller must not be able to bulk-strip roles,
    // and no caller should ever reach the DB with an undefined role.
    for (const callerRoles of [['user'], ['admin'], ['owner']]) {
      const ctx = createMockCtx({
        resolveRoles: mock(async () => callerRoles),
        mentionedIds: ['628999@s.whatsapp.net'],
      });
      const result = await tool.execute({ action: 'revoke', user: 'mentioned' }, ctx);
      const text = resultText(result);
      expect(text).toContain('Invalid role');
    }
    expect(removeRoleSpy).not.toHaveBeenCalled();
  });

  test('action=setpriv requires owner (rejects non-owner)', async () => {
    const ctx = createMockCtx({ resolveRoles: mock(async () => ['user']) });
    const result = await tool.execute({ action: 'setpriv', role: 'premium', field: 'contextLimit', value: '50' }, ctx);
    const text = resultText(result);
    expect(text).toContain('cannot assign');
  });

  test('action=setpriv with owner updates privilege override', async () => {
    accessProfileSpy.mockResolvedValue({
      roles: ['owner'],
      privileges: { maxMessagesPerWindow: -1, rateLimitWindowSec: 60, contextLimit: 100, maxDownloadMb: -1 },
    });
    const ctx = createMockCtx({ resolveRoles: mock(async () => ['owner']) });
    const result = await tool.execute({ action: 'setpriv', role: 'premium', field: 'contextLimit', value: '50' }, ctx);
    const text = resultText(result);
    expect(text).toContain('Set *contextLimit*');
    expect(AuthService.setPrivilegeOverride).toHaveBeenCalledWith('premium', 'contextLimit', 50);
  });

  test('action=setpriv rejects a blank value instead of writing 0', async () => {
    // `Number('')` and `Number('   ')` are both 0 and pass `Number.isInteger`, so
    // an empty value silently wrote an override of 0 (e.g. a rate limit of 0).
    accessProfileSpy.mockResolvedValue({
      roles: ['owner'],
      privileges: { maxMessagesPerWindow: -1, rateLimitWindowSec: 60, contextLimit: 100, maxDownloadMb: -1 },
    });
    const ctx = createMockCtx({ resolveRoles: mock(async () => ['owner']) });
    for (const value of ['', '   ']) {
      const result = await tool.execute({ action: 'setpriv', role: 'premium', field: 'contextLimit', value }, ctx);
      const text = resultText(result);
      expect(text).toContain('must be a number');
    }
    expect(AuthService.setPrivilegeOverride).not.toHaveBeenCalled();
  });

  test('action=resetpriv with owner clears privilege overrides', async () => {
    accessProfileSpy.mockResolvedValue({
      roles: ['owner'],
      privileges: { maxMessagesPerWindow: -1, rateLimitWindowSec: 60, contextLimit: 100, maxDownloadMb: -1 },
    });
    const ctx = createMockCtx({ resolveRoles: mock(async () => ['owner']) });
    const result = await tool.execute({ action: 'resetpriv', role: 'premium' }, ctx);
    const text = resultText(result);
    expect(text).toContain('Reset all privileges for role *premium* to defaults.');
    expect(AuthService.resetPrivilegesToDefaults).toHaveBeenCalledWith('premium');
  });

  test('setpriv and resetpriv reject a role outside the enum', async () => {
    // `grant`/`revoke` validated the role; these two did not, so an unknown role
    // reached AuthService, which threw a raw exception out of the tool.
    accessProfileSpy.mockResolvedValue({
      roles: ['owner'],
      privileges: { maxMessagesPerWindow: -1, rateLimitWindowSec: 60, contextLimit: 100, maxDownloadMb: -1 },
    });
    const ctx = createMockCtx({ resolveRoles: mock(async () => ['owner']) });
    for (const args of [
      { action: 'setpriv', role: 'superuser', field: 'contextLimit', value: '50' },
      { action: 'resetpriv', role: 'superuser' },
    ]) {
      const result = await tool.execute(args, ctx);
      const text = resultText(result);
      expect(text).toContain('Invalid role');
    }
    expect(AuthService.setPrivilegeOverride).not.toHaveBeenCalled();
    expect(AuthService.resetPrivilegesToDefaults).not.toHaveBeenCalled();
  });
});

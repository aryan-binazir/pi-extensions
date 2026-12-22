// Ported from openai/codex codex-rs/prompts/src/permissions_instructions_tests.rs @ ce0323f (Apache-2.0); see docs/licenses/README.md.
// Model-catalog overrides, granular policies, and request_permissions have no counterpart here.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approvalText, formatAllowPrefixes, MAX_PERMISSION_PATH_BYTES, OMITTED_PERMISSION_PATHS, permissionsInstructions,
  type PermissionsRenderContext,
} from './permissions.ts';

const WORKSPACE_CONTEXT: PermissionsRenderContext = {
  sandboxMode: 'workspace-write', networkAccess: 'enabled', approvalPolicy: 'on-request', reviewer: 'user',
  approvedCommandPrefixes: [], writableRoots: [],
};

test('permission instructions reflect both sandbox and network restrictions', () => {
  for (const [sandboxMode, networkAccess] of [['workspace-write', 'restricted'], ['read-only', 'restricted'], ['danger-full-access', 'enabled']] as const) {
    const text = permissionsInstructions({ ...WORKSPACE_CONTEXT, sandboxMode, networkAccess });
    assert.ok(text.includes('`sandbox_mode` is `' + sandboxMode + '`'));
    assert.ok(text.includes('Network access is ' + networkAccess));
  }
});

test('includes request rule instructions for on request', () => {
  const text = permissionsInstructions({ ...WORKSPACE_CONTEXT, approvedCommandPrefixes: [['git', 'pull']] });
  assert.ok(text.includes('prefix_rule'));
  assert.ok(text.includes('Approved command prefixes'));
  assert.ok(text.includes('["git", "pull"]'));
  assert.ok(text.includes('Network access is enabled.'));
  assert.ok(text.includes('How to request escalation'));
});

test('auto review approvals append auto review specific guidance', () => {
  const text = approvalText('on-request', 'auto_review', []);
  assert.ok(text.includes('`approvals_reviewer` is `auto_review`'));
  assert.ok(!text.includes('`approvals_reviewer` is `guardian_subagent`'));
  assert.ok(text.includes('materially safer alternative'));
});

test('auto review approvals omit auto review specific guidance when approval is never', () => {
  const text = approvalText('never', 'auto_review', []);
  assert.ok(!text.includes('`approvals_reviewer` is `auto_review`'));
});

test('preserves supplied path spellings and order', () => {
  const text = permissionsInstructions({ ...WORKSPACE_CONTEXT, writableRoots: ['/work/z', '/work/a'] });
  assert.ok(text.endsWith('\n The writable roots are `/work/z`, `/work/a`.\n'), text);
  assert.ok(permissionsInstructions({ ...WORKSPACE_CONTEXT, writableRoots: ['/work'] }).endsWith('\n The writable root is `/work`.\n'));
});

test('bounds permission paths at whole entry boundaries', () => {
  const writable = `/writable/${'é'.repeat(6_000)}`;
  const oversized = `/oversized/${'x'.repeat(MAX_PERMISSION_PATH_BYTES)}`;
  const text = permissionsInstructions({ ...WORKSPACE_CONTEXT, writableRoots: [oversized, writable] });
  const expected = permissionsInstructions({ ...WORKSPACE_CONTEXT, writableRoots: [writable] });
  assert.equal(text, `${expected}${OMITTED_PERMISSION_PATHS}\n`);
});

test('format allow prefixes sorts by length then size then tokens and quotes as JSON', () => {
  assert.equal(formatAllowPrefixes([['npm', 'run', 'dev'], ['gh', 'pr', 'check'], ['ls']]), '- ["ls"]\n- ["gh", "pr", "check"]\n- ["npm", "run", "dev"]');
  assert.equal(formatAllowPrefixes([]), undefined);
  const many = Array.from({ length: 101 }, (_, index) => [`cmd${String(index).padStart(3, '0')}`]);
  assert.ok(formatAllowPrefixes(many)!.endsWith('...\n[Some commands were truncated]'));
});

test('host instructions distinguish automatic, human and forbidden approvals', () => {
  const context = { ...WORKSPACE_CONTEXT, sandboxMode: 'host' as const };
  assert.match(permissionsInstructions({ ...context, reviewer: 'auto_review' }), /reviewer automatically/);
  assert.match(permissionsInstructions(context), /require user approval/);
  assert.match(permissionsInstructions({ ...context, reviewer: 'auto_review', approvalPolicy: 'unless-trusted' }), /require user approval/);
  assert.match(permissionsInstructions({ ...context, approvalPolicy: 'never' }), /only commands allowed by an explicit rule may run; file changes are blocked/);
});

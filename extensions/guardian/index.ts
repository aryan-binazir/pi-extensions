// Guardian: Codex's approval stack for Pi. Our inspiration from this code comes from there. The source is openai/codex
// (https://github.com/openai/codex, Apache-2.0) at ce0323f2f2d3b25e82806cd555237da3db4e1897. See docs/licenses/README.md.
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { cleanupSessionResources } from '@earendil-works/pi-ai';
import { createBashToolDefinition, createEditToolDefinition, createWriteToolDefinition, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { appendAllowPrefixRule } from './amend.ts';
import { APPROVAL_AUDIT_ENTRY_TYPE, type ApprovalAuditEntry, type ApprovalContext, Approvals, manualApprovalMessage, type ReviewInput } from './approvals.ts';
import { createGuardianBashTool } from './bash.ts';
import { watchConfig } from './config-watch.ts';
import { CLAUDE_CLI_PROVIDER, FAIL_CLOSED_CONFIG, GUARDIAN_ENABLED_EVENT, GUARDIAN_STATUS_EVENT, type GuardianConfig, guardianStatusText, loadGuardianConfig, sandboxPolicyFor } from './config.ts';
import { createGuardianFileTools } from './files.ts';
import { createConnectorGate } from './connectors.ts';
import { permissionsInstructions, sandboxText } from './permissions.ts';
import { defaultRulesPath, extraPolicy, guardianConfigPath, type LoadedPolicies, loadPolicies, persistableAmendment, retainPolicies, userRulesDir } from './policies.ts';
import { clearSessionTranscriptWindow, collectReviewEvidence, composeReviewRequest, MANUAL_APPROVAL_MESSAGE_TYPE, prepareSessionTranscript, prepareTranscript, truncateText } from './review/context.ts';
import { runClaudeCliReview } from './review/claude-cli.ts';
import { resolveReviewer } from './review/model.ts';
import { MAX_REVIEW_ATTEMPTS, REVIEW_TIMEOUT_MS, type ReviewOutcome, runWithRetry } from './review/outcome.ts';
import { buildReviewerPrompt, runReadOnlyCommand, runReviewerTurn } from './review/reviewer.ts';
import { detectPlatformSandbox, type PlatformSandbox } from './sandbox.ts';
import { workspaceWriteRoots } from './seatbelt.ts';
import { loadShell, type Shell } from './shell.ts';

const REVIEW_STATUS_KEY = 'guardian-review';

/**
 * Tools that refuse every call. A Guardian that cannot start must still replace Pi's `bash`, `write` and `edit`;
 * otherwise Pi would run them unguarded.
 */
export function registerFailClosed(pi: Pick<ExtensionAPI, 'registerTool' | 'on' | 'getAllTools'>, error: unknown, cwd = process.cwd()): void {
  const message = failClosedMessage(error);
  const refuse = async (): Promise<never> => { throw new Error(message); };
  for (const tool of [createBashToolDefinition(cwd), createWriteToolDefinition(cwd), createEditToolDefinition(cwd)]) {
    pi.registerTool({ ...tool, execute: refuse } as unknown as ToolDefinition);
  }
  pi.on('tool_call', failClosedGate(pi, message));
  pi.on('session_start', (_event, ctx) => { if (ctx.hasUI) ctx.ui.notify(message, 'error'); });
}

const failClosedMessage = (error: unknown) =>
  `Guardian could not start, so commands, file changes and review-required connector calls are blocked: ${error instanceof Error ? error.message : String(error)}. Fix it and run /reload.`;
const failClosedGate = (pi: Pick<ExtensionAPI, 'getAllTools'>, message: string) => createConnectorGate({ config: () => FAIL_CLOSED_CONFIG, tools: () => pi.getAllTools(),
  approvals: { clearDenied: () => {}, request: async () => ({ type: 'rejected', message }) } });

/**
 * The sandbox and approval policy the agent is told about, as they actually behave. Without a platform sandbox,
 * on-request asks about every command, like unless-trusted, and never runs only what your rules allow.
 */
export function instructedPermissions(settings: GuardianConfig, sandboxAvailable: boolean): { sandboxMode: GuardianConfig['sandbox']['mode']; approvalPolicy: GuardianConfig['approvalPolicy'] } {
  if (settings.sandbox.mode === 'host') return { sandboxMode: 'host', approvalPolicy: settings.approvalPolicy };
  if (settings.sandbox.mode === 'danger-full-access') return { sandboxMode: 'danger-full-access', approvalPolicy: settings.approvalPolicy };
  if (sandboxAvailable) return { sandboxMode: settings.sandbox.mode, approvalPolicy: settings.approvalPolicy };
  if (settings.approvalPolicy === 'never') return { sandboxMode: 'read-only', approvalPolicy: 'never' };
  return { sandboxMode: 'danger-full-access', approvalPolicy: 'unless-trusted' };
}

export default async function guardian(pi: ExtensionAPI): Promise<void> {
  // Pi awaits each extension's factory in turn, so the bubblewrap probe runs beside the rest of startup instead.
  const detecting = Promise.resolve().then(detectPlatformSandbox);
  detecting.catch(() => {});
  let sandbox: PlatformSandbox | undefined, sandboxWarning: string | undefined, sandboxAvailable = false;
  let policies: LoadedPolicies;
  /** Set when the sandbox probe or the rules failed: every tool, connector review and command then refuses. */
  let failure: string | undefined;
  let starting: Promise<void> | undefined;
  /** Settles once the sandbox and the rules are known, or `failure` is set. Nothing decides or runs a tool call before it. */
  const started = () => starting ??= Promise.all([detecting, loadPolicies([userRulesDir()])]).then(([detection, loaded]) => {
    ({ sandbox, warning: sandboxWarning } = detection);
    sandboxAvailable = sandbox !== undefined;
    policies = loaded;
  }, error => { failure = failClosedMessage(error); });
  const ready = async () => {
    await started();
    if (failure) throw new Error(failure);
  };
  /** The bash grammar costs about 30 MB, so it loads at the first bash call; a process that never runs bash never pays. */
  let shell: Shell | undefined;
  const requireShell = async (): Promise<Shell> => {
    try {
      return shell ??= await loadShell();
    } catch (error) {
      throw new Error(`Guardian could not load its bash parser, so the command was not run: ${error instanceof Error ? error.message : String(error)}. Retry, or fix it and run /reload.`, { cause: error });
    }
  };
  let contextFiles: { path: string; content: string }[] = [];
  let turn = 0;
  let reviewStatusOwner: object | undefined;
  let auditSession: ExtensionContext['sessionManager'] | undefined;
  const sessionCancellation = new AbortController();
  let cached: { stamp: string; config: GuardianConfig; error?: string } | undefined;
  let footerRead: { stamp: string; config?: GuardianConfig } | undefined;
  let lastValid: GuardianConfig | undefined;
  let published: string | undefined, publishing = false, watcher: ReturnType<typeof watchConfig> | undefined;
  let reportedError: string | undefined;
  /** Set by `/guardian on|off|toggle`. Pi builds a new Guardian for each session, so it never outlives this one. */
  let sessionEnabled: boolean | undefined;
  /** The id reviews pass to the provider, which pools a connection and the last request body under it. */
  let reviewerSessionId: string | undefined;
  const releaseReviewerSession = () => {
    if (!reviewerSessionId) return;
    try { cleanupSessionResources(reviewerSessionId); } catch { /* Another provider's cleanup failed; this session still ends. */ }
    reviewerSessionId = undefined;
  };

  const configStamp = (path: string) => {
    try { const info = statSync(path); return `${info.ino}:${info.mtimeMs}:${info.size}`; } catch { return 'missing'; }
  };
  const fileConfig = (): GuardianConfig => {
    const path = guardianConfigPath(), stamp = configStamp(path);
    if (cached?.stamp !== stamp) {
      try {
        lastValid = loadGuardianConfig(path);
        cached = { stamp, config: lastValid };
      } catch (error) {
        const message = `Guardian config error: ${(error as Error).message}`;
        cached = lastValid
          ? { stamp, config: lastValid, error: `${message}; keeping the last valid settings` }
          : { stamp, config: FAIL_CLOSED_CONFIG, error: `${message}; built-in protections remain; custom connector declarations are unavailable until it is fixed` };
      }
    }
    return cached.config;
  };
  const withSession = (settings: GuardianConfig) => sessionEnabled === undefined ? settings : { ...settings, enabled: sessionEnabled };
  const config = (): GuardianConfig => withSession(fileConfig());
  const publishStatus = () => {
    if (!publishing) return;
    const path = guardianConfigPath(), stamp = configStamp(path);
    // What enforcement already read is shown as is. The reverse never happens: a footer read must not become what Guardian enforces.
    if (cached?.stamp === stamp) footerRead = undefined;
    else if (footerRead?.stamp !== stamp) {
      try { footerRead = { stamp, config: loadGuardianConfig(path) }; } catch { footerRead = { stamp }; }
    }
    const shown = footerRead ? footerRead.config : cached?.error ? undefined : cached?.config;
    const text = sessionEnabled === false ? 'Auto: off' : shown ? guardianStatusText(withSession(shown), sandboxAvailable) : 'Auto: config error';
    if (text === published) return;
    published = text;
    pi.events.emit(GUARDIAN_STATUS_EVENT, { text });
  };
  const refreshStatus = () => { watcher?.rebind(); publishStatus(); };
  const reportProblems = (ctx: ExtensionContext) => {
    config();
    const problem = cached?.error ?? policies.warning;
    if (problem && problem !== reportedError && ctx.hasUI) ctx.ui.notify(problem, 'warning');
    reportedError = problem;
  };
  const reloadPolicies = async () => { policies = retainPolicies(policies, await loadPolicies([userRulesDir()])); };
  const sandboxing = (settings: GuardianConfig, cwd: string) => {
    const sandboxed = sandboxAvailable && settings.sandbox.mode !== 'host' && settings.sandbox.mode !== 'danger-full-access';
    const writableRoots = sandboxed && settings.sandbox.mode === 'workspace-write'
      ? workspaceWriteRoots(sandboxPolicyFor(settings), cwd, process.env).map(root => root.root) : undefined;
    return { sandboxed, writableRoots };
  };

  const review = async (input: ReviewInput, approvalContext: ApprovalContext, signal?: AbortSignal): Promise<ReviewOutcome> => {
    const ctx = approvalContext as unknown as ExtensionContext;
    const settings = config();
    const sessionId = ctx.sessionManager.getSessionId();
    const statusOwner = {};
    const current = () => auditSession?.getSessionId() === sessionId;
    const claudeCli = settings.reviewer.provider === CLAUDE_CLI_PROVIDER;
    const reviewer = claudeCli ? undefined : resolveReviewer(ctx.modelRegistry, settings.reviewer, `guardian-${sessionId}`);
    if (reviewer && !reviewer.ok) return { type: 'error', error: { type: 'prompt_build', message: reviewer.message } };
    const evidence = collectReviewEvidence(ctx.sessionManager.getBranch(), { delegated: process.env.PI_SUBAGENT_TIMEOUT_MS !== undefined, pendingCall: input.pendingCall });
    // A fresh `claude -p` process caches nothing past its system prompt, so a wider window would only cost tokens.
    const transcript = claudeCli ? prepareTranscript(evidence.transcript) : prepareSessionTranscript(sessionId, evidence.transcript);
    const plannedAction = { json: input.actionJson, ...(input.reason === undefined ? {} : { reason: input.reason }) };
    const { sandboxed, writableRoots } = sandboxing(settings, ctx.cwd);
    const permissionContext = [
      sandboxText(sandboxed ? settings.sandbox.mode : 'host', settings.sandbox.networkAccess ? 'enabled' : 'restricted'),
      `Approval policy: ${settings.approvalPolicy}; reviewer: ${settings.approvalsReviewer}.`,
      ...(sandboxed ? ["Approved escalations and file changes run on the host with Pi's credentials and network access."] : []),
      ...(writableRoots ? [`Writable roots: ${truncateText(JSON.stringify(writableRoots), 8_000)}`] : []),
    ].join('\n') + '\n';
    const request = composeReviewRequest({
      transcript, sessionId, trustedUserAnswers: evidence.trustedUserAnswers, environmentId: 'local', plannedAction,
      permissionContext,
    });
    const now = new Date();
    const prompt = buildReviewerPrompt({
      ...(settings.autoReview.policy === undefined ? {} : { tenantPolicy: settings.autoReview.policy }),
      extraPolicy: await extraPolicy(settings.autoReview.extraPolicy), contextFiles, cwd: ctx.cwd,
      date: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, request,
    });
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const contextHashes = {
      policy: hash(prompt.systemPrompt), instructions: hash({ contextFiles, permissionContext }), action: hash(plannedAction),
      transcript: hash({ transcript, trustedUserAnswers: evidence.trustedUserAnswers }),
    };
    if (signal?.aborted || !current()) return { type: 'error', error: { type: 'cancelled' }, contextHashes };
    if (ctx.hasUI) {
      reviewStatusOwner = statusOwner;
      ctx.ui.setStatus(REVIEW_STATUS_KEY, 'Reviewing approval request…');
    }
    try {
      const outcome = await runWithRetry({ maxAttempts: MAX_REVIEW_ATTEMPTS, deadline: Date.now() + REVIEW_TIMEOUT_MS }, signal, deadline => reviewer
        ? runReviewerTurn({ ...prompt, cwd: ctx.cwd, deadline, ...(signal ? { signal } : {}), complete: reviewer.complete,
          runCommand: (command, workdir, commandSignal) => runReadOnlyCommand(command, workdir, commandSignal, sandbox) })
        : runClaudeCliReview({ ...prompt, cwd: ctx.cwd, model: settings.reviewer.model, reasoning: settings.reviewer.reasoning, deadline, ...(signal ? { signal } : {}) }));
      return { ...outcome, contextHashes };
    } finally {
      if (ctx.hasUI && current() && reviewStatusOwner === statusOwner) ctx.ui.setStatus(REVIEW_STATUS_KEY, undefined);
    }
  };
  const approvals = new Approvals({
    config, review, sessionSignal: sessionCancellation.signal, turnId: () => String(turn),
    record: entry => {
      if (auditSession?.getSessionId() !== entry.sessionId) throw new Error('Cannot record approval audit in a different or closed session');
      pi.appendEntry(APPROVAL_AUDIT_ENTRY_TYPE, entry);
    },
  });

  const connectorGate = createConnectorGate({ config, approvals, tools: () => pi.getAllTools() });
  pi.on('tool_call', async (event, ctx) => {
    await started();
    return (failure ? failClosedGate(pi, failure) : connectorGate)(event, ctx);
  });

  const shellSettings = () => {
    const settings = pi.getSettings() as { shellPath?: string; shellCommandPrefix?: string };
    return {
      ...(settings.shellPath === undefined ? {} : { shellPath: settings.shellPath }),
      ...(settings.shellCommandPrefix === undefined ? {} : { commandPrefix: settings.shellCommandPrefix }),
    };
  };
  const bash = createGuardianBashTool({
    config, policy: () => policies.policy, shellSettings, approvals,
    get sandbox() { return sandbox; },
    get shell(): Shell {
      if (!shell) throw new Error('Guardian has not loaded its bash parser, so the command was not run');
      return shell;
    },
    persistAmendment: async prefix => {
      const persistable = persistableAmendment(await requireShell(), prefix);
      if (!persistable) return;
      await appendAllowPrefixRule(defaultRulesPath(), persistable);
      await reloadPolicies();
    },
  }, process.cwd());
  pi.registerTool({ ...bash, async execute(...args) { await ready(); await requireShell(); return bash.execute(...args); } });
  for (const tool of createGuardianFileTools({ config, approvals, get sandbox() { return sandbox; } }, process.cwd())) {
    pi.registerTool({ ...tool, async execute(...args) { await ready(); return tool.execute(...args); } });
  }

  pi.on('session_start', async (_event, ctx) => {
    releaseReviewerSession();
    reviewerSessionId = `guardian-${ctx.sessionManager.getSessionId()}`;
    // The first session's rules are the ones `started` loads; a later session on this Guardian reloads them.
    const loadsRules = !starting;
    auditSession = ctx.sessionManager;
    await started();
    if (auditSession !== ctx.sessionManager) return;
    if (failure) {
      if (ctx.hasUI) ctx.ui.notify(failure, 'error');
      return;
    }
    watcher?.stop();
    publishing = ctx.hasUI; published = undefined;
    watcher = ctx.hasUI ? watchConfig(guardianConfigPath(), publishStatus) : undefined;
    config();
    publishStatus();
    approvals.clearDenied();
    if (!loadsRules) await reloadPolicies();
    reportedError = undefined;
    reportProblems(ctx);
    if (sandboxWarning && ctx.hasUI && config().enabled) ctx.ui.notify(config().sandbox.mode === 'host'
      ? `Reviewer sandbox: ${sandboxWarning}. Approved host actions are unaffected.` : sandboxWarning, 'warning');
    if (ctx.hasUI && pi.getCommands().some(command => command.name.split(':')[0] === 'auto-permissions')) {
      ctx.ui.notify('Auto Permissions is also loaded, so commands are reviewed twice. Uninstall it to use Guardian alone.', 'warning');
    }
  });
  pi.on('session_shutdown', (_event, ctx) => {
    watcher?.stop();
    watcher = undefined; publishing = false;
    sessionCancellation.abort();
    reviewStatusOwner = undefined;
    if (ctx.hasUI) ctx.ui.setStatus(REVIEW_STATUS_KEY, undefined);
    auditSession = undefined;
    clearSessionTranscriptWindow();
    releaseReviewerSession();
    approvals.clearDenied();
    approvals.clearTurn(String(turn));
    turn++;
  });
  pi.on('agent_start', (_event, ctx) => {
    // A background review settling between agent_end and here recreates the ended turn's denial count.
    approvals.clearTurn(String(turn));
    turn++;
    reviewStatusOwner = undefined;
    if (ctx.hasUI) ctx.ui.setStatus(REVIEW_STATUS_KEY, undefined);
  });
  pi.on('agent_end', () => { approvals.clearTurn(String(turn)); });
  pi.on('model_select', () => { refreshStatus(); });

  pi.on('before_agent_start', async (event, ctx) => {
    await started();
    if (failure) return;
    contextFiles = event.systemPromptOptions.contextFiles;
    reportProblems(ctx);
    refreshStatus();
    const settings = config();
    if (!settings.enabled) return;
    const { sandboxed, writableRoots } = sandboxing(settings, ctx.cwd);
    event.systemPromptOptions.sections.permissions_instructions = permissionsInstructions({
      ...instructedPermissions(settings, sandboxAvailable),
      networkAccess: !sandboxed || settings.sandbox.networkAccess ? 'enabled' : 'restricted',
      reviewer: settings.approvalsReviewer,
      approvedCommandPrefixes: policies.policy.allowedPrefixes(),
      writableRoots: writableRoots ?? [],
    });
  });

  pi.registerCommand('guardian', {
    description: 'Turn Guardian on or off for this session, show its settings or approval history, approve the last denied action, or reload rules',
    getArgumentCompletions: prefix => ['on', 'off', 'toggle', 'status', 'audit', 'approve', 'reload'].filter(name => name.startsWith(prefix)).map(value => ({ value, label: value })),
    async handler(args, ctx) {
      await started();
      if (failure) return ctx.ui.notify(failure, 'error');
      const action = args.trim() || 'toggle';
      if (action === 'on' || action === 'off' || action === 'toggle') {
        sessionEnabled = action === 'toggle' ? !config().enabled : action === 'on';
        pi.events.emit(GUARDIAN_ENABLED_EVENT, { enabled: sessionEnabled });
        publishStatus();
        return sessionEnabled
          ? ctx.ui.notify('Guardian is on for this session.', 'info')
          : ctx.ui.notify('Guardian is off for this session: commands and file changes run without the sandbox or review; connector calls run without review. The Railway and database boundaries still apply. /guardian on turns it back on.', 'warning');
      }
      if (action === 'audit') {
        const entries = ctx.sessionManager.getBranch().flatMap(entry => {
          if (entry.type !== 'custom' || entry.customType !== APPROVAL_AUDIT_ENTRY_TYPE || !entry.data || typeof entry.data !== 'object') return [];
          const data = entry.data as Partial<ApprovalAuditEntry>;
          const { version, timestamp, summary, rationale, requestId, decider, verdict, durationMs } = data;
          if (version !== 1 || typeof timestamp !== 'string' || typeof summary !== 'string' || typeof rationale !== 'string' || typeof requestId !== 'string'
            || !['auto_review', 'user', 'policy'].includes(decider ?? '') || !['approved', 'rejected', 'aborted', 'error'].includes(verdict ?? '')
            || typeof durationMs !== 'number' || !Number.isFinite(durationMs)) return [];
          return [{ timestamp, summary, rationale, requestId, decider, verdict, durationMs }];
        });
        const lines = entries.slice(-20).map(entry => [
          `${entry.timestamp} ${entry.decider}: ${entry.verdict} (${entry.durationMs} ms)`,
          truncateText(entry.summary, 128), truncateText(entry.rationale, 128), `Request: ${entry.requestId}`,
        ].join('\n'));
        return ctx.ui.notify([
          lines.length ? lines.join('\n\n') : 'No Guardian approval decisions recorded on this session branch.',
          ...(entries.length > lines.length ? [`Showing the latest ${lines.length} of ${entries.length} decisions; older entries remain in the session file.`] : []),
          `Session: ${ctx.sessionManager.getSessionFile() ?? 'in memory'}`,
        ].join('\n\n'), 'info');
      }
      if (action === 'approve') {
        const denied = approvals.takeDenied(ctx as unknown as ApprovalContext);
        if (!denied) return ctx.ui.notify('No replayable denied action to approve. Connector calls require approval in chat or a fresh interactive review.', 'info');
        pi.sendMessage({ customType: MANUAL_APPROVAL_MESSAGE_TYPE, content: manualApprovalMessage(denied.actionJson), display: true }, { triggerTurn: true });
        return ctx.ui.notify(`Approved: ${denied.summary}`, 'info');
      }
      if (action === 'reload') {
        await reloadPolicies();
        cached = footerRead = undefined;
        reportedError = undefined;
        reportProblems(ctx);
        refreshStatus();
      } else if (action !== 'status') {
        return ctx.ui.notify('Usage: /guardian [on|off|toggle|status|audit|approve|reload]', 'warning');
      }
      const settings = config();
      ctx.ui.notify([
        guardianStatusText(settings, sandboxAvailable),
        ...(sessionEnabled === undefined ? [] : [`Turned ${sessionEnabled ? 'on' : 'off'} for this session with /guardian; config.json is unchanged`]),
        `Config: ${guardianConfigPath()}${cached?.error ? ` (${cached.error})` : ''}`,
        `Approvals: ${settings.approvalPolicy}, reviewed by ${settings.approvalsReviewer === 'user' ? 'you' : `${settings.reviewer.provider}/${settings.reviewer.model} (${settings.reviewer.reasoning})`}`,
        settings.sandbox.mode === 'host' ? `Execution: host ${settings.enabled ? 'with' : 'without'} approval checks; network and credentials inherited from Pi`
          : `Sandbox: ${sandbox ? `${settings.sandbox.mode} via ${sandbox.summary}` : `unavailable${sandboxWarning ? ` (${sandboxWarning})` : ' on this platform'}`}, network ${settings.sandbox.networkAccess ? 'on' : 'off'}`,
        `Reviewer sandbox: ${sandbox ? sandbox.summary : `unavailable${sandboxWarning ? ` (${sandboxWarning})` : ' on this platform'}`}`,
        `Rules: ${userRulesDir()}${policies.warning ? ` (${policies.warning})` : ''}`,
      ].join('\n'), 'info');
    },
  });
}

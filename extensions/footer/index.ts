import { isBashToolResult, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { GUARDIAN_STATUS_EVENT } from '../guardian/config.ts';

import { permissionFooter, STATUS_KEY as KEY } from './footer.ts';
import { pullRequests, type PullRequests, changesPullRequest, mentionsPullRequest } from './pull-request.ts';

export default function footer(pi: ExtensionAPI): void {
  let context: ExtensionContext | undefined;
  /** What this checkout's Guardian last published; kept across session_start, since Guardian's may run first. */
  let guardianStatus: string | undefined;
  let previous: string | undefined;
  let ownsFooter = false;
  let prs: PullRequests | undefined;
  /** Pi sends user_bash before the command runs, so the turn after it looks again. */
  let userChanged = false;

  const refresh = () => {
    if (!context?.hasUI) return;
    const text = guardianStatus ?? 'Auto: unavailable';
    if (text !== previous) {
      context.ui.setStatus(KEY, text);
      previous = text;
    }
  };
  const stop = (event?: { reason?: string }) => {
    prs?.dispose(event?.reason === 'quit');
    if (context?.hasUI) context.ui.setStatus(KEY, undefined);
    if (ownsFooter) context?.ui.setFooter(undefined);
    ownsFooter = false;
    context = undefined; previous = undefined; prs = undefined;
  };

  const unsubscribe = pi.events.on(GUARDIAN_STATUS_EVENT, data => {
    const text = (data as { text?: unknown } | undefined)?.text;
    if (typeof text !== 'string') return;
    guardianStatus = text;
    refresh();
  });
  pi.on('session_start', (_event, ctx) => {
    stop();
    if (!ctx.hasUI) return;
    context = ctx;
    if (ctx.mode === 'tui') {
      ctx.ui.setFooter((tui, theme, data) => {
        const requestRender = () => tui.requestRender();
        prs = pullRequests((command, args, options) => pi.exec(command, args, options), requestRender);
        return permissionFooter(() => context ?? ctx, theme, data, requestRender, prs);
      });
      ownsFooter = true;
    }
    refresh();
  });
  const adopt = (_event: unknown, ctx: ExtensionContext) => { if (context) context = ctx; };
  pi.on('model_select', adopt);
  pi.on('agent_start', adopt);
  pi.on('session_shutdown', event => { stop(event); unsubscribe(); });
  pi.on('agent_end', () => { prs?.refresh(userChanged); userChanged = false; });
  pi.on('tool_result', event => {
    if (!isBashToolResult(event)) return;
    const command = String(event.input.command ?? '');
    if (changesPullRequest(command)) prs?.refresh();
    else if (mentionsPullRequest(command)) prs?.refresh('unsure');
  });
  pi.on('user_bash', event => {
    if (!changesPullRequest(event.command)) { if (mentionsPullRequest(event.command)) prs?.refresh('unsure'); return; }
    userChanged = true;
    prs?.refresh();
  });
}

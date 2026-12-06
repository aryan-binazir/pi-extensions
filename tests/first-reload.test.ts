import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CustomEditor, InteractiveMode, SessionManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { CombinedAutocompleteProvider, Container, stripTerminalSequences } from '@earendil-works/pi-tui';
import { KeybindingsManager } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js';
import { initTheme } from '../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js';
import { editor, keys } from '../extensions/vi-mode/test-support.ts';
import escapeContinue from '../extensions/escape-continue/index.ts';
import inlineSkills from '../extensions/inline-skills/index.ts';
import { withPi } from './pi-session.ts';

initTheme('dark', false);

// Runs in its own process, so InteractiveMode is unpatched when the session first binds, as when no
// editor-input extension was loaded at startup.
test('Escape Continue and inline skills enabled for the first time work after /reload', async () => {
  let enabled = false;
  const app: any = Object.create(InteractiveMode.prototype);
  Object.defineProperty(app, 'session', { value: undefined, writable: true, configurable: true });
  app.defaultEditor = editor(CustomEditor);
  app.editor = app.defaultEditor;
  app.editorContainer = new Container();
  app.pendingMessagesContainer = new Container();
  app.statusContainer = new Container();
  app.compactionQueuedMessages = [];
  app.keybindings = new KeybindingsManager();
  app.ui = { requestRender() {}, terminal: { write() {}, rows: 30, columns: 80 }, setFocus() {}, getFocusedComponent: () => app.editor, getShowHardwareCursor: () => false, setShowHardwareCursor() {}, hideOverlay() {} };
  app.autocompleteProviderWrappers = [];
  app.createBaseAutocompleteProvider = () => new CombinedAutocompleteProvider([{ name: 'skill:rocket' }], process.cwd());
  const notices: string[] = [];
  const ui = Object.assign(app.createExtensionUIContext(), {
    notify: (message: string) => { notices.push(message); },
    setStatus: (_key: string, text: string | undefined) => { if (text) notices.push(text); },
  });
  app.createExtensionUIContext = () => ui;
  app.showLoadedResources = app.showStartupNoticesIfNeeded = () => {};
  app.setupKeyHandlers();
  app.setupEditorSubmitHandler();
  const ifEnabled = (extension: (pi: ExtensionAPI) => void) => (pi: ExtensionAPI) => { if (enabled) extension(pi); };
  const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
  await withPi({
    extensions: [ifEnabled(escapeContinue), ifEnabled(inlineSkills)],
    settings: { compaction: { enabled: false }, retry: { enabled: false }, followUpMode: 'one-at-a-time', doubleEscapeAction: 'none' },
    sessionManager: cwd => SessionManager.inMemory(cwd),
    host: async session => { app.session = session; await app.bindCurrentSessionExtensions(); },
  }, async ({ session, provider }) => {
    enabled = true;
    app.clearExtensionTerminalInputListeners = app.setExtensionFooter = app.setExtensionHeader = app.clearExtensionWidgets = () => {};
    app.footerDataProvider = { clearExtensionStatuses() {}, setExtensionStatus() {} };
    app.footer = { invalidate() {} };
    app.updateTerminalTitle = app.setWorkingIndicator = app.setHiddenThinkingLabel = () => {};
    app.rebuildChatFromMessages = app.applyRuntimeSettings = () => {};
    app.themeController = { applyFromSettings() {} };
    app.keybindings.reload = () => {};
    app.maybeSaveImplicitProjectTrustAfterReload = () => false;
    app.showStatus = app.showWarning = app.showError = (message: string) => notices.push(message);
    await app.defaultEditor.onSubmit('/reload');
    assert.ok(!notices.some(message => /Reload failed|unsupported/.test(message)), notices.join('\n'));

    keys(app.editor, 'use /roc');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.match(stripTerminalSequences(app.editor.render(80).join('\n')), /skill:rocket/, 'inline skills opened its menu');
    app.editor.setText('');

    const first = deferred(), promoted = deferred();
    provider.setResponses([
      async (_context, options) => {
        first.resolve();
        await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }));
        return fauxAssistantMessage('Cancelled');
      },
      () => { promoted.resolve(); return fauxAssistantMessage('Promoted'); },
    ]);
    const running = session.prompt('Original');
    await first.promise;
    await session.followUp('Next');
    app.editor.handleInput('\x1b');
    assert.ok(notices.some(message => /1 queued held/.test(message)), 'Escape Continue held the queue');
    await promoted.promise;
    await running;
    await session.waitForIdle();
    assert.deepEqual(session.messages.filter(message => message.role === 'user').map(message =>
      typeof message.content === 'string' ? message.content : message.content.map(part => part.type === 'text' ? part.text : '').join('')), ['Original', 'Next']);
  });
});

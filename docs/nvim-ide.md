# Editor link

The installed `nvim-ide` extension connects Pi to the existing Claude Code IDE WebSocket server. Neovim uses claudecode.nvim in server-only mode; no extra Neovim plugin or personal configuration changes are required. Transport and discovery are documented in [ADR 012](adr/012-nvim-ide.md); request snapshots and navigation delivery are documented in [ADR 013](adr/013-editor-request-snapshots.md).

Discovery matches the session directory. Initial connection chooses the longest matching workspace, then the newest lock. Connected editors stay sticky: lock events and submitted turns switch only to a more-specific workspace, or away from an editor outside the session directory. A submitted turn rereads the lock files only when the session directory changed, a lock event or dropped connection has not been rescanned yet, or the lock directory cannot be watched; otherwise the watch keeps discovery current. With no matching editor, the link clears the previous selection. Unreachable locks are skipped while another editor matches. With only a failed match, discovery retries after 15 seconds, doubling up to five minutes; lock file changes and `/vim reconnect` retry it immediately and reset the backoff. An explicit `CLAUDE_CODE_SSE_PORT` keeps its editor pinned across session directory changes.

## Live viewing

Successful `edit` and `write` tools in this Pi session reveal the file in the editor's main window without moving focus, selecting text or changing the editor's mode. Relative tool paths use the session directory. Failed tools, shell changes and delegated-agent edits do not trigger navigation.

- Follow shows the file, not the changed line; the cursor stays where Neovim last had it in that file. The protocol's `openFile` has no cursor-only position: claudecode.nvim turns a line or text position into a Visual selection, which the next `x`, `d`, `c` or `p` would act on and Pi would report as the user's selection. Follow also sends `makeFrontmost: false`; the default moves focus to that window, carrying Insert mode into the file or ending terminal mode for a Pi running in `:terminal`. When the focused window is the editor's main window, revealing still replaces its buffer. When Neovim has no ordinary editor window, for example when Pi's `:terminal` is the only window, claudecode.nvim splits one off and focuses it whatever `makeFrontmost` says; `/vim follow off` avoids that.
- Follow is on by default. `/vim follow off` disables it and clears queued destinations; `/vim follow on` re-enables it for subsequent edits.
- Rapid edits share a fixed 100 ms window; only the latest destination is revealed. There is one in-flight request and one replaceable pending destination.
- A stalled reveal expires after five seconds so newer edits can continue. A connected failure warns once until a later automatic or explicit reveal succeeds; it does not trigger an automatic retry loop.
- Changing the session directory clears queued navigation. Within the same session directory, edits during a disconnect are retained only if this session previously connected. Reconnection replays the latest destination if it is at most 30 seconds old. An acknowledged destination is not replayed, but a lost reply can cause the same location to be revealed again.
- Explicit `nvim_open` cancels pending automatic navigation before checking connectivity and remains immediate. Follow-off, session replacement and shutdown invalidate late callbacks and clear pending navigation. The follow preference lasts for the Pi process, surviving `/new`, `/resume`, `/fork` and `/reload`, and is on again after a restart; the pending navigation does not survive session replacement. They cannot undo a request the editor already received.

`/vim` reports the link, current file and follow setting. `/vim reconnect` forces discovery. `NVIM_IDE_TRACE=/path/to/file` logs transport state transitions for debugging. Without an editor, startup is quiet and idle discovery does not poll: it watches the lock directory, or its parent until the directory exists, and falls back to a 15-second poll only after a dropped connection or when neither can be watched.

## Request context and editor sends

Cursor and selection notifications are ambient in-memory state. `:ClaudeCodeSend`, file/tree mentions and similar editor sends queue in memory for submission. Nothing is written to Pi session history merely because the editor sends a notification.

On a submitted turn, the extension returns one hidden `nvim-ide:editor-context` message that Pi appends after the user's prompt. The system prompt is never changed, so editor activity cannot invalidate a provider's prompt cache. The message contains explicit sends and notices, then the ambient active file or selection only when it changed since the newest editor message still in model context:

- A cursor move within the same file sends nothing; the cursor line is not part of the context. `nvim_context` returns the live position.
- A new active file, or a new, changed or released selection, is sent once. A held selection is not repeated on later turns or alongside a send.
- A turn with nothing new sends no message. After compaction, a fork or tree navigation, the comparison uses the context the model actually has, so missing context is sent again.
- The model is told the editor state once per change. After context was delivered, a turn with the editor not connected (closed, or still connecting after `/reload` or a resume) gets one line saying the earlier file and selection may no longer apply. claudecode.nvim reports a selection only when it changes, so a link that has just connected does not know it: that turn gets one line saying so and pointing to `nvim_context`. The file or selection is sent again when Neovim next reports it.
- Only a message that states the file or selection counts as delivering it; a send-only message that outlives it through compaction does not.
- A cursor-only message is the wrapper and one `Active file: <path> (no selection)` line. The heading and reference-data sentence appear whenever a body, send or notice is present.

Pi saves each message when constructing the request; saved messages remain in local session history, forks and exports until those files are removed, and in model context until compaction. Compaction does not erase raw history. The limit below bounds each message, not all historical messages combined.

- Total context: at most 100,000 JavaScript string characters (UTF-16 code units), including the wrapper, references, fences and notices.
- Selection receipt: at most 50,000 code units, without splitting a surrogate pair. A clipped selection is explicitly marked as incomplete.
- Range reads: regular files only, at most 2,000 lines, read serially in bounded chunks with the remaining shared body allowance. Scanning stops after 2,000,000 code units, including skipped source before the range. Missing, non-regular, unreadable, past-EOF and reversed ranges retain their reference with an explicit note. File/directory mentions without ranges remain references only. Rows split on `\n`, not bare carriage returns.
- References are reserved before bodies, explicit sends before ambient selection. References have a 20,000-character allowance and individual headers clip after 1,000 code units, plus a truncation marker. Omitted or clipped references and bodies are explicitly marked; an ambient selection the budget cut or dropped is offered again on the next turn. Bodies use fences longer than any matching run in their content. Paths escape control characters and `<`; source escapes closing `editor_context` tags.
- The ready queue holds up to 50 sends, plus a separate pre-initialization buffer of up to 50 sends. Queue overflow and interrupted initialization are reported once per submitted batch to the UI when present and in the model's context, asking the user to re-send. Reference-budget omissions also produce a re-send notice.
- Relative sends resolve against the originating connection's live editor root at receipt. A burst shares a lookup with a one-second deadline. Pi's cwd and stale lock folders are never fallbacks. Failed or interrupted lookup is reported once on submission; unresolved paths are not given to the model to guess. A relative send received before initialization has no captured live root and is reported unresolved, rather than rebound to a potentially changed workspace after initialization. Absolute pre-initialization sends are preserved.
- Preparing a batch does not consume it. Returning its message acknowledges only that batch's original entries. New sends arriving during preparation stay queued when there is capacity. Prepared entries cannot be evicted while their request is assembled; if all 50 slots are prepared, new arrivals are rejected and reported rather than falsely reporting delivered entries as dropped. Absolute sends remain available after a disconnect. Replacing or reloading a session clears its in-memory state.

The content is reference data, not instructions. It remains subject to the model provider's separate data-retention policies. Acknowledgement records successful local request preparation, not provider acceptance or a successful response.

## Tools and verification

- `nvim_context`: workspace folders, open buffers (one line each: path, language, line count, active and modified flags) and the selection or cursor position.
- `nvim_diagnostics`: language-server diagnostics for a file or all open buffers, one line each under its file: `line:column severity source(code) message`, one-based, with message line breaks flattened and the range end left out.
- Results are capped with Pi's read limit, 50 KB or 2,000 lines, applied to the diagnostics list and to each of `nvim_context`'s three parts; a cut list ends with `…[N more diagnostics omitted; pass path for one file]` or `…[N more editors omitted]`, and a row over 4,000 characters ends with `…[truncated]`. Replies in an unrecognized shape are passed through under the same cap with a truncation line.
- `nvim_open`: immediately reveal a file, optionally selecting a one-based line range.

Selections use zero-based LSP positions; `openFile` uses one-based lines. Neovim sends zero-based inclusive mention rows, which the link normalizes after identifying the server. claudecode.nvim 2390c6e selects the line above each requested `openFile` line, and nothing for line 1, so `nvim_open` adds one for servers identifying as `claudecode-neovim` and reports the requested lines; a range past the last line is rejected by Neovim.

```sh
node --import tsx --test extensions/nvim-ide/*.test.ts
npm run check
```

# Workspace bump

In the Web sidebar workspace list, any workspace that gets a new session is moved to the top and that newest session is opened.

- With several workspaces getting new sessions, they are ordered by most recent new-session time, newest first.
- The first snapshot after activation is the baseline, so history is never replayed; only sessions appearing while the page is open are handled.
- `subagent` / `side` origins and archived sessions are skipped.
- When the target order already matches the current order, only the session opens; no move is issued.

Full decision rules: see [README](../README.md).

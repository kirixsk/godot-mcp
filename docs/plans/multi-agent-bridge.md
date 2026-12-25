# Plan: make the bridge usable with several agents

Status (2026-12-24): steps 1-3 are built and tested against a real editor on a
spare project. Rollout steps 2-4 are not done. Step 4 is deferred.

## Problem

The addon serves one WebSocket client and rejects the rest (4001). Every
godot-mcp server connects at startup and heartbeats every 30 s, so a session
that never calls a Godot tool still holds the bridge until it exits. With
several agent sessions open, whichever connected first locks out the others.

Observed on 2026-12-24: ten server processes on one machine; the one holding
the bridge had made no Godot calls, and another had been rejected 102 times.
Saved transcripts showed 71 rejected calls in 21 earlier sessions; in 16 of
them the last Godot call was a rejection.

## Repository rules

- `main` is the version we run: upstream plus our improvements, and this plan.
- The original is tracked as the `upstream` remote.
- Each fix has its own branch, cut from `upstream/main`, so it can become its own
  upstream pull request.
  Steps 2 and 3 are stacked on step 1.
- Merge `upstream/main` into `main` regularly. When upstream accepts a fix, keep
  its version.
- No manual version bumps (release-please owns them). Conventional commits.

## Step 1: connect on demand (`feat/on-demand-connection`, server only)

- Do not connect at startup. The first command opens the connection.
- Close it after a short idle period with no command in flight
  (`GODOT_MCP_IDLE_RELEASE_MS`, default 1000). Reconnecting to a local editor
  took about 10 ms in testing, and a waiting client gets in between two calls of
  the current one. (Planned as 3000; the wait it caused was not worth it.)
- When another client holds the bridge, retry inside the call for up to 20 s
  (`GODOT_MCP_ACQUIRE_TIMEOUT_MS`), then fail with a clear message.
- When nothing listens on the port, fail at once, except shortly after this
  client restarted the editor.
- Never resend a command that was already sent: commands are not idempotent.
- `GODOT_MCP_IDLE_RELEASE_MS=0` restores the persistent connection.
- `addon_status` connects first, and reports the real reason when it cannot
  instead of advising an install.

Accept when: idle servers hold no connection; two clients alternate calls
against one real editor without errors; a running, frozen game keeps its state
across a release; a command longer than the idle period is not cut off.

## Step 2: wrong-checkout warning (`feat/checkout-warning`, server only)

- Compare the editor's project path (from the handshake) with the workspace
  (`GODOT_MCP_WORKSPACE`, else `CLAUDE_PROJECT_DIR`, else the working directory).
- Warn when both are checkouts of one repository but different worktrees, or
  when the workspace has its own Godot project that is not the open one.
- Stay silent when the workspace is unknown or has no Godot project.
- Show it on the first result, on every `godot_editor_edit run`, and in
  `addon_status`. It warns; it does not block.

Accept when: a linked worktree warns, the matching checkout does not, and an
unrelated folder does not.

## Step 3: playtest reservation (`feat/playtest-reservation`, server and addon)

On-demand connections let clients interleave, so one agent could stop or change
a game another is testing.

- The server sends a client id and a label in the handshake.
- A successful `run_project` reserves the editor for that client. Each of its
  commands renews the reservation.
- Others get a `RESERVED` error that names the holder, except for commands that
  only read editor or project data.
- It ends when the game stops, or 120 s after the holder's last command.
- Old servers with a new addon, and new servers with an old addon, keep working.

Accept when: a second client cannot stop or drive the first one's game, can
still read editor state, and gets in after a stop or an expiry.

## Step 4: one editor per worktree (deferred)

The only route to parallel playtests. The per-launch port is in
(from satelliteoflove/godot-mcp#418); still needed is a way for the server to
find the editor for its workspace. Each editor costs memory, so decide after using steps 1-3.

## Not planned: several clients at once in the addon

The debugger plugin stores game replies by message type, with no request id, so
overlapping commands could receive each other's results.

## Rollout

1. Test each step with fake bridges, then a real editor on a spare project and
   a spare port.
2. Point the Claude and Codex configs at `server/dist/cli.js` in this checkout.
3. Install the addon from this checkout into the Godot project, with the editor closed.
4. Restart open agent sessions once: old servers still hold the bridge.

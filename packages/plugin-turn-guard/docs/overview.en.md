# Turn Guard

Blocks dsh false completion: when a turn is about to be marked `completed` and its final step made no tool call, it injects a continuation message and keeps the agent working.

- **Trigger**: after `agent/turn-stopping`, `inbox.nextStep` is still empty and the last step was text-only planning.
- **Action**: injects a continuation message into `inbox.nextStep` so the turn continues instead of ending as completed.
- **No dsh source changes**: mounted via the profile, survives dsh upgrades.

Full rules and configuration: see [README](../README.md).

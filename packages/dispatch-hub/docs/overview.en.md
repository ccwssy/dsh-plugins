# Dispatch Hub

The single dispatch-chain service plugin on the dsh host side: runs tasks submitted from the CLI inside the live `dsh web` process, so they stay visible in the Web UI.

- **Inbound dispatch**: `/x/headless` submit / status / health with SSE live events; unattended runs must pass `permission`.
- **A2A**: an `/a2a` server endpoint plus outbound `a2a_call`.
- **Approvals**: `/approvals` round-trip with timeout fallback and 409 semantics.
- **Event push**: key session events are forwarded to the bridge's `/internal/event`.
- **Web UI**: a sidebar "Restart DSH" button with a confirmation step.
- **Compatibility**: dsh `>=0.2.2-rc.5 <0.4.0`.

Full endpoints, configuration and examples: see [README](../README.md).

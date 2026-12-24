## Approvals module

Cards an admin answers for unknown senders, new channels and agent-run `ncl` admin writes. Self-modification no longer asks. Lives in `src/modules/approvals/`.

### Two flows

## Wiring

- **Delivery actions:** `install_packages`, `add_mcp_server` via `registerDeliveryAction`.
- **Response handler:** the gateway coordinator's handler is registered first (`prepend`) and claims gateway approvals; this module's handler claims the DB-backed ones.
- **Lifecycle:** the gateway coordinator is started and stopped by `src/index.ts`, not by this module.

### Tables

`pending_approvals` (created by `module-approvals-pending-approvals.ts`). Not dropped on uninstall, so approvals in flight are not lost on reinstall.

### Core integration

The module depends on host-side infra but does not reach into core decision paths beyond the registered hooks:

- `buildAgentGroupImage`, `killContainer` from container-runner (image rebuilds)
- `updateContainerConfig` from container-config (apt/npm/mcp edits)
- `pickApprover`, `pickApprovalDelivery` from access
- `getDeliveryAdapter` in request-approval.ts

No core code imports from this module. Removing it: delete `src/modules/approvals/`, remove the import from `src/modules/index.ts`. Delivery actions will log "Unknown system action"; button clicks on approval cards will log "Unclaimed response". Stale rows remain in `pending_approvals` until reinstall or manual cleanup.

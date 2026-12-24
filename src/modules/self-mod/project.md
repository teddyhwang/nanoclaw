# Self-mod module

Optional-tier module that gives agents self-modification: installing OS/npm packages and registering new MCP servers.

## What this module adds

- Two delivery actions (`install_packages`, `add_mcp_server`) that the container's self-mod MCP tools write into outbound.db. The host validates the input and applies it:
  - `install_packages`: update `container.json`, rebuild the image via `buildAgentGroupImage`, kill the container so the host sweep respawns it, and schedule a verify-and-report follow-up.
  - `add_mcp_server`: update `container.json` and kill the container. No image rebuild.

## Removing the module

Delete `src/modules/self-mod/` and its import line in `src/modules/index.ts`. Core delivery then logs "Unknown system action" and drops the requests.

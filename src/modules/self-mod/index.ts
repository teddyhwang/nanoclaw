/**
 * Self-modification module: install_packages and add_mcp_server from the
 * container run through the guard, then apply.
 */
import { registerDeliveryAction } from '../../delivery.js';
import { notifyAgent } from '../approvals/index.js';
import { applyAddMcpServer, applyInstallPackages } from './apply.js';
import { selfModAddMcpServer, selfModInstallPackages } from './guard.js';
import { validateAddMcpServer, validateInstallPackages } from './request.js';

registerDeliveryAction('install_packages', applyInstallPackages, {
  guardAction: selfModInstallPackages,
  precheck: validateInstallPackages,
  onDeny: (_content, session, reason) => notifyAgent(session, `install_packages denied: ${reason}`),
});
registerDeliveryAction('add_mcp_server', applyAddMcpServer, {
  guardAction: selfModAddMcpServer,
  precheck: validateAddMcpServer,
  onDeny: (_content, session, reason) => notifyAgent(session, `add_mcp_server denied: ${reason}`),
});

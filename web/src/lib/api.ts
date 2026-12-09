/**
 * Frontend API barrel — re-exports all types, client helpers, and domain endpoints.
 */

export * from './api/types.js';
export {
  getClientWorkspace,
  getWorkspaceStreamUrl,
  setClientWorkspace,
} from './api/client.js';
export * from './api/workspaces.js';
export * from './api/sessions.js';
export * from './api/models.js';
export * from './api/subagents.js';
export * from './api/smoke.js';
export * from './api/workbench.js';

/**
 * Security primitives barrel.
 * Re-exports all public symbols from redaction, path-guard, and shell-policy.
 */

export {
  collectKnownSecretValues,
  redactSecrets,
  redactUnknownValue,
} from './redaction.js';

export {
  expandHomeVariables,
  getPapercupToolAllowlistDirs,
  getSystemFontAllowlistDirs,
  getSystemReadAllowlistDirs,
  isLikelyRegexOrEscapeLiteral,
  isPathInsideWorkspace,
  isProtectedHostRepoSourcePath,
  isRestrictedSecretPath,
  normalizeShellPath,
  resolveHostPaperCupRepoRoot,
  resolveRealPathWithAncestors,
  type HostSearchGuardOptions,
} from './path-guard.js';

export {
  detectBlockedBashHeredocCommand,
  detectBlockedExternalWriteCommand,
  detectBlockedHostMutationCommand,
  detectBlockedHostSearchCommand,
  detectBlockedProcessControlCommand,
  detectBlockedSecretCommand,
  detectExternalWriteInScriptContent,
  detectHostMutationInScriptContent,
  detectHostSearchInScriptContent,
  detectProcessControlInScriptContent,
  extractBashWriteTargets,
  visitShellCommandSegments,
  type ExtractedBashWriteTarget,
  type ShellCommandInspection,
} from './shell-policy.js';

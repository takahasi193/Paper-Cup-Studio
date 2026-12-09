/**
 * Secret collection and redaction utilities (pure Node.js stdlib, zero internal imports).
 */

export function collectKnownSecretValues(extraSecrets?: Iterable<string>): string[] {
  const values = new Set<string>();
  if (extraSecrets) {
    for (const s of extraSecrets) {
      if (typeof s === 'string' && s.trim().length >= 6) {
        values.add(s.trim());
      }
    }
  }
  for (const [key, val] of Object.entries(process.env)) {
    if (!val || val.trim().length < 6) continue;
    if (/(?:API_KEY|SECRET|ACCESS_TOKEN|AUTH_TOKEN|PASSWORD|BEARER)$/i.test(key)) {
      values.add(val.trim());
    }
  }
  return Array.from(values).sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, knownSecrets?: Iterable<string>): string {
  if (!text) return text;
  let out = text;

  const secrets = collectKnownSecretValues(knownSecrets);
  for (const secret of secrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  out = out
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, '[REDACTED]')
    .replace(/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/\bxai-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/\bgsk_[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/\bms-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [REDACTED]')
    .replace(
      /\b((?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["']?)([^\s"'\r\n,;}{]{6,})(["']?)/gi,
      (full, prefix, val, suffix) => {
        if (val.startsWith('$') || val === '[REDACTED]') return full;
        return `${prefix}[REDACTED]${suffix}`;
      }
    );

  return out;
}

export function redactUnknownValue<T>(value: T, knownSecrets?: Iterable<string>, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return redactSecrets(value, knownSecrets) as unknown as T;
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value as object)) {
    return value;
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownValue(item, knownSecrets, seen)) as unknown as T;
  }

  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    copy[k] = redactUnknownValue(v, knownSecrets, seen);
  }
  return copy as T;
}

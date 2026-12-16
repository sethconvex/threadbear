// Optional sharing between runners. Only the public half of a runner's
// dedicated key leaves its machine. Each provider gets a short-lived,
// host-specific grant, with a stable identity for the thread's approvals.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AgentConfig } from './connector-engine/src/config.ts';
import { atomicWriteFileSync } from './fsutil.ts';

const lifetime = 12 * 60 * 60 * 1000;
const service = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const providerId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const access = z.record(providerId, z.union([z.literal('*'), z.array(service)]));

// Only a host with an explicit map restricts providers. Use exact service IDs
// so a missing tag or a new account can't widen a restricted provider's list.
export function providerAccess(root: string) {
  const file = path.join(root, 'config', 'provider-access.json');
  let rules: Map<string, '*' | string[]>;
  try {
    rules = new Map(Object.entries(access.parse(JSON.parse(fs.readFileSync(file, 'utf8')))));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  return (provider?: string, machine = ['*']): string[] => {
    const allowed = rules.get(provider ?? '') ?? [];
    if (allowed === '*') return machine;
    return allowed.filter((id) => machine.includes('*') || machine.includes(id));
  };
}

const enrolled = z.array(z.strictObject({ name: z.string().min(1).max(80), publicKey: z.string(), services: z.array(service).min(1) }));
const claim = z.strictObject({
  origin: z.string(),
  thread: z.string().regex(/^thread-[a-z0-9]{1,24}$/),
  provider: providerId.optional(),
  separator: z.enum(['_', '__']),
  expires: z.number().int(),
});
const fingerprint = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 24);

export function remoteConnection(root: string) {
  const file = path.join(root, 'config', 'remote.json');
  if (!fs.existsSync(file)) return;
  const { origin, sendProvider } = z
    .strictObject({ origin: z.url(), sendProvider: z.boolean().optional() })
    .parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (new URL(origin).origin !== origin || !origin.startsWith('https://')) throw new Error('Use the HTTPS origin of the shared host.');
  const key = path.join(root, 'secrets', 'runner.pem');
  if (!fs.existsSync(key)) {
    const pair = crypto.generateKeyPairSync('ed25519');
    atomicWriteFileSync(key, pair.privateKey.export({ format: 'pem', type: 'pkcs8' }), 0o600);
  }
  const privateKey = crypto.createPrivateKey(fs.readFileSync(key));
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected a runner signing key.');
  const publicKey = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url');
  atomicWriteFileSync(path.join(root, 'config', 'runner.pub'), publicKey + '\n', 0o600);
  return {
    origin,
    publicKey,
    sign(thread: string, separator: AgentConfig['toolSeparator'], provider?: string) {
      // Older hosts use a strict schema. Only send the field after the host upgrades.
      const data = { origin, thread, separator, provider: sendProvider ? provider : undefined, expires: Date.now() + lifetime };
      const body = Buffer.from(JSON.stringify(data)).toString('base64url');
      return ['tb1', publicKey, body, crypto.sign(null, Buffer.from(body), privateKey).toString('base64url')].join('.');
    },
  };
}

export function remoteAgent(root: string, origin: string, token: string, scope = providerAccess(root)): AgentConfig | undefined {
  if (!token.startsWith('tb1.') || token.length > 2048) return;
  try {
    const [, publicKey, body, signature, extra] = token.split('.');
    if (!publicKey || !body || !signature || extra !== undefined) return;
    const runners = enrolled.parse(JSON.parse(fs.readFileSync(path.join(root, 'config', 'runners.json'), 'utf8')));
    const runner = runners.find((r) => r.publicKey === publicKey);
    if (!runner) return;
    const key = crypto.createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(publicKey, 'base64url') });
    if (key.asymmetricKeyType !== 'ed25519' || !crypto.verify(null, Buffer.from(body), key, Buffer.from(signature, 'base64url'))) return;
    const data = claim.parse(JSON.parse(Buffer.from(body, 'base64url').toString()));
    const left = data.expires - Date.now();
    if (data.origin !== origin || left <= 0 || left > lifetime) return;
    return {
      id: 'remote-' + fingerprint(publicKey + ':' + data.thread),
      title: runner.name,
      upstreams: scope?.(data.provider, runner.services) ?? runner.services,
      toolSeparator: data.separator,
    };
  } catch {
    return;
  }
}

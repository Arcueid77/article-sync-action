import { createHash } from 'node:crypto';

// Hash the rendered payload, including generated navigation, and the actual
// images. A Git commit or Markdown hash alone cannot represent these inputs.
export function confirmedFingerprint(prepared, assets) {
  return createHash('sha256').update(JSON.stringify([
    'zhihu-confirmed-v1', prepared.slug, prepared.id, prepared.title, prepared.html,
    assets.map(({ key, hash }) => [key, hash]),
  ])).digest('hex');
}

export function isConfirmed(registry, prepared, assets) {
  return Boolean(prepared.id && Object.hasOwn(registry.confirmedSync ?? {}, prepared.slug) &&
    registry.confirmedSync[prepared.slug] === confirmedFingerprint(prepared, assets));
}

export const skippedUnchanged = prepared => ({ slug: prepared.slug, id: prepared.id, status: 'skipped_unchanged' });

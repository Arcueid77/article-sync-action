import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmedFingerprint, isConfirmed } from '../src/zhihu-confirmed.mjs';

test('Zhihu fingerprints use rendered content and actual image hashes rather than checkout metadata', () => {
  const prepared = { slug: 'post', id: '123456789', title: 'Title', html: '<p>Text</p>', sourceHash: 'old' };
  const assets = [{ key: 'a', hash: 'one', file: '/tmp/old' }, { key: 'b', hash: 'two' }];
  const registry = { confirmedSync: { post: confirmedFingerprint(prepared, assets) } };
  assert.equal(isConfirmed(registry, { ...prepared, sourceHash: 'other' }, [{ ...assets[0], file: '/tmp/new' }, assets[1]]), true);
  for (const changed of [{ title: 'New' }, { id: '987654321' }, { html: '<p>New</p>' }]) {
    assert.equal(isConfirmed(registry, { ...prepared, ...changed }, assets), false);
  }
  assert.equal(isConfirmed(registry, prepared, [{ ...assets[0], hash: 'different' }, assets[1]]), false);
  assert.equal(isConfirmed(registry, prepared, [...assets].reverse()), false);
  assert.equal(isConfirmed({}, prepared, assets), false);
});

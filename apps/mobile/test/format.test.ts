// Run: node --experimental-strip-types apps/mobile/test/format.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeMessage, encodeMessage, hex, open, seal, unhex } from '../src/format.ts'

const fx = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8'))
for (const name of ['save_text', 'save_image', 'delete']) {
  const bytes = unhex(fx[name])
  const message = decodeMessage(bytes)
  assert.equal(hex(encodeMessage(message)), fx[name], `${name} round-trip`)
}
const text = decodeMessage(unhex(fx.save_text))
assert.equal(text.change.type, 'save')
if (text.change.type === 'save') {
  assert.equal(text.change.clip.content.kind === 'text' && text.change.clip.content.text, 'héllo')
  assert.deepEqual(text.change.clip.tags, ['a', 'bc'])
  assert.equal(text.change.clip.sourceApp, 'app')
}
const c = fx.crypto
assert.equal(hex(seal(unhex(c.key), unhex(c.aad), unhex(c.plaintext), unhex(c.nonce))), c.envelope, 'seal matches libsodium vector')
assert.equal(hex(open(unhex(c.key), unhex(c.aad), unhex(c.envelope))), c.plaintext, 'open matches libsodium vector')
assert.throws(() => open(unhex(c.key), new Uint8Array(), unhex(c.envelope)), 'wrong AAD rejected')
console.log('mobile format: all checks passed')

import { isSecret } from '../src/format.ts'
for (const s of ['password=example', '4111 1111 1111 1111', 'AKIA0123456789ABCDEF', '-----BEGIN PRIVATE KEY-----',
  'eyJhbGci.eyJzdWI.signature', 'cskey_' + 'a'.repeat(64), 'csdev_' + 'b'.repeat(64)]) assert.ok(isSecret(s), s)
assert.ok(!isSecret('A meeting at 4 tomorrow'))
assert.ok(!isSecret('4111 1111 1111 1112'))
console.log('mobile secret detector: matches desktop cases')

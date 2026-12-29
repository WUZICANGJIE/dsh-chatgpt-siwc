import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { evaluatePluginCompatibility } from '@deepseek-ai/dsh-app-boot'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const peerManifest = { ...manifest, engines: { node: manifest.engines.node } }

test('DSH boot accepts supported and newer desktop runtimes', () => {
  for (const version of ['0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.1-alpha.1', '0.5.0', '1.0.0']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version)
    assert.equal(evaluatePluginCompatibility(peerManifest, {}, version), undefined, `peers: ${version}`)
  }
})

test('DSH boot enforces the minimum required runtime', () => {
  for (const version of ['0.2.0', '0.2.1-alpha.5', '0.2.1-rc.2']) {
    const issue = evaluatePluginCompatibility(manifest, {}, version)
    assert.ok(issue, version)
    assert.equal(issue.runtimeVersion, version)
    assert.equal(issue.exempted, false)
  }
  for (const version of ['0.2.0', '0.2.1-rc.3', '0.2.1-rc.5', '0.3.0', '0.4.0-alpha.1']) {
    const issue = evaluatePluginCompatibility(peerManifest, {}, version)
    assert.ok(issue, `peers: ${version}`)
    assert.equal(issue.runtimeVersion, version)
    assert.equal(issue.exempted, false)
  }
})

test('an exact engine requirement rejects newer patch or rc runtimes', () => {
  const issue = evaluatePluginCompatibility({
    ...manifest, engines: { ...manifest.engines, dsh: '0.4.0-rc.1' },
  }, {}, '0.4.0-rc.2')
  assert.deepEqual(issue?.requirements, { 'engines.dsh': '0.4.0-rc.1' })
  assert.equal(issue?.exempted, false)
})

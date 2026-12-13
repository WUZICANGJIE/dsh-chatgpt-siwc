import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
const [verify, publish] = workflow.split('\n  publish:')
const repo = 'WUZICANGJIE/dsh-chatgpt-siwc'

test('publish only from matching stable tags on the public fork, never from main or dispatch', () => {
  assert.match(verify, /branches: \[main\]/)
  assert.match(verify, /\n  workflow_dispatch:\n/)
  assert.match(verify, /git merge-base --is-ancestor HEAD origin\/main/)
  assert.ok(verify.includes('refs/tags/v$version'))
  assert.ok(verify.includes('node scripts/check-package.mjs'))
  assert.ok(publish.includes(`github.repository == '${repo}'`))
  assert.ok(publish.includes("github.event_name == 'push' && !github.event.deleted"))
  assert.ok(publish.includes("startsWith(github.ref, 'refs/tags/v')"))
  assert.ok(publish.includes('refs/tags/v$VERSION'))
  assert.match(publish, /needs: build/)
})

test('OIDC publisher receives one audited tarball and verifies it before publishing', () => {
  assert.doesNotMatch(verify, /id-token: write/)
  assert.match(verify, /path: \$\{\{ runner.temp \}\}\/npm-pack\/\*\.tgz/)
  assert.match(verify, /if-no-files-found: error/)
  assert.match(publish, /id-token: write/)
  assert.doesNotMatch(publish, /actions\/checkout|npm ci|npm install|environment:|secrets\./)
  assert.match(publish, /EXPECTED_SHA256: \$\{\{ needs.build.outputs.sha256 \}\}/)
  assert.match(publish, /sha256sum -c -[\s\S]*npm publish "\$tarball".*--access public --tag latest --ignore-scripts/)
  assert.equal(workflow.match(/npm publish /g)?.length, 1)
  assert.match(publish, /dist.integrity/)
  assert.match(publish, /\$PACKAGE@latest/)
  for (const step of workflow.matchAll(/uses: (\S+)/g)) assert.match(step[1], /@[a-f0-9]{40}$/)
})

test('package links point to this fork for trusted publishing', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.repository?.url, `git+https://github.com/${repo}.git`)
  assert.equal(pkg.name, '@wuzicangjie/dsh-chatgpt-siwc')
})

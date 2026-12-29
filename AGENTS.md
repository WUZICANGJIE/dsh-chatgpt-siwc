# ChatGPT Connector

This community fork connects DSH Web to a ChatGPT plan. It does not share the upstream plugin’s login. Review [PRIVACY.md](PRIVACY.md) before changing data flows.

## Source and behavior

- Work in `src/` and build with `npm run build`. Never patch generated `lib/` files. The two plugins share a provider ID; do not enable both for testing.
- Preserve the loopback callback, dedicated host identity and `chatgpt-siwc-lite` credential namespace. Never import or delete upstream sign-ins. Keep credentials out of client responses.
- Use the account catalog and negotiated capabilities. Do not assume every plan supports the same models, inputs or reasoning levels. Honor the independent-request switch.
- Keep streamed deltas, tool calls, replay and final usage consistent. Never retry an uncertain request as if nothing was sent. Verify cancellation and partial responses.
- Keep the locked development build separate from host compatibility checks. Test the installed adapter against the target host’s actual title, compaction, chat and Timeline contracts.

## Changes and documentation

- Target only the latest DSH Web release (currently 0.4). Use its public APIs. Remove old host shims, not saved settings, permission checks or recovery from service failures.
- Reproduce bugs first. For performance changes, compare the published and packed builds on the same workload. Prefer clear, maintainable code over smaller diffs or faster benchmarks. Skip optimizations that require new cache invalidation, private host APIs or extra lifecycle state.
- Use DSH controls and theme tokens. Update Chinese and English UI copy together wherever both are supported. Verify changed controls in a browser in light and dark themes, not just in DOM mocks.
- Keep [Chinese](README.md) and [English](docs/README.en.md) aligned and linked. Write for first use; keep license, attribution and data-sharing notices. Keep the English file under `docs/` to avoid npm auto-packing a second root README. Refresh `docs/images/overview.png` from the real UI with sample data after material visual changes.
- Use synthetic credentials and local fixtures. No real accounts, billed calls or telemetry by default. Only log sanitized failure categories, never content, IDs, raw errors or credentials.

## Verification

- Install with `npm ci --ignore-scripts`. Run `npm run typecheck`, `npm test` and `npm run check:release`. Build before packing. Use `tests/host-smoke.mjs` and `tests/host-upgrade.mjs` as described in [RELEASING.md](RELEASING.md).
- Test the packed `.tgz` on the latest running DSH Web in disposable profiles. Check fresh install, hot update from npm’s previous release, saved settings and a cold restart. Exercise the changed action, not just activation.
- Use simulated OpenAI responses. Test a signed-out account, a plugin upgrade with saved account settings, auxiliary requests, a denied request and recovery.

## Releases

- Preparing a runtime change for `main`? Bump `package.json` and `package-lock.json` together with `npm version patch --no-git-tag-version` for fixes, compatibility, tuning and small features. Do not follow DSH version numbers.
- Discuss larger features, major refactors or breaking changes before choosing a larger version bump. No separate release for documentation, tests alone or compatibility checks that change no runtime behavior.
- Never push, tag, publish or change a live installation without explicit approval. A stable `vX.Y.Z` tag on an approved `main` commit triggers npm Trusted Publishing.
- Follow [RELEASING.md](RELEASING.md) for validation and publishing. Verify `@wuzicangjie/dsh-chatgpt-siwc` at the exact version and `latest` against the approved tarball. Retry registry reads, not publication.

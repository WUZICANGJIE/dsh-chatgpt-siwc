# Releases

Push `main` to validate and inspect the `npm-tarball` artifact. After approval, tag the verified commit `vX.Y.Z` matching both manifests. Only a matching stable tag on `main` can publish. Manual runs are validation only.

The npm Trusted Publisher is `WUZICANGJIE/dsh-chatgpt-siwc` → `release.yml`, no environment, with `npm publish` allowed. No npm token is stored. If readback fails, check the registry before taking action; never reuse a published tag.

## Build and verification

Based on Fanch-hui/dsh-plugin-chatgpt-siwc at `595ea6cc8eb033048422e30f2e8b1aa4d9570387` (MIT). This fork uses the `@wuzicangjie` scope and a separate login.

Use Node 24. Run `npm ci --ignore-scripts`, `npm run typecheck`, `npm test`, `npm run check:release` and `npm pack --ignore-scripts`. Install the archive in a disposable DSH Web profile with `dsh plugin --profile web add --ignore-scripts /absolute/path/to/archive.tgz`. Never package profiles, credentials or test output.

`node tests/host-smoke.mjs /path/to/node_modules/@deepseek-ai /path/to/installed/plugin` exercises title generation, compaction, chat and Timeline (when installed) against a DSH distribution using simulated OpenAI responses. Auxiliary calls have deadlines and approximate local output limits in UTF-8 bytes, not server-enforced token caps. No `max_output_tokens` is sent.

Run `node tests/host-upgrade.mjs <host-scope> <profile-scope> <installed-plugin>` with paths to the two `node_modules/@deepseek-ai` directories and the package root. Check matched hosts and DSH 0.3 with the previous 0.2 Typert peer. In disposable Web profiles, verify the enabled bundle, active plugin and Settings → Account, including an in-place upgrade with the old peer still installed.

# Privacy

Sign-in uses the system browser, OpenAI authorization and a loopback callback. The fork uses its own host ID and DSH credential namespace (`chatgpt-siwc-lite`); it does not import or delete the original plugin’s sign-in. DSH stores credentials, account preferences and model capabilities locally. Sign out before uninstalling to request revocation.

The model catalog and inference requests go directly to OpenAI. Requests may include conversation history, images, instructions, tool descriptions and results, and a derived session identifier. Independent calls such as tool review are enabled by default and can be switched off. DSH owns session history, including replay data and per-response usage that it needs for context management.

Failed requests can emit a warning to the DSH host log with a request category, processing phase and error code only. The connector does not include prompts, replies, account or session identifiers, credentials or usage in these warnings. DSH controls log retention.

No Codex account polling, local usage totals, plugin diagnostic history or analytics export. Old plugin data is left untouched. Do not share a signed-in profile with other users.

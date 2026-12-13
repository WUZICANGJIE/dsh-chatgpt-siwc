# ChatGPT Connector

Use models available on your ChatGPT plan in DSH Web. The model list comes from your account. No API key or Codex CLI is needed.

Disable `dsh-plugin-chatgpt-siwc` first if installed. The two plugins share a provider ID but sign in separately.

```sh
dsh plugin --profile web add --ignore-scripts @wuzicangjie/dsh-chatgpt-siwc
```

Restart DSH Web. On the host machine, open **Plugins → ChatGPT Connector → Continue with ChatGPT**, then choose a model in the composer.

This community fork sends model requests, including conversation context and tool results, directly to OpenAI. DSH stores credentials locally. [Privacy](PRIVACY.md) · [Upstream](https://github.com/Fanch-hui/dsh-plugin-chatgpt-siwc) · MIT

# ChatGPT Connector

[简体中文](../README.md) · **English**

Use this community plugin to sign in to ChatGPT in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web and choose a model available on your plan. You don’t need an OpenAI API key or the Codex CLI.

![The ChatGPT Connector sign-in screen before authorization](images/overview.en.png)

## Install

If you have `dsh-plugin-chatgpt-siwc` installed, disable it first. The two plugins use the same provider ID but sign in separately.

```sh
dsh plugin --profile web add --ignore-scripts @wuzicangjie/dsh-chatgpt-siwc
```

Restart DSH and reload the page.

## Get started

1. On the computer running DSH, open **Plugins → ChatGPT Connector → Settings** and click **Continue with ChatGPT**.
2. Complete authorization in your system browser. Back in DSH, open the model picker below the composer and choose a ChatGPT model.

Open **Models → Context window** to see the custom lengths saved for this account. Select a model to edit its value, or click **Reset** on its row to restore the default. **Reset all** also clears values for models no longer listed. It leaves other accounts unchanged.

## What goes to OpenAI?

The connector fetches the model list directly from OpenAI. Model requests can include conversation history, images, instructions and tool results. Background calls such as tool reviews are on by default. You can turn them off in the plugin.

DSH stores credentials locally. Don’t share a signed-in profile. Sign out before uninstalling to request revocation.

---

[npm](https://www.npmjs.com/package/@wuzicangjie/dsh-chatgpt-siwc) · [MIT](https://github.com/WUZICANGJIE/dsh-chatgpt-siwc/blob/main/LICENSE) · [Privacy](https://github.com/WUZICANGJIE/dsh-chatgpt-siwc/blob/main/PRIVACY.md) · [Upstream project](https://github.com/Fanch-hui/dsh-plugin-chatgpt-siwc)

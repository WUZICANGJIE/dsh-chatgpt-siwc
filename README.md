# ChatGPT Connector

**简体中文** · [English](https://github.com/WUZICANGJIE/dsh-chatgpt-siwc/blob/main/docs/README.en.md)

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 网页版用 ChatGPT 账号登录，就能选择订阅中可用的模型。无需 OpenAI API 密钥，也不用安装 Codex CLI。

![ChatGPT 连接器的登录入口，尚未登录](https://raw.githubusercontent.com/WUZICANGJIE/dsh-chatgpt-siwc/main/docs/images/overview.png)

## 安装（DSH Web 0.4）

这是社区维护的分支。如果已安装 `dsh-plugin-chatgpt-siwc`，请先停用它。两个插件使用同一个提供方标识，但不共用登录状态。

```sh
dsh plugin --profile web add --ignore-scripts @wuzicangjie/dsh-chatgpt-siwc
```

刷新 DSH 网页。

## 开始使用

1. 在运行 DSH 的电脑上，打开 **插件 → ChatGPT 连接器 → 设置**，点 **使用 ChatGPT 登录**。
2. 在系统浏览器完成授权，回到 DSH。打开输入框下方的模型列表，选择 ChatGPT 提供的模型。

在 **模型 → 上下文窗口** 中查看当前账号自定义过的模型和长度。点模型名可编辑长度，点行末的**重置**可直接恢复该模型的默认值。**全部重置** 也会清除已不在模型列表中的自定义值，不影响其他账号。

## 登录后会发送什么？

连接器直接向 OpenAI 获取模型列表并发送请求。请求可能包含对话历史、图片、指令和工具返回的内容。工具审查等后台调用默认开启，可在插件里关闭。

DSH 在本机保存登录凭据。不要与他人共用已登录的配置。卸载前请先退出登录，以便请求撤销授权。

---

[npm](https://www.npmjs.com/package/@wuzicangjie/dsh-chatgpt-siwc) · [MIT](https://github.com/WUZICANGJIE/dsh-chatgpt-siwc/blob/main/LICENSE) · [隐私说明](https://github.com/WUZICANGJIE/dsh-chatgpt-siwc/blob/main/PRIVACY.md) · [上游项目](https://github.com/Fanch-hui/dsh-plugin-chatgpt-siwc)

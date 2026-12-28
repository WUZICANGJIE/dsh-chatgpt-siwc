export interface SettingsError { zh: string; en: string }

const connectionError = {zh: '连接 DSH 服务失败，请重试。', en: 'Could not connect to DSH. Try again.'}
const unknownError = {zh: '操作失败，请重试。', en: 'The operation failed. Try again.'}
const requestError = {zh: 'ChatGPT 请求失败。', en: 'The ChatGPT request failed.'}

// The existing Host protocol sends a message, not a stable error ID. Match only exact literals.
const messages: SettingsError[] = [
  connectionError,
  {zh: 'ChatGPT 连接已变更。', en: 'The ChatGPT connection changed.'},
  {zh: 'ChatGPT 连接已变更，请重新发起请求。', en: 'The ChatGPT connection changed. Send the request again.'},
  {zh: 'ChatGPT 连接操作失败，请检查网络后重试。', en: 'Could not connect to ChatGPT. Check your network and try again.'},
  {zh: '已退出本机连接；远程撤销尚未确认，可在 ChatGPT 设置中断开应用。', en: 'Signed out on this device. Revocation is unconfirmed. You can disconnect the app in ChatGPT settings.'},
  {zh: '请先刷新模型目录并选择模型。', en: 'Refresh the model list and select a model first.'},
  {zh: '上下文窗口须为正整数，且不超过服务端提供的最大值。', en: 'Enter a positive whole number no greater than the server limit.'},
  {zh: '当前账号已变更，请刷新后重试。', en: 'The active account changed. Refresh and try again.'},
  {zh: '登录地址无效。', en: 'The sign-in URL is invalid.'},
  {zh: '系统浏览器未能打开，请检查默认浏览器后重试。', en: 'Could not open the system browser. Check your default browser and try again.'},
  {zh: '保存的登录注册信息无效。', en: 'The saved sign-in registration is invalid.'},
  {zh: '请重新登录以续期 ChatGPT 连接。', en: 'Sign in again to renew the ChatGPT connection.'},
  {zh: 'OpenAI 未返回替换续期凭据。', en: 'OpenAI did not return a replacement refresh token.'},
  {zh: '续期返回的账号与当前连接不一致，请重新登录。', en: 'The renewed session belongs to a different account. Sign in again.'},
  {zh: '登录注册信息缺失，请重试。', en: 'Sign-in registration is missing. Try again.'},
  {zh: '登录返回的注册身份与选择的连接不一致。', en: 'The sign-in registration does not match the selected connection.'},
  {zh: '登录返回的身份凭据缺失。', en: 'The sign-in response is missing an identity token.'},
  {zh: '登录返回的账号与选择的连接不一致。', en: 'The account does not match the selected connection.'},
  {zh: '登录操作已取消。', en: 'Sign-in canceled.'},
  {zh: '登录授权未完成，请在 DSH 中重试。', en: 'Sign-in was not completed. Try again in DSH.'},
  {zh: '登录授权失败，请重试。', en: 'Authorization failed. Try again.'},
  {zh: '启动本机登录回调失败，请重试。', en: 'Could not start the local sign-in callback. Try again.'},
  {zh: '登录已超时，请重试。', en: 'Sign-in timed out. Try again.'},
  {zh: 'OpenAI 的登录配置无效。', en: 'The OpenAI sign-in configuration is invalid.'},
  {zh: 'OpenAI 返回的登录凭据格式无效。', en: 'OpenAI returned invalid sign-in credentials.'},
  {zh: 'OpenAI 的签名密钥格式无效。', en: 'The OpenAI signing key is invalid.'},
  {zh: '登录身份校验失败，请重新登录。', en: 'Could not verify your identity. Sign in again.'},
  {zh: 'OpenAI 当前未提供会话撤销地址。', en: 'OpenAI did not provide a session revocation URL.'},
  {zh: '连接 OpenAI 登录服务失败，请重试。', en: 'Could not connect to the OpenAI sign-in service. Try again.'},
  {zh: '登录授权已失效，请重新登录。', en: 'Authorization expired. Sign in again.'},
  {zh: 'OpenAI 登录服务暂时不可用，请稍后重试。', en: 'OpenAI sign-in is temporarily unavailable. Try again later.'},
  {zh: 'OpenAI 拒绝了登录授权，请重新登录。', en: 'OpenAI denied authorization. Sign in again.'},
  {zh: 'OpenAI 登录服务返回了无效数据。', en: 'The OpenAI sign-in service returned invalid data.'},
  {zh: 'OpenAI 返回的身份或授权范围缺失。', en: 'The OpenAI response is missing identity or permission information.'},
  {zh: 'OpenAI 返回的续期时间无效。', en: 'OpenAI returned an invalid renewal time.'},
  {zh: 'ChatGPT 凭据记录格式不匹配。', en: 'The saved ChatGPT credentials have an unexpected format.'},
  {zh: 'ChatGPT 账号记录格式无效，请重新配置连接。', en: 'The saved ChatGPT account is invalid. Set up the connection again.'},
  {zh: 'ChatGPT 凭据记录格式无效，请重新配置连接。', en: 'The saved ChatGPT credentials are invalid. Set up the connection again.'},
  {zh: 'ChatGPT 主机标识记录无效。', en: 'The saved ChatGPT host ID is invalid.'},
  {zh: '账号不存在，请刷新列表。', en: 'Account not found. Refresh the list.'},
  {zh: '请先连接 ChatGPT。', en: 'Connect to ChatGPT first.'},
  {zh: '请在 ChatGPT 中授权此应用使用计划。', en: 'Allow this app to use your plan in ChatGPT.'},
  {zh: 'ChatGPT 会话尚未到可续期时间，请稍后重试。', en: 'It is too early to renew the ChatGPT session. Try again later.'},
  {zh: '请在插件设置中允许独立调用使用 ChatGPT 计划。', en: 'Allow requests outside conversations in the plugin settings.'},
  {zh: 'ChatGPT 模型目录格式错误。', en: 'The ChatGPT model list is invalid.'},
  {zh: 'ChatGPT 模型目录缺少模型标识。', en: 'The ChatGPT model list is missing a model ID.'},
  {zh: 'ChatGPT 计划用量已达上限，请在 ChatGPT 设置中管理用量。', en: 'Plan limit reached. Manage usage in ChatGPT settings.'},
  {zh: '上下文窗口设置已变更，请刷新后重试。', en: 'Context window settings changed. Refresh and try again.'},
  {zh: '上下文窗口设置格式错误。', en: 'The context window setting is invalid.'},
]
const byMessage = new Map(messages.map(entry => [entry.zh, entry]))

// Never retain provider codes, field names or unrecognized remote text in the UI snapshot.
export function settingsError(message: unknown, fallback = unknownError): SettingsError {
  if (typeof message !== 'string') return fallback
  if (/^ChatGPT 请求失败（[\w.\[\]-]{1,160}(?:，字段 [\w.\[\]-]{1,160})?）。$/.test(message)) return requestError
  return byMessage.get(message) ?? fallback
}

export function transportError(error: unknown): SettingsError {
  const message = error && typeof error === 'object' && 'message' in error ? error.message : undefined
  return settingsError(message, connectionError)
}

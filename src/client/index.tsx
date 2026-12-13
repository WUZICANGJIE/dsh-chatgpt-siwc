import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { contribution, REMOTE_PACKAGE } from '../remote.js'
import { SiwcController, type RemoteFace } from './controller.js'
import { Settings } from './Settings.js'

export const inject = ['slots', 'remote']

export async function apply(ctx: Context): Promise<void> {
  await ctx.remote.$mount(contribution)
  await ctx.inject(['remote.chatgptSiwc'], ctx => {
    const controller = new SiwcController((ctx.remote as unknown as { chatgptSiwc: RemoteFace }).chatgptSiwc)
    ctx.effect(() => () => controller.dispose())
    ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
      name: 'plugins.bundle.config', key: REMOTE_PACKAGE,
    }, () => <Settings controller={controller} />))
    void controller.run('status')
  })
}

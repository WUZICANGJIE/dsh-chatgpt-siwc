import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { contribution, REMOTE_PACKAGE } from '../remote.js'
import { SiwcController, type RemoteFace } from './controller.js'
import { settingsLocale } from './locale.js'
import { Settings } from './Settings.js'

declare module '@deepseek-ai/cordis' {
  interface Context { 'remote:chatgptSiwc': RemoteFace }
}

export const inject = ['slots', 'remote']

export async function apply(ctx: Context): Promise<void> {
  await ctx.remote.$mount(contribution)
  await ctx.inject(['remote:chatgptSiwc'], ctx => {
    const controller = new SiwcController(ctx['remote:chatgptSiwc'])
    ctx.effect(() => () => controller.dispose())
    ctx.slots.inject('plugins.bundle.config', () => {
      const locale = settingsLocale(ctx.get('locale'))
      return ctx.slots.register({
        name: 'plugins.bundle.config', key: REMOTE_PACKAGE,
      }, () => <Settings controller={controller} locale={locale} />)
    })
    void controller.run('status')
  })
}

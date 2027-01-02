import type { Page } from '@playwright/test'
import type { InitLifecycleEvent } from '../../src/session/host-control'
import { aroundOpens, openWithoutTerminal } from './early'
import { current, loaded, type Fixture } from './workspace'

interface HostControl {
  setBootContext(context: unknown): void
  readonly lifecycleConn: unknown
  dropClient(connection: unknown): void
  callbacks: { onLifecycleEvent(event: InitLifecycleEvent): void }
}

/** Runs in the page before the boot: `answer` tells init its terminal, and `drop` cuts it off. */
function controlInit(session: Fixture) {
  const services = Reflect.get(session, 'services') as {
    bindHostControl(...args: unknown[]): Promise<HostControl>
  }
  const bind = services.bindHostControl.bind(services)
  const answered = Promise.withResolvers<void>()
  let loseReport = false
  let lost: InitLifecycleEvent | undefined
  const init = {
    lost: () => lost,
    answer: (dropBeforeReport: boolean) => {
      loseReport = dropBeforeReport
      answered.resolve()
    },
    drop: () => {},
  }
  services.bindHostControl = async (...args) => {
    services.bindHostControl = bind
    const control = await bind(...args)
    const setBootContext = control.setBootContext.bind(control)
    control.setBootContext = (context) =>
      void answered.promise.then(setBootContext.bind(null, context))
    init.drop = () => control.dropClient(control.lifecycleConn)
    // Only a report from init proves it received the reply. Lose that report before dispatch.
    const dispatch = control.callbacks.onLifecycleEvent
    control.callbacks.onLifecycleEvent = (event) => {
      if (!loseReport) return dispatch(event)
      lost = event
      init.drop()
    }
    return control
  }
  return init
}

export const Init = { Hold: 'hold', Reply: 'reply', LoseReport: 'lose-report' } as const

export async function openWithInit(page: Page, mode: (typeof Init)[keyof typeof Init]) {
  const wasm = await openWithoutTerminal(page)
  await loaded(page)
  const session = await current(page)
  const init = await session.evaluateHandle(controlInit)
  const around = await aroundOpens(session)
  const adopted = await around.evaluateHandle((wrap) => {
    const first = Promise.withResolvers<string | undefined>()
    wrap(async (open, ...args) => {
      const port = await open(...args)
      first.resolve(port?.tty)
      return port
    })
    return () => first.promise
  })
  const answer = () => init.evaluate(({ answer }, lose) => answer(lose), mode === Init.LoseReport)
  if (mode !== Init.Hold) await answer()
  wasm.release()
  return {
    firstTty: () => adopted.evaluate((tty) => tty()),
    lost: () => init.evaluate(({ lost }) => lost()),
    answer,
    drop: () => init.evaluate(({ drop }) => drop()),
  }
}

/** Sandbox task history. The server owns both cancellation and terminal states. */
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { CloudPanelInjected } from './CloudPanel.tsx'
import type { CloudKey } from './locales.ts'
import css from './CloudPanel.module.css'

const labels = {
  queued: 'taskQueued', running: 'eventRunning', succeeded: 'eventSucceeded', failed: 'eventFailed',
  cancelled: 'chatCancelled', timed_out: 'chatTimedOut', unknown: 'taskUnknown',
} as const satisfies Record<string, CloudKey>
const task = z.object({
  id: z.uuid(), runtimeId: z.uuid(), kind: z.string(), state: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out', 'unknown']),
  createdAt: z.string(), startedAt: z.string().nullish(), finishedAt: z.string().nullish(),
  observedAt: z.string().optional(), cancelRequested: z.boolean().optional(), errorCode: z.string().nullable(),
})
const page = z.object({ items: z.array(task).max(20), nextCursor: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).nullable() })
type Task = z.infer<typeof task>
type HistoryProps = PropsLocale<'dsh.cloud'> & {
  runtime: string
  base: string
  epoch: number
  call: CloudPanelInjected['call']
  canCancel: boolean
}

function active(item: Task) {
  return item.state === 'queued' || item.state === 'running'
}

/** Return the time spent waiting for a Worker to claim an operation. */
export function taskWaitMilliseconds(item: Pick<Task, 'createdAt' | 'startedAt' | 'finishedAt' | 'state'>, now = Date.now()) {
  const created = Date.parse(item.createdAt)
  const end = item.startedAt ? Date.parse(item.startedAt) : item.finishedAt ? Date.parse(item.finishedAt) : now
  return Number.isFinite(created) && Number.isFinite(end) ? Math.max(0, end - created) : 0
}

/** Keep a wait duration compact enough for the narrow native panel. */
export function formatTaskWait(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000)
  if (seconds < 1) return '<1s'
  if (seconds < 60) return seconds + 's'
  const minutes = Math.floor(seconds / 60), remainder = seconds % 60
  return remainder === 0 ? minutes + 'm' : minutes + 'm ' + remainder + 's'
}

function waitTime(item: Task, t: HistoryProps['t']) {
  // A job cancelled before claim has a finish time but no start time.
  const end = item.startedAt ?? (item.state === 'queued' ? item.observedAt : item.finishedAt)
  if (!end && item.state !== 'queued') return
  const elapsed = (end ? Date.parse(end) : Date.now()) - Date.parse(item.createdAt)
  if (!Number.isFinite(elapsed)) return
  const seconds = Math.floor(Math.max(0, elapsed) / 1000)
  if (!seconds) return t('taskUnderSecond')
  const minutes = Math.floor(seconds / 60)
  return [minutes && minutes + t('taskMinutes'), seconds % 60 && (seconds % 60) + t('taskSeconds')].filter(Boolean).join(' ')
}

function TaskRow({ t, item, canCancel, cancel }: PropsLocale<'dsh.cloud'> & {
  item: Task
  canCancel: boolean
  cancel(): Promise<Task>
}) {
  const [receipt, setReceipt] = useState<Task | 'sending' | 'unconfirmed'>()
  const request = async () => {
    setReceipt('sending')
    try {
      const reply = await cancel()
      if (reply.id !== item.id || reply.runtimeId !== item.runtimeId || reply.kind !== item.kind ||
          (active(reply) && !reply.cancelRequested)) throw Error('INVALID_CANCELLATION')
      setReceipt(reply)
    } catch {
      setReceipt('unconfirmed')
    }
  }
  // A late GET cannot revoke an acknowledgement, and a late POST cannot reopen a finished task.
  const reply = typeof receipt === 'object' ? receipt : undefined
  const shown = active(item) && reply && (!active(reply) || (item.state === 'queued' && reply.state === 'running')) ? reply : item
  const requested = shown.cancelRequested || reply?.cancelRequested
  const wait = waitTime(shown, t)
  return <li>
    <div className={css.row}>
      <strong>{shown.kind === 'agent' ? t('chatBot') : shown.kind} · <span>{t(labels[shown.state])}</span></strong>
      {active(shown) && canCancel && <Button size="sm" variant="outline" disabled={!!receipt || requested === true}
        onClick={() => { void request() }}>{receipt === 'sending' ? t('taskCancelling') : t('cancel')}</Button>}
    </div>
    <div className={css.notice}><time dateTime={shown.createdAt}>{shown.createdAt}</time>
      {wait && <> · {t(shown.state === 'queued' ? 'taskWaiting' : 'taskWaited')} {wait}</>}</div>
    {active(shown) && (requested ? <div role="status">{t('chatCancelling')}</div>
      : receipt === 'unconfirmed' && <div role="alert">{t('chatCancelUnconfirmed')}</div>)}
    <div className={css.notice}><code>{shown.id}</code>{shown.errorCode && <> · {shown.errorCode}</>}</div>
  </li>
}

/** Read one page for the selected Sandbox and observe active tasks until they settle.
 * @param props - Current Host scope, permission and localized controls.
 * @returns Status metadata and actions for this page only.
 */
export function CloudTaskHistory({ t, runtime, base, epoch, call, canCancel }: HistoryProps) {
  const [cursor, setCursor] = useState(''), [revision, refresh] = useState(0)
  const [result, setResult] = useState<{ key: string; data?: z.infer<typeof page> }>()
  const operations = base + '/runtimes/' + runtime + '/operations'
  const key = JSON.stringify([operations, epoch, cursor, revision])
  useEffect(() => {
    let live = true
    const path = operations + '?limit=20' + (cursor ? '&cursor=' + cursor : '')
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      let poll = true
      try {
        const data = page.parse(await call({ epoch, path, method: 'GET', body: null, idempotencyKey: null }))
        if (data.items.some(row => row.runtimeId !== runtime) || (cursor && data.nextCursor === cursor)) throw Error('INVALID_TASK_PAGE')
        poll = !cursor || data.items.some(active)
        if (live) setResult({ key, data })
      } catch {
        if (live) setResult({ key })
      }
      if (live && poll) timer = setTimeout(() => { void load() }, 5000)
    }
    void load()
    return () => { live = false; clearTimeout(timer) }
  }, [call, key, cursor, epoch, operations, runtime])
  const current = result?.key === key ? result : undefined
  const next = current?.data?.nextCursor
  return <>
    {!current ? <p role="status">{t('waiting')}</p> : !current.data ? <p role="alert">{t('taskHistoryFailed')}</p>
      : current.data.items.length === 0 ? <p>{t('empty')}</p> : <ul className={css.detailBody}>{current.data.items.map(item =>
        <TaskRow key={item.id} item={item} t={t} canCancel={canCancel} cancel={async () => task.parse(await call({
          epoch, path: operations + '/' + item.id + '/cancel', method: 'POST', body: null, idempotencyKey: null,
        }))} />)}</ul>}
    <Button variant="outline" onClick={() => { setCursor(''); refresh(n => n + 1) }}>{t('taskLatest')}</Button>
    {next && <Button variant="outline" onClick={() => setCursor(next)}>{t('nextPage')}</Button>}
  </>
}

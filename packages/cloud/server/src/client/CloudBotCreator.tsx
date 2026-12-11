import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button, IconAgentPresetOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import type { CloudRequest, CloudValue } from '../types.ts'
import css from './CloudBotCreator.module.css'

interface Props extends PropsLocale<'dsh.cloud'> {
  base: string
  epoch: number
  call(request: CloudRequest): Promise<CloudValue>
  onCreated(id: string): void
  children(open: () => void): ReactNode
}

/** Opens the workspace Bot draft from either directory. Mount with the current workspace and identity as its key. */
export function CloudBotCreator({ children, ...props }: Props) {
  const [open, setOpen] = useState(false)
  return <>{children(() => setOpen(true))}
    {open && <BotDraft {...props} close={() => setOpen(false)} />}
  </>
}

function BotDraft({ t, base, epoch, call, onCreated, close }: Omit<Props, 'children'> & { close(): void }) {
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [instructions, setInstructions] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const form = useId()
  const active = useRef(true)
  const sending = useRef(false)
  const lastAttempt = useRef<{ payload: string; key: string }>()
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const cancel = () => { if (!sending.current) close() }
  const submit = async () => {
    if (sending.current || !name.trim()) return
    const definition = { schemaVersion: 1, name: name.trim(), role: role.trim(), instructions, requiredCapabilities: [] }
    const payload = JSON.stringify(definition)
    const key = lastAttempt.current?.payload === payload ? lastAttempt.current.key : randomUUID()
    lastAttempt.current = { payload, key }
    sending.current = true
    setBusy(true)
    setFailed(false)
    try {
      const value = await call({ epoch, path: base + '/bots', method: 'POST', body: { definition, source: { kind: 'manual' } }, idempotencyKey: key })
      const bot = z.object({ id: z.uuid() }).parse(value)
      if (active.current) { close(); onCreated(bot.id) }
    } catch {
      if (active.current) { setFailed(true); setBusy(false) }
    } finally { sending.current = false }
  }
  return <Modal open title={t('chatBotCreate')} closeLabel={t('botDraftClose')} onClose={cancel}
    className={css.dialog ?? ''} contentClassName={css.content ?? ''}
    footer={<><Button variant="outline" onClick={cancel} disabled={busy}>{t('botDraftCancel')}</Button>
      <Button type="submit" form={form} variant="primary" disabled={busy || !name.trim()}>{t(busy ? 'botDraftCreating' : 'botDraftCreate')}</Button></>}>
    <form id={form} onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <div className={css.preview}>
        <span className={css.mark} aria-hidden="true"><IconAgentPresetOutlineRegular size={34} /></span>
        <strong>{name.trim() || t('botDraftName')}</strong>
        {role.trim() && <span>{role.trim()}</span>}
      </div>
      <label>{t('chatBotName')}<input data-modal-autofocus required maxLength={100} value={name} disabled={busy}
        placeholder={t('botNameExample')} onChange={event => setName(event.target.value)} /></label>
      <label>{t('chatBotRole')}<input maxLength={120} value={role} disabled={busy} placeholder={t('botRoleExample')}
        onChange={event => setRole(event.target.value)} /></label>
      <label>{t('chatBotInstructions')}<textarea maxLength={16000} value={instructions} disabled={busy} rows={3}
        placeholder={t('botInstructionsExample')} onChange={event => setInstructions(event.target.value)} /></label>
      {failed && <p role="alert" className={css.error}>{t('botCreateFailed')}</p>}
    </form>
  </Modal>
}

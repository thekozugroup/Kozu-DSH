/** The Codex and Grok pools: what is left altogether, and each account. */
import { useEffect, useState } from 'react'
import { Button, IconPlusOutlineRegular, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isHttpUrl, moment } from './format.ts'
import type { Key, Translate } from './locales.ts'
import { Dialog, failureText, Group, Loaded, Notice, Row, SwitchRow, useActionButton, WindowRow } from './parts.tsx'
import { followLogin, settle, type Call, type Failure, type Sources } from './state.ts'
import type {
  ImportCandidate, LoginFlow, Pool, ResetCredit, ResetTicket, SubscriptionAccount,
} from './types.ts'

type Props = { t: Translate; call: Call; source: Sources['subscriptions'] }

export function Subscriptions(props: Props) {
  const { t, source } = props
  return (
    <Loaded t={t} source={source}>
      {value => (
        <>
          {value.warning !== null && <Notice text={value.warning} />}
          {value.importable.length > 0 && (
            <Group title={t('found')}>
              <div className="kq-card">{value.importable.map(found => <ImportRow key={found.id} {...props} found={found} pools={value.pools} />)}</div>
            </Group>
          )}
          {value.pools.map(pool => <PoolGroup key={pool.provider} {...props} pool={pool} />)}
        </>
      )}
    </Loaded>
  )
}

function ImportRow({ t, call, source, found, pools }: Props & { found: ImportCandidate; pools: readonly Pool[] }) {
  const { error, button } = useActionButton(t)
  const pool = pools.find(({ provider }) => provider === found.provider)
  return (
    <Row title={found.name} hint={[pool?.name, t(found.from === 'opencodex' ? 'fromOpencodex' : 'fromCodexCli')].filter(Boolean).join(' · ')} below={error}>
      {button(t('import'), () => source.change(() => call('account.import', { id: found.id })))}
    </Row>
  )
}

function PoolGroup({ pool, ...props }: Props & { pool: Pool }) {
  const { t } = props
  const [login, setLogin] = useState<SubscriptionAccount | 'new' | null>(null)
  const { accounts, combined, name } = pool
  const several = accounts.length > 1
  const included = accounts.filter(account => !account.paused)
  return (
    <Group title={name} {...pool.provider === 'grok' && accounts.length > 0 ? { note: t('grokMedia') } : {}} action={
      <Button variant="outline" size="sm" icon={<IconPlusOutlineRegular size={13} />} onClick={() => { setLogin('new') }}>{t('addAccount')}</Button>
    }>
      {accounts.length === 0 && <p className="kq-empty">{t('noAccounts', { name })}</p>}
      {accounts.length > 0 && included.length === 0 && <Notice text={t('noneIncluded', { name })} />}
      {several && included.length === 1 && <Notice text={t('onlyOne', { name: included[0]!.name })} />}
      {several && included.length > 0 && (
        <div className="kq-card">
          {combined.length === 0
            ? <Row title={t('together')} hint={t('togetherUnknown')}><span className="kq-value">{t('unknown')}</span></Row>
            : combined.map(window => <WindowRow key={window.id} t={t} window={window} owner={t('together')} prefix={t('together')} />)}
        </div>
      )}
      {accounts.map(account => (
        <AccountCard key={account.id} {...props} account={account} choice={several || account.paused} onSignIn={() => { setLogin(account) }} />
      ))}
      {login !== null && <LoginDialog {...props} pool={pool} account={login === 'new' ? null : login} onClose={() => { setLogin(null) }} />}
    </Group>
  )
}

const STATES = {
  ready: { word: 'ready', tone: 'success' },
  limited: { word: 'limited', tone: 'warning' },
  needsLogin: { word: 'needsLogin', tone: 'danger' },
  unavailable: { word: 'unavailable', tone: 'warning' },
} as const satisfies Record<SubscriptionAccount['state'], { word: Key; tone: string }>

type Open = 'remove' | 'move' | { credit: ResetCredit; ticket: ResetTicket }

function AccountCard({ t, call, source, account, choice, onSignIn }: Props & {
  account: SubscriptionAccount
  /** Whether leaving it out of the pool is a choice worth showing. */
  choice: boolean
  onSignIn: () => void
}) {
  const [open, setOpen] = useState<Open | null>(null)
  /** Resets whose outcome is unknown. The page does not offer them again. */
  const [unsure, setUnsure] = useState<readonly string[]>([])
  const { id, name, plan, login, followedFrom, move, state, paused, windows, resets } = account
  const followed = login === 'followed'
  const expired = state === 'needsLogin'
  const close = () => { setOpen(null) }
  const { word, tone } = STATES[state]

  return (
    <div className="kq-card" role="group" aria-label={name}>
      <Row title={<strong>{name}</strong>} hint={expired ? t(followed ? 'expiredFollowed' : 'expiredOwn') : undefined}
        tags={<>{plan !== null && <Tag tone="neutral">{plan}</Tag>}{paused && !expired ? <Tag tone="quiet">{t('leftOut')}</Tag> : <Tag tone={tone}>{t(word)}</Tag>}</>}>
        {expired && <Button variant="primary" size="sm" onClick={onSignIn}>{t(followed ? 'signInHere' : 'signInAgain')}</Button>}
      </Row>
      {windows.length === 0
        ? <Row title={t('usage')} hint={t('usageUnknown')}><span className="kq-value">{t('unknown')}</span></Row>
        : windows.map(window => <WindowRow key={window.id} t={t} window={window} owner={name} />)}
      {resets === null || resets.length === 0
        ? <Row title={t('resets')}><span className="kq-value">{t(resets === null ? 'resetsUnknown' : 'noResets')}</span></Row>
        : resets.map(credit => (
            <ResetRow key={credit.id} t={t} call={call} accountId={id} credit={credit} unsure={unsure.includes(credit.id)}
              onTicket={ticket => { setOpen({ credit, ticket }) }} />
          ))}
      {choice && (
        <SwitchRow t={t} title={t('include')} label={t('includeName', { name })} checked={!paused}
          onChange={next => source.change(() => call('account.pause', { id, paused: !next }))} />
      )}
      <Row title={t(!followed ? 'signedInHere' : followedFrom === 'codex-cli' ? 'followedCodexCli' : 'followedOpencodex')} hint={move?.blocked ?? undefined}>
        <span className="kq-tools">
          <Button size="sm" onClick={() => { setOpen('remove') }}>{t('remove')}</Button>
          {move !== null && <Button variant="outline" size="sm" disabled={move.blocked !== null} onClick={() => { setOpen('move') }}>{t('move')}</Button>}
          {followed && !expired && <Button variant="outline" size="sm" onClick={onSignIn}>{t('signInHere')}</Button>}
        </span>
      </Row>
      {open === 'remove' && (
        <Dialog t={t} warning title={t('removeTitle', { name })} confirm={t('removeAccount')} onClose={close}
          work={() => source.change(() => call('account.remove', { id }))}>
          <p>{t('removeText')}</p>
        </Dialog>
      )}
      {open === 'move' && (
        <Dialog t={t} warning title={t('moveTitle', { name })} confirm={t('move')} onClose={close}
          work={() => source.change(() => call('account.move', { id }))}>
          <p>{t('moveText')}</p>
          <p>{t('moveKeepStopped')}</p>
          <p>{t('moveUndo')}</p>
        </Dialog>
      )}
      {typeof open === 'object' && open !== null && (
        <ResetDialog t={t} call={call} source={source} ticket={open.ticket} onClose={close} onUnsure={() => { setUnsure([...unsure, open.credit.id]) }} />
      )}
    </div>
  )
}

function ResetRow({ t, call, accountId, credit, unsure, onTicket }: {
  t: Translate; call: Call; accountId: string; credit: ResetCredit; unsure: boolean; onTicket: (ticket: ResetTicket) => void
}) {
  const { error, button } = useActionButton(t)
  const expiry = credit.expiresAt === null ? t('noExpiry') : t('expires', { time: moment(credit.expiresAt) })
  const blocked = unsure ? t('resetUnsureHint') : credit.blocked
  return (
    <Row title={credit.title ?? t('resetCredit')} hint={blocked === null ? expiry : `${expiry}. ${blocked}`} below={error}>
      {button(t('useReset'), async () => {
        const answer = await settle(() => call('reset.prepare', { accountId, resetId: credit.id }))
        if (!answer.ok) return answer.error
        onTicket(answer.value)
        return null
      }, blocked !== null)}
    </Row>
  )
}

/** Confirms a reset, spends it once, and says how it ended. */
function ResetDialog({ t, call, source, ticket, onClose, onUnsure }: Props & { ticket: ResetTicket; onClose: () => void; onUnsure: () => void }) {
  const [outcome, setOutcome] = useState<'resetDone' | 'resetNothing' | 'resetUnsure' | null>(null)
  /** A ticket works once, whatever came of it. */
  const [spent, setSpent] = useState(false)
  const words = { name: ticket.accountName, window: ticket.windowLabel, percent: Math.round(ticket.usedPercent ?? 0) }
  if (outcome !== null) {
    return (
      <Modal open onClose={onClose} title={t(outcome)} closeLabel={t('close')} className="kq-dialog" {...outcome === 'resetUnsure' ? { tone: 'warning' as const } : {}}
        footer={<Button variant="primary" data-modal-autofocus onClick={onClose}>{t('done')}</Button>}>
        <div className="kq-form"><p role="status">{t(`${outcome}Text`, words)}</p></div>
      </Modal>
    )
  }
  const use = async (): Promise<Failure | null> => {
    setSpent(true)
    let nothing = false
    const failure = await source.change(async () => {
      const answer = await call('reset.use', { ticket: ticket.ticket })
      if (!answer.ok) return answer
      nothing = answer.value.result === 'nothing_to_reset'
      return { ok: true, value: answer.value.subscriptions }
    })
    if (failure === null) setOutcome(nothing ? 'resetNothing' : 'resetDone')
    // Losing DSH meanwhile leaves the outcome just as unknown.
    else if (failure.code === 'reset_uncertain' || failure.code === 'unreachable') {
      onUnsure()
      setOutcome('resetUnsure')
    }
    return failure
  }
  return (
    <Dialog t={t} warning title={t('resetTitle', words)} confirm={t('useReset')} disabled={spent} work={use} onClose={onClose} onDone={() => {}}>
      <p>{t(ticket.usedPercent === null ? 'resetTextUnknown' : 'resetText', words)}</p>
      <p>{t('resetFinal')}</p>
    </Dialog>
  )
}

/** Signs in through the browser. Closing it stops the sign-in. */
function LoginDialog({ t, call, source, pool, account, onClose }: Props & { pool: Pool; account: SubscriptionAccount | null; onClose: () => void }) {
  const [attempt, setAttempt] = useState(0)
  const [flow, setFlow] = useState<LoginFlow | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const { provider } = pool

  useEffect(() => {
    const stopped = new AbortController()
    let waiting: string | null = null
    const cancel = (flowId: string) => { void settle(() => call('login.cancel', { flowId })) }
    setFlow(null)
    setFailure(null)
    void (async () => {
      const started = await settle(() => call('login.start', { provider }))
      if (stopped.signal.aborted) {
        if (started.ok) cancel(started.value.flowId)
        return
      }
      if (!started.ok) {
        setFailure(started.error)
        return
      }
      waiting = started.value.flowId
      setFlow(started.value)
      if (started.value.state === 'waiting') openInBrowser(started.value.url)
      const ended = await followLogin(call, started.value, stopped.signal)
      if (ended === null) return
      waiting = null
      setFlow(ended)
      if (ended.state === 'done') void source.refresh(true)
    })()
    return () => {
      stopped.abort()
      if (waiting !== null) cancel(waiting)
    }
  }, [attempt, call, provider, source])

  const state = failure === null ? flow?.state ?? 'starting' : 'failed'
  const failed = state === 'failed' || state === 'expired'
  const words = state === 'starting' ? t('startingLogin')
    : state === 'waiting' ? t('waitingLogin', { name: pool.name })
      : state === 'done' ? t('signedIn')
        : state === 'expired' ? t('loginExpired')
          : failure !== null ? failureText(t, failure) : t('loginFailed', { message: flow?.message ?? '' }).trim()
  return (
    <Modal open onClose={onClose} title={account === null ? t('addAccountTo', { name: pool.name }) : t('signInAgain')} closeLabel={t('close')} className="kq-dialog" footer={
      state === 'done' ? <Button variant="primary" onClick={onClose}>{t('done')}</Button> : (
        <>
          <Button variant="outline" onClick={onClose}>{t('cancel')}</Button>
          {state === 'waiting' && <Button variant="primary" onClick={() => { openInBrowser(flow!.url) }}>{t('openBrowser')}</Button>}
          {failed && <Button variant="primary" onClick={() => { setAttempt(attempt + 1) }}>{t('tryAgain')}</Button>}
        </>
      )
    }>
      <div className="kq-form">
        <p role={failed ? 'alert' : 'status'} className={failed ? 'kq-error' : undefined}>{words}</p>
        {account !== null && !failed && state !== 'done' && <p>{t('sameAccount', { name: account.name })}</p>}
      </div>
    </Modal>
  )
}

function openInBrowser(url: string): void {
  if (isHttpUrl(url)) window.open(url, '_blank', 'noopener,noreferrer')
}


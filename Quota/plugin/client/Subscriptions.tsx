/** The subscriptions the user has added: Quota's own pools with their accounts, then the plans DSH itself keeps. */
import { useEffect, useId, useState } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, IconPlusOutlineRegular, Modal, SegmentedControl, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isHttpUrl, moment, whole } from './format.ts'
import type { Key, Translate } from './locales.ts'
import { Dialog, ErrorText, failureText, Group, Loaded, Notice, Row, SwitchRow, useAction, useActionButton, useSource, WindowRow } from './parts.tsx'
import { followLogin, settle, type Call, type Failure, type Sources } from './state.ts'
import type {
  ImportCandidate, LoginFlow, Pool, PoolRule, ResetCredit, ResetTicket, SubscriptionAccount,
} from './types.ts'

type Props = { t: Translate; call: Call; source: Sources['subscriptions'] }

export function Subscriptions({ apis, ...props }: Props & { apis: Sources['apis'] }) {
  const { t, source } = props
  const plans = useSource(apis).value?.apis.filter(({ plan }) => plan)
  return (
    <Loaded t={t} source={source}>
      {value => (
        <>
          {value.importable.length > 0 && (
            <Group title={t('found')}>
              <div className="kq-card">{value.importable.map(found => <ImportRow key={found.id} {...props} found={found} pools={value.pools} />)}</div>
            </Group>
          )}
          {value.pools.filter(({ accounts }) => accounts.length > 0).map(pool => <PoolGroup key={pool.provider} {...props} pool={pool} />)}
          {plans?.length === 0 && value.importable.length === 0 && value.pools.every(({ accounts }) => accounts.length === 0)
            && <p className="kq-empty">{t('noSubscriptions')}</p>}
        </>
      )}
    </Loaded>
  )
}

/** Plans DSH sends requests to by itself, with what their provider says of them. */
export function Plans({ t, source }: { t: Translate; source: Sources['apis'] }) {
  const { value, error } = useSource(source)
  return (
    <>
      {error !== null && <Notice alert text={failureText(t, error)} />}
      {value?.apis.filter(({ plan }) => plan).map(({ id, name, keyLimits }) => (
        <Group key={id} title={name} note={t('planNote')}>
          <div className="kq-card">
            {keyLimits?.map(window => <WindowRow key={window.id} t={t} window={window} owner={name} />)
              ?? <Row title={t('usage')} hint={t('planUnknown')}><span className="kq-value">{t('unknown')}</span></Row>}
          </div>
        </Group>
      ))}
    </>
  )
}

/** "1,250", or null when there is nothing to show. */
const paid = (t: Translate, { available, amount }: SubscriptionAccount['credits']) =>
  !available || amount === null ? null : amount === 'unlimited' ? t('unlimited') : amount > 0 && amount < 1 ? '<1' : whole(Math.round(amount))

function ImportRow({ t, call, source, found, pools }: Props & { found: ImportCandidate; pools: readonly Pool[] }) {
  const { error, button } = useActionButton(t)
  const pool = pools.find(({ provider }) => provider === found.provider)
  return (
    <Row title={found.name} hint={[pool?.name, t('fromCodexCli')].filter(Boolean).join(' · ')} below={error}>
      {button(t('import'), () => source.change(() => call('account.import', { id: found.id })))}
    </Row>
  )
}

function PoolGroup({ pool, ...props }: Props & { pool: Pool }) {
  const { t } = props
  const [login, setLogin] = useState<SubscriptionAccount | null>(null)
  const { accounts, combined, name } = pool
  const several = accounts.length > 1
  const included = accounts.filter(account => !account.paused)
  const credits = included.flatMap(({ credits: { available, amount } }) => available && typeof amount === 'number' ? amount : [])
  const signedOut = accounts.filter(account => account.state === 'needsLogin').length
  const [chosen, setChosen] = useState<boolean | null>(null)
  // An account that needs the user is not left folded away.
  const open = chosen ?? signedOut > 0
  const id = useId()
  return (
    <Group title={name} {...pool.provider === 'grok' ? { note: t('grokMedia') } : {}}>
      {included.length === 0 && <Notice text={t('noneIncluded', { name })} />}
      <div className="kq-card">
        <Row title={<strong>{t('all')}</strong>}
          tags={<><Tag tone="neutral">{t(several ? 'accounts' : 'oneAccount', { count: accounts.length })}</Tag>{signedOut > 0 && <Tag tone="danger">{t('needsLogin')}</Tag>}</>}>
          <Button variant="ghost" size="sm" className="kq-expand" aria-label={t(open ? 'hideAccounts' : 'showAccounts', { name })} aria-expanded={open} aria-controls={id}
            icon={open ? <IconChevronUpOutlineRegular size={16} /> : <IconChevronDownOutlineRegular size={16} />} onClick={() => { setChosen(!open) }} />
        </Row>
        {combined.length === 0
          ? <Row title={t('usage')} hint={t('togetherUnknown')}><span className="kq-value">{t('unknown')}</span></Row>
          : combined.map(window => <WindowRow key={window.id} t={t} window={window} owner={`${name}, ${t('all')}`} />)}
        {credits.length > 0 && <Row title={t('paidCredits')}><span className="kq-value">{whole(Math.round(credits.reduce((sum, amount) => sum + amount, 0)))}</span></Row>}
        {several && <RuleRow {...props} pool={pool} />}
      </div>
      <div id={id} className="kq-accounts" hidden={!open}>
        {accounts.map(account => (
          <AccountCard key={account.id} {...props} account={account} choice={several || account.paused} onSignIn={() => { setLogin(account) }} />
        ))}
      </div>
      {login !== null && <LoginDialog {...props} pool={pool} account={login} onClose={() => { setLogin(null) }} />}
    </Group>
  )
}

const RULES: readonly PoolRule[] = ['off', 'soonest', 'turns']

/** How accounts are pooled, if they are. */
function RuleRow({ t, call, source, pool: { provider, rule } }: Props & { pool: Pool }) {
  const id = useId()
  const { failure, run } = useAction(t)
  return (
    <Row title={t('rule')} hint={<span id={`${id}-${rule}-panel`} role="tabpanel">{t(`${rule}Hint`)}</span>} below={<ErrorText text={failure} />}>
      <SegmentedControl id={id} label={t('rule')} value={rule} options={RULES.map(value => ({ value, label: t(value) }))}
        onChange={next => { void run(() => source.change(() => call('pool.rule', { provider, rule: next }))) }} />
    </Row>
  )
}

const STATES = {
  ready: { word: 'ready', tone: 'success' },
  limited: { word: 'limited', tone: 'warning' },
  needsLogin: { word: 'needsLogin', tone: 'danger' },
  unavailable: { word: 'unavailable', tone: 'warning' },
} as const satisfies Record<SubscriptionAccount['state'], { word: Key; tone: string }>

type Open = 'remove' | { credit: ResetCredit; ticket: ResetTicket }

function AccountCard({ t, call, source, account, choice, onSignIn }: Props & {
  account: SubscriptionAccount
  /** Whether leaving it out of the pool is a choice worth showing. */
  choice: boolean
  onSignIn: () => void
}) {
  const [open, setOpen] = useState<Open | null>(null)
  /** Resets whose outcome is unknown. The page does not offer them again. */
  const [unsure, setUnsure] = useState<readonly string[]>([])
  const { id, name, plan, login, state, paused, windows, resets, credits } = account
  const followed = login === 'followed'
  const expired = state === 'needsLogin'
  const close = () => { setOpen(null) }
  const { word, tone } = STATES[state]
  const amount = paid(t, credits)

  return (
    <div className="kq-card" role="group" aria-label={name}>
      <Row title={<strong>{name}</strong>} hint={expired ? t(followed ? 'expiredFollowed' : 'expiredOwn') : undefined}
        tags={<>{plan !== null && <Tag tone="neutral">{plan}</Tag>}{paused && !expired ? <Tag tone="quiet">{t('leftOut')}</Tag> : <Tag tone={tone}>{t(word)}</Tag>}</>}>
        {expired && <Button variant="primary" size="sm" onClick={onSignIn}>{t(followed ? 'signInHere' : 'signInAgain')}</Button>}
      </Row>
      {windows.length === 0
        ? <Row title={t('usage')} hint={t('usageUnknown')}><span className="kq-value">{t('unknown')}</span></Row>
        : windows.map(window => <WindowRow key={window.id} t={t} window={window} owner={name} />)}
      {choice && (
        <SwitchRow t={t} title={t('include')} label={t('includeName', { name })} checked={!paused}
          onChange={next => source.change(() => call('account.pause', { id, paused: !next }))} />
      )}
      <SwitchRow t={t} title={t('credits')} label={t('creditsName', { name })} checked={credits.on}
        hint={[amount !== null && t('creditsLeft', { amount }), t(credits.available === null ? 'creditsUnknown' : credits.available ? 'creditsHint' : 'noCredits')].filter(Boolean).join(' ')}
        onChange={next => source.change(() => call('account.credits', { id, on: next }))} />
      {resets === null || resets.length === 0
        ? <Row title={t('resets')}><span className="kq-value">{t(resets === null ? 'resetsUnknown' : 'noResets')}</span></Row>
        : resets.map(credit => (
            <ResetRow key={credit.id} t={t} call={call} accountId={id} credit={credit} unsure={unsure.includes(credit.id)}
              onTicket={ticket => { setOpen({ credit, ticket }) }} />
          ))}
      <Row title={t(followed ? 'followedCodexCli' : 'signedInHere')}>
        <span className="kq-tools">
          <Button size="sm" onClick={() => { setOpen('remove') }}>{t('remove')}</Button>
          {followed && !expired && <Button variant="outline" size="sm" onClick={onSignIn}>{t('signInHere')}</Button>}
        </span>
      </Row>
      {open === 'remove' && (
        <Dialog t={t} warning title={t('removeTitle', { name })} confirm={t('removeAccount')} onClose={close}
          work={() => source.change(() => call('account.remove', { id }))}>
          <p>{t('removeText')}</p>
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

type Provider = Pick<Pool, 'provider' | 'name'>
const PROVIDERS: readonly Provider[] = [{ provider: 'codex', name: 'Codex' }, { provider: 'grok', name: 'Grok' }]
/** Plans DSH can use by itself, by the id it has for them. Claude is left out: Anthropic lets no other app offer its sign-in. */
const PLANS = [
  { id: 'kimi-coding', name: 'Kimi', hint: 'kimiPlan' },
  { id: 'zai', name: 'GLM', hint: 'glmPlan' },
  { id: 'minimax', name: 'MiniMax', hint: 'minimaxPlan' },
  { id: 'qwen-token-plan-individual', name: 'Qwen', hint: 'qwenPlan' },
  { id: 'github-copilot', name: 'GitHub Copilot', hint: 'copilotPlan' },
] as const satisfies readonly { id: string; name: string; hint: Key }[]

/** A button that lets the user pick a subscription and signs in to it. `addPlan` opens DSH's form for one DSH keeps. */
export function AddSubscription({ t, call, sources, addPlan, className, variant }: {
  t: Translate; call: Call; sources: Sources; addPlan: (provider: string) => void; className: string; variant: 'primary' | 'outline'
}) {
  const [adding, setAdding] = useState<Provider | 'pick' | null>(null)
  const close = () => { setAdding(null) }
  return (
    <>
      <Button variant={variant} size="sm" className={className} icon={<IconPlusOutlineRegular size={14} />} onClick={() => { setAdding('pick') }}>{t('addSubscription')}</Button>
      {adding === 'pick' && (
        <Modal open onClose={close} title={t('addSubscription')} closeLabel={t('close')} className="kq-dialog">
          <div className="kq-card">
            {PROVIDERS.map(each => (
              <Row key={each.provider} title={each.name} hint={t(`${each.provider}Plan`)}>
                <Button variant="outline" size="sm" aria-label={`${t('signIn')}, ${each.name}`} onClick={() => { setAdding(each) }}>{t('signIn')}</Button>
              </Row>
            ))}
            <PlanRows t={t} source={sources.apis} onAdd={provider => {
              close()
              addPlan(provider)
            }} />
          </div>
        </Modal>
      )}
      {adding !== null && adding !== 'pick' && <LoginDialog t={t} call={call} source={sources.subscriptions} pool={adding} account={null} onClose={close} />}
    </>
  )
}

function PlanRows({ t, source, onAdd }: { t: Translate; source: Sources['apis']; onAdd: (provider: string) => void }) {
  const { value } = useSource(source)
  return PLANS.map(({ id, name, hint }) => (
    <Row key={id} title={name} hint={t(hint)}>
      {/* DSH has room for one of each, and leaves it out of its form then. */}
      {value?.apis.some(api => api.id === id)
        ? <span className="kq-value">{t('added')}</span>
        : <Button variant="outline" size="sm" aria-label={`${t('add')}, ${name}`} onClick={() => { onAdd(id) }}>{t('add')}</Button>}
    </Row>
  ))
}

/** Signs in through the browser. Closing it stops the sign-in. */
function LoginDialog({ t, call, source, pool, account, onClose }: Props & { pool: Provider; account: SubscriptionAccount | null; onClose: () => void }) {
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


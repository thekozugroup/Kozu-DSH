/** The Quota page: a title, three tabs, and the tab that is open. */
import { useRef, useState } from 'react'
import { Button, IconRefreshOutlineRegular, SegmentedTabs, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { AddApi, Apis, ProviderDialog, type RenderFactorySlot } from './Apis.tsx'
import type { Translate } from './locales.ts'
import { Overview, type Slots } from './Overview.tsx'
import { refreshShown, type Call, type Sources } from './state.ts'
import { AddSubscription, Plans, Subscriptions } from './Subscriptions.tsx'
import type { Range } from './types.ts'

const TABS = ['overview', 'subscriptions', 'apis'] as const
type Tab = typeof TABS[number]

export function Page({ t, call, sources, renderFactorySlot }: { t: Translate; call: Call; sources: Sources; renderFactorySlot: RenderFactorySlot }) {
  const [tab, setTab] = useState<Tab>('overview')
  const [range, setRange] = useState<Range>('7d')
  const [refreshing, setRefreshing] = useState(false)
  /** The DSH provider of the plan that is being added. */
  const [plan, setPlan] = useState<string | null>(null)
  const slots = useRef<Slots>({ sources: new Map(), models: new Map() })
  const refresh = async () => {
    setRefreshing(true)
    await refreshShown(sources, true)
    setRefreshing(false)
  }
  const item = (value: Tab) => ({ value, label: t(value), id: `kq-tab-${value}`, panelId: `kq-panel-${value}` })
  return (
    <div className="kq-page">
      <div className="kq-scroll">
        <div className="kq-content">
          <header className="kq-heading" data-window-drag>
            <h1>{t('title')}</h1>
            <div className="kq-tools">
              <Button variant="outline" size="sm" className="kq-head-button" disabled={refreshing} aria-busy={refreshing} onClick={() => { void refresh() }}
                icon={refreshing ? <StateDot state="ongoing" size={13} /> : <IconRefreshOutlineRegular size={13} />}>
                {t('refresh')}
              </Button>
              {tab === 'subscriptions' && <AddSubscription t={t} call={call} sources={sources} addPlan={setPlan} variant="primary" className="kq-head-button" />}
              {tab === 'apis' && <AddApi t={t} renderFactorySlot={renderFactorySlot} />}
            </div>
          </header>
          <SegmentedTabs size="sm" items={[item('overview'), item('subscriptions'), item('apis')]} value={tab} onChange={setTab} label={t('tabs')} className="kq-tabs" />
          <div className="kq-panel" role="tabpanel" id={`kq-panel-${tab}`} aria-labelledby={`kq-tab-${tab}`}>
            {tab === 'overview' && <Overview t={t} sources={sources} range={range} onRange={setRange} slots={slots.current} />}
            {tab === 'subscriptions' && <Subscriptions t={t} call={call} source={sources.subscriptions} apis={sources.apis} />}
            {tab === 'subscriptions' && <Plans t={t} source={sources.apis} />}
            {tab === 'apis' && <Apis t={t} call={call} source={sources.apis} />}
          </div>
        </div>
      </div>
      {plan !== null && <ProviderDialog title={t('addSubscription')} t={t} provider={plan} renderFactorySlot={renderFactorySlot} onClose={() => { setPlan(null) }} />}
    </div>
  )
}

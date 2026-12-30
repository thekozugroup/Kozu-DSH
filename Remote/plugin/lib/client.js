// @ts-nocheck: DSH loads this file as a classic script, with its own modules behind `require`.
/**
 * The page's half of dsh-remote.
 *
 * Projects and threads of other devices are already in DSH's own lists, see
 * federation.js. What is left for this file is to say where each of them is, to
 * offer the devices when a project is made, and a page to manage them, which
 * opens from the sidebar and is also in the settings.
 */
window.__ModuleLoader__.load({
  id: '@kozu/dsh-remote',
  factory: (require) => {
    const { createElement: h, Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } = require('react')
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')
    const {
      Button, ICON_SYMBOLS, IconCheckOutlineRegular, IconCopyOutlineRegular, IconEllipsisOutlineRegular, IconPlusOutlineRegular,
      IconSearchOutlineRegular, IconWarningOutlineRegular, Input, Menu, Modal, StateDot, Switch, Toast, Tooltip,
    } = require('@deepseek-ai/dsh-client-ui-primitives/client')

    const NS = 'dshRemote'
    /** Its page, and the row in the sidebar that opens it. */
    const PANEL = 'dsh-remote'
    const CHANNEL = '/dsh-remote'
    const DEFAULT_ICON = 'dsw-icon-followsystem-outline-regular'
    /** Shown first in the picker, with names that say what they look like. */
    const SUGGESTED = new Map([
      ['followsystem-outline', 'display'], ['remote-connection-outline', 'phone'], ['hub-outline', 'hub'],
      ['database-outline', 'database'], ['layers-outline', 'layers'], ['terminal-outline', 'terminal'],
      ['window-outline', 'window'], ['keyboard-outline', 'keyboard'], ['gauge-outline', 'gauge'], ['globe-outline', 'globe'],
    ])
    /** The Host half answers `workspace/create` for this with the project of that id. */
    const THERE = 'dsh-remote:'
    /** What DSH puts into a drag of a file that it shows itself. */
    const FILE_DRAG = 'application/x-dsh-file'
    const RETRY_MS = 2000
    const START_MS = 2500
    const ECHO_MS = 2000
    const RECONNECTS = 2
    const COPIED_MS = 1600
    /** For one letter of a notice. */
    const READING_MS = 60

    const en = {
      panel: 'Remote',
      nav: 'Devices',
      title: 'Devices',
      intro: 'Run workspaces on your other computers. Their sessions appear in the sidebar next to the ones on this Mac.',
      add: 'Add device',
      loading: 'Loading devices…',
      runsOn: 'On {name}',
      runsOnStarting: 'On {name}, where DeepSeek Harness is starting',
      runsOnBroken: 'On {name}, where DeepSeek Harness does not run',
      runsOnOffline: 'On {name}, which is offline',
      online: 'Connected',
      starting: 'Starting DeepSeek Harness…',
      offline: 'Offline',
      unknownReason: 'DeepSeek Harness does not run there',
      isStarting: 'DeepSeek Harness is starting on {name}',
      isBroken: 'DeepSeek Harness does not run on {name}',
      isOffline: '{name} is offline',
      elsewhere: 'This is on {name}. Open it there.',
      loopback: 'This address only works on {name}. Ask for one that this Mac can open.',
      noFolder: 'A folder of this Mac cannot be attached to a session on {name}.',
      details: '{system} · workspaces in {folder}',
      changeIcon: 'Change the icon of {name}',
      actionsFor: 'Actions for {name}',
      rename: 'Rename…',
      icon: 'Change icon…',
      reconnect: 'Connect again',
      restart: 'Restart DeepSeek Harness',
      restartFailed: 'Could not restart DeepSeek Harness on {name}',
      remove: 'Remove…',
      trust: 'Keep working while {computer} is offline',
      trustOff: 'Requests to your AI providers go through {computer}. While it is offline, sessions on {name} wait, and continue once it is back.',
      trustOn: '{name} has a copy of your provider keys and reaches the providers by itself.',
      trustSoon: 'Your provider keys are copied to {name} as soon as it connects.',
      trustLeft: 'Your provider keys are still on {name}. They are deleted when it connects again. If it is lost, revoke them and sign out at the providers.',
      trustLocal: '{providers} runs on {computer}. While {computer} is offline, {name} needs its own copy of it at the same address.',
      trustHosted: 'Models of {providers} work only while {computer} is on. Sessions that use them wait until it is back.',
      trustLent: 'Passes for {providers} are copied too. They last for some hours or days, and only {computer} can renew them.',
      trustUntil: 'While {computer} is offline, {name} can use {providers}. Only {computer} can renew these passes.',
      trustEnd: '{provider} until {time}',
      trustTitle: 'Copy your provider keys to {name}?',
      trustBody: 'They are stored in a file that only your account on {name} can read. Anything that runs there as you can use them. Turn this off to delete them from {name}.',
      trustConfirm: 'Copy keys',
      updateThere: '{name} still runs dsh-remote {there}. It gets {here} from this Mac by itself, once no session works there. If it does not, set it up again with “Add device”.',
      updateFailed: 'Could not update dsh-remote on {name} from {there} to {here}: {reason}. Set it up again with “Add device”.',
      updateHere: '{name} runs dsh-remote {there}, and this Mac {here}. Update the plugin on this Mac.',
      harness: '{name} runs DeepSeek Harness {there}, and this Mac {here}. If its sessions look wrong here, update the older one. An update on {name} takes effect once no session works there.',
      shared: 'Your devices can use {providers}.',
      kept: 'Only this Mac can use {providers}.',
      noneShared: 'Your devices cannot use any of your AI providers yet. Set one up in Settings, under Models.',
      removeTitle: 'Remove {name}?',
      removeBody: 'Its workspaces and sessions leave this sidebar. Everything stays on {name}, but sessions that still work there stop.',
      removeOffline: 'Its workspaces and sessions leave this sidebar. Everything stays on {name}. It is offline and does not hear of this, so you get a command to run there.',
      removeConfirm: 'Remove',
      untoldTitle: '{name} still trusts this Mac',
      untoldBody: 'It did not hear that you removed it. Run this command there once it is on again.',
      untoldKeys: 'Until then, your provider keys stay on it. If it is lost, revoke them and sign out at the providers.',
      renameTitle: 'Rename {name}',
      name: 'Name',
      save: 'Save',
      iconTitle: 'Icon of {name}',
      iconHint: 'It is saved on {name}, so every Mac you connect it to shows the same one.',
      searchIcons: 'Search icons',
      noIcons: 'No icon matches',
      addTitle: 'Add device',
      sshBody: 'Enter what you type after “ssh” in a terminal to get to the other Mac or Linux computer. {computer} installs dsh-remote there and connects it.',
      sshAddress: 'SSH address',
      sshHint: 'A name from your ~/.ssh/config works too, and so does a whole command like ssh -p 2222 name@host.',
      sshSetUp: 'Set up',
      sshGoing: 'Setting up {name}. This can take a few minutes, and goes on if you close this.',
      sshConnecting: 'Connecting…',
      sshTrust: 'This Mac has not connected to this address before. Continue only if you expect your device there. To be sure, compare the fingerprint with its own.',
      sshTrustConfirm: 'Trust and continue',
      sshSecret: 'This goes to ssh once and is not saved.',
      sshContinue: 'Continue',
      sshStop: 'Cancel setup',
      sshAgain: 'Try again',
      sshWaits: 'Waiting for your answer',
      sshFailed: 'Could not be set up',
      sshShow: 'Show',
      sshDismiss: 'Dismiss',
      byCommand: 'Use a command instead',
      bySsh: 'Use SSH instead',
      addCommand: 'On the other computer, open a terminal and run this command. It installs dsh-remote and connects it to {computer}. Both have to be in the same network, or in the same tailnet.',
      addPreparing: 'Preparing the command…',
      addWaiting: 'Waiting for the other computer. The command works once, until {time}, also after you close this.',
      addFollowed: 'Setting up {name}. This can take a few minutes.',
      addExpired: 'This command no longer works.',
      addAgain: 'New command',
      copy: 'Copy command',
      copied: 'Copied',
      copyFailed: 'Could not copy. Select the command and copy it yourself.',
      addCode: 'dsh-remote is already installed there? Enter the code that “~/.local/bin/dsh-remote pair” shows.',
      code: 'Pairing code',
      connect: 'Connect',
      addedTitle: '{name} is connected',
      addedBody: 'Choose its icon. Workspaces that you add on it show it in the sidebar.',
      done: 'Done',
      newTitle: 'Add workspace',
      where: 'Where the workspace runs',
      here: 'This Mac',
      hereHint: 'Choose a folder on {computer}',
      thereHint: 'Gets its own folder in {folder}',
      projectName: 'Workspace name',
      chooseFolder: 'Choose folder…',
      create: 'Create',
      openExisting: 'Open existing',
      takenByFile: 'A file has this name. Choose another one.',
      cancel: 'Cancel',
      close: 'Close',
      phones: 'Phones',
      phonesIntro: 'With the DSH Remote app for Android, you see your sessions, answer questions and send pictures while you are out. The phone reaches this Mac through Tailscale, so both have to be in your tailnet, and this Mac has to be awake.',
      addPhone: 'Add phone',
      phoneSince: 'Added {date}',
      phoneRemoveTitle: 'Remove {name}?',
      phoneRemoveBody: 'It is disconnected at once and can no longer see or control anything here.',
      phoneScan: 'In the DSH Remote app, tap “Scan code” and point the phone at this. Whoever scans it can read your sessions and let agents run commands here, so do not share it.',
      phoneCode: 'QR code that adds a phone',
      phoneWaiting: 'Waiting for the phone. The code works once, until {time}, while this is open.',
      phoneExpired: 'This code no longer works.',
      phoneAgain: 'New code',
      phoneCopy: 'Copy code',
      phoneAdded: '{name} is connected',
      deviceRow: 'Device',
      icon_display: 'Display', icon_phone: 'Phone', icon_hub: 'Hub', icon_database: 'Database', icon_layers: 'Layers',
      icon_terminal: 'Terminal', icon_window: 'Window', icon_keyboard: 'Keyboard', icon_gauge: 'Gauge', icon_globe: 'Globe',
    }

    // ---- Icons ----

    /** The icon of a device, also when this version of DSH no longer has it. */
    const symbolOf = icon => Object.hasOwn(ICON_SYMBOLS, icon?.name ?? '') ? icon.name : DEFAULT_ICON
    const glyphOf = symbol => symbol.slice('dsw-icon-'.length, -'-regular'.length)

    /** The same markup as DSH's own icons, so a theme can replace the artwork. */
    function Glyph({ symbol, size }) {
      return h('svg', { width: size, height: size, 'data-icon': symbol, 'aria-hidden': 'true' }, h('use', { href: `#${symbol}` }))
    }

    const DeviceGlyph = ({ device, size }) => h(Glyph, { symbol: symbolOf(device.icon), size })

    function iconName(symbol, t) {
      const glyph = glyphOf(symbol)
      const known = SUGGESTED.get(glyph)
      if (known !== undefined) return t(`icon_${known}`)
      const words = glyph.replace(/-(outline|fill)$/, '').replaceAll('-', ' ')
      return words[0].toUpperCase() + words.slice(1)
    }

    const PICKABLE = (() => {
      const all = Object.keys(ICON_SYMBOLS).filter(id => id.endsWith('-regular'))
      const first = [...SUGGESTED.keys()].map(glyph => `dsw-icon-${glyph}-regular`).filter(id => all.includes(id))
      return [...first, ...all.filter(id => !first.includes(id)).sort()]
    })()

    /** Every icon of DSH as one grid. Arrow keys move, Enter or a click chooses. */
    function IconPicker({ value, onChange, disabled, t }) {
      const [query, setQuery] = useState('')
      const [at, setAt] = useState(value)
      const grid = useRef(null)
      const words = query.trim().toLowerCase()
      const shown = PICKABLE.filter(id => words === '' || iconName(id, t).toLowerCase().includes(words) || glyphOf(id).includes(words))
      const current = shown.includes(at) ? at : shown[0]
      const move = (event) => {
        const columns = getComputedStyle(grid.current).gridTemplateColumns.split(' ').length
        const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key]
        const next = step === undefined ? undefined : shown[shown.indexOf(current) + step]
        if (step !== undefined) event.preventDefault()
        if (next === undefined) return
        setAt(next)
        grid.current.querySelector(`[data-symbol="${next}"]`)?.focus()
      }
      return h('div', { className: 'kdr-picker' },
        h(Input, {
          className: 'kdr-wide', icon: h(IconSearchOutlineRegular, { size: 16 }), value: query, placeholder: t('searchIcons'),
          'aria-label': t('searchIcons'), onChange: event => { setQuery(event.target.value) },
        }),
        shown.length === 0
          ? h('p', { className: 'kdr-hint kdr-none', role: 'status' }, t('noIcons'))
          : h('div', { ref: grid, className: 'kdr-grid', role: 'group', 'aria-label': t('icon'), onKeyDown: move },
            shown.map(id => h(Tooltip, { key: id, label: iconName(id, t), side: 'top', delayMs: 400, portal: true },
              h('button', {
                type: 'button', className: 'kdr-cell', 'data-symbol': id, 'aria-label': iconName(id, t), 'aria-pressed': id === value,
                tabIndex: id === current ? 0 : -1, disabled, onClick: () => { setAt(id); onChange(id) },
              }, h(Glyph, { symbol: id, size: 18 }))))))
    }

    // ---- Where something is ----

    const isStarting = device => device.linked && !device.online && device.host.state === 'starting'
    /** Why nothing can happen on a device, as the end of a text's key. Empty while it works. */
    const trouble = device => device.online ? '' : isStarting(device) ? 'Starting' : device.linked ? 'Broken' : 'Offline'
    const placeOf = (device, t) => t(`runsOn${trouble(device)}`, { name: device.name })
    const absence = (device, t) => t(`is${trouble(device)}`, { name: device.name })

    /** After the time of a thread in the sidebar. */
    function ThreadMark({ sessionId, useRemoteDevices, t }) {
      const device = useRemoteDevices(state => state.bySession.get(sessionId))
      if (device === undefined) return null
      return h('span', { className: 'kdr-mark', role: 'img', 'aria-label': placeOf(device, t), 'data-away': device.online ? undefined : '' },
        h(DeviceGlyph, { device, size: 13 }))
    }

    /** In the card that opens over a thread in the sidebar. */
    function ThreadHover({ sessionId, useRemoteDevices, t }) {
      const device = useRemoteDevices(state => state.bySession.get(sessionId))
      if (device === undefined) return null
      return h('div', { className: 'kdr-hover' }, h(DeviceGlyph, { device, size: 13 }),
        h('span', null, placeOf(device, t)))
    }

    /** Beside the project's name before the first message, where a thread is about to run. */
    function HeroPlace({ sessionId, useRemoteDevices, t }) {
      const device = useRemoteDevices(state => state.bySession.get(sessionId))
      if (device === undefined) return null
      const label = placeOf(device, t)
      return h(Tooltip, { label, side: 'top', portal: true },
        h('span', { className: 'kdr-hero', role: 'img', 'aria-label': label }, h(DeviceGlyph, { device, size: 16 }), h('span', null, device.name)))
    }

    /** DSH's own notices would lie on top of this one, so they move below it. */
    function makeRoom(text) {
      if (text === null) document.body.style.removeProperty('--kdr-said')
      else document.body.style.setProperty('--kdr-said', `${text.closest('[role="alert"]').offsetHeight}px`)
    }

    /** Says more than DSH's own notice, which only knows that something did not work. */
    function Announcement({ useAnnouncement, dismiss }) {
      const said = useAnnouncement(value => value)
      if (said === null) return null
      return h(Toast, {
        key: said.id, text: h('span', { className: 'kdr-said', 'data-instead': said.instead ? '' : undefined, ref: makeRoom }, said.text), icon: h(IconWarningOutlineRegular),
        holdMs: Math.max(3000, said.text.length * READING_MS), onDone: dismiss,
      })
    }

    /** Among the facts about a thread, beside its folder. */
    function EnvironmentRow({ sessionId, useRemoteDevices, t }) {
      const device = useRemoteDevices(state => state.bySession.get(sessionId))
      if (device === undefined) return null
      return h('div', { 'data-session-panel-row': '', 'data-kdr-device': '' },
        h('span', { 'data-row-part': 'body' },
          h('span', { 'data-row-part': 'icon', 'aria-hidden': 'true' }, h(DeviceGlyph, { device, size: 16 })),
          h('span', { 'data-row-part': 'content' },
            h('span', { className: 'kdr-place' }, device.name, device.online ? null : h('span', null, stateText(device, t))))))
    }

    /**
     * DSH offers no place for an icon in a project's row, but marks the row with
     * the project's id. The device's icon takes the place of the folder, in the
     * folder's own colour; DSH's rules for hovering keep working.
     */
    function projectStyles(devices) {
      return devices.filter(device => device.workspaceIds.length > 0).map((device) => {
        const rows = `:is(${device.workspaceIds.map(id => `[data-row-key="workspace:${CSS.escape(id)}"]`).join(',')})`
        const image = `url("data:image/svg+xml,${encodeURIComponent(ICON_SYMBOLS[symbolOf(device.icon)])}")`
        const label = JSON.stringify(device.name).replace(/[<>]/g, '')
        return `${rows}>:first-child>svg{display:none}`
          + `${rows}>:first-child::before{content:''/${label};width:16px;height:16px;background:currentColor;mask:${image} center/contain no-repeat;opacity:${device.online ? 1 : 0.45}}`
      }).join('\n')
    }

    // ---- New project ----

    /** Takes over when nothing can choose a folder here, so the owner does not wait forever. */
    function NoBrowser({ onCancel }) {
      useEffect(() => { onCancel() }, [onCancel])
      return null
    }

    /**
     * Stands where DSH asks for the folder of a new project, and asks for the
     * computer first. Without devices nothing changes.
     */
    function NewProject({ open, busy, onPicked, onCancel, onError, renderFactorySlot, useRemoteDevices, request, t }) {
      const devices = useRemoteDevices(state => state.devices)
      const computer = useRemoteDevices(state => state.computer)
      const [local, setLocal] = useState(false)
      useEffect(() => { if (!open) setLocal(false) }, [open])
      const here = local || devices.length === 0
      return h(Fragment, null,
        renderFactorySlot('directory.browser', { open: open && here, busy, onPicked, onCancel, onError },
          { fallback: open && here ? h(NoBrowser, { onCancel }) : null }),
        open && !here && h(PlaceDialog, { devices, computer, busy, request, onLocal: () => { setLocal(true) }, onCancel, t,
          onMade: (workspaceId) => { onPicked(`${THERE}${workspaceId}`) } }))
    }

    /** Remembered while the page lives: whoever just made a project on a device often makes another one there. */
    let lastPlace = ''

    function PlaceDialog({ devices, computer, busy, request, onLocal, onMade, onCancel, t }) {
      const [place, setPlace] = useState(() => devices.some(device => device.id === lastPlace && device.online) ? lastPlace : '')
      const [name, setName] = useState('')
      const [create, state, forget] = useRequest(request, 'createProject')
      const field = useId()
      const input = useRef(null)
      const isOpen = useRef(false)
      useEffect(() => {
        isOpen.current = true
        return () => { isOpen.current = false }
      }, [])
      const device = devices.find(({ id }) => id === place)
      const working = state.busy || busy
      const isTaken = state.error?.code === 'dshRemote/project-exists'
      const exists = isTaken && state.error.details?.folder === true
      const ready = !working && (device === undefined || (device.online && name.trim() !== ''))
      const choose = (id) => { setPlace(id); forget() }
      // With the mouse, the name is next. Arrow keys stay in the list.
      const pick = (id) => {
        choose(id)
        if (id !== '') requestAnimationFrame(() => { input.current?.focus() })
      }
      const submit = async (event) => {
        event?.preventDefault()
        if (!ready) return
        lastPlace = place
        if (device === undefined) { onLocal(); return }
        const made = await create({ device: device.id, name: name.trim(), reopen: exists })
        // Closed in the meantime, it is only in the sidebar.
        if (made !== undefined && isOpen.current) onMade(made.workspaceId)
      }
      const places = ['', ...devices.map(({ id }) => id)]
      const move = (event) => {
        const step = { ArrowUp: -1, ArrowDown: 1 }[event.key]
        if (step === undefined) return
        event.preventDefault()
        const next = places.slice(places.indexOf(place) + step)[0]
        if (next === undefined || places.indexOf(place) + step < 0) return
        choose(next)
        event.currentTarget.querySelector(`[data-place="${next}"]`)?.focus()
      }
      const option = (id, icon, label, hint, away) => h('button', {
        key: id, type: 'button', role: 'radio', 'aria-checked': id === place, 'data-place': id, 'data-away': away ? '' : undefined,
        tabIndex: id === place ? 0 : -1, className: 'kdr-option', disabled: working, onClick: () => { pick(id) },
        ...(id === place ? { 'data-modal-autofocus': '' } : {}),
      }, icon, h('span', { className: 'kdr-option-text' }, h('span', null, label), h('span', { className: 'kdr-hint' }, hint)),
      id === place && h(IconCheckOutlineRegular, { size: 16 }))
      return h(Modal, {
        open: true, onClose: onCancel, title: t('newTitle'), closeLabel: t('close'),
        footer: h(Fragment, null,
          h(Button, { variant: 'outline', onClick: onCancel }, t('cancel')),
          h(Button, { variant: 'primary', disabled: !ready, onClick: submit }, t(device === undefined ? 'chooseFolder' : exists ? 'openExisting' : 'create'))),
      },
      h('div', { className: 'kdr-options', role: 'radiogroup', 'aria-label': t('where'), onKeyDown: move },
        option('', h(Glyph, { symbol: 'dsw-icon-folder-close-regular', size: 16 }), t('here'), t('hereHint', { computer }), false),
        devices.map(item => option(item.id, h(DeviceGlyph, { device: item, size: 16 }), item.name,
          item.online ? t('thereHint', { folder: item.folder }) : stateText(item, t), !item.online))),
      device !== undefined && h('form', { className: 'kdr-field', onSubmit: submit },
        h('label', { htmlFor: field }, t('projectName')),
        h(Input, { ref: input, id: field, className: 'kdr-wide', value: name, autoComplete: 'off', spellCheck: false, disabled: working || !device.online, maxLength: 80,
          onChange: (event) => { setName(event.target.value); forget() } }),
        h(Problem, { error: isTaken && !exists ? { message: t('takenByFile') } : state.error })))
    }

    // ---- Devices page ----

    /** One action of the Host half, with its progress and its failure. */
    function useRequest(request, action) {
      const [state, setState] = useState({ busy: false, error: undefined })
      const run = useCallback(async (args) => {
        setState({ busy: true, error: undefined })
        try {
          const value = await request(action, args)
          setState({ busy: false, error: undefined })
          return value
        } catch (error) {
          setState({ busy: false, error })
          return undefined
        }
      }, [request, action])
      const forget = useCallback(() => { setState({ busy: false, error: undefined }) }, [])
      return [run, state, forget]
    }

    const Problem = ({ error }) => error === undefined ? null : h('p', { className: 'kdr-problem', role: 'alert' }, error.message)

    const Notice = ({ children }) => h('div', { className: 'kdr-notice', role: 'status' },
      h('span', { className: 'kdr-notice-icon' }, h(IconWarningOutlineRegular, { size: 16 })), h('p', null, children))

    function stateText(device, t) {
      if (device.online) return t('online')
      if (isStarting(device)) return t('starting')
      if (device.linked) return device.host.reason ?? t('unknownReason')
      return device.problem?.message ?? t('offline')
    }

    const stateDot = device => device.online ? 'done' : isStarting(device) ? 'ongoing' : device.linked ? 'error' : 'idle'

    const SYSTEMS = { macos: 'macOS', linux: 'Linux' }
    const list = (names, locale) => new Intl.ListFormat(locale, { type: 'conjunction' }).format(names)

    /** `panel`: as a page of its own instead of a section of the settings. */
    function DevicesPage({ panel = false, useRemoteDevices, useLocale, request, copy, notify, onRemoved, t }) {
      const state = useRemoteDevices(value => value)
      const locale = useLocale(value => value.active)
      /** The dialog, and the device on its way that it shows. */
      const [adding, setAdding] = useState()
      const heading = useRef(null)
      const removed = (device, value) => {
        onRemoved(device, value)
        keepFocus(heading)
      }
      const visits = state.guests.filter(guest => guest.address !== undefined && guest.device === undefined).sort((left, right) => left.invitation - right.invitation)
      const shared = state.providers.filter(provider => provider.shared).map(provider => provider.name)
      const kept = state.providers.filter(provider => !provider.shared).map(provider => provider.name)
      return h('section', { className: 'kdr-page' },
        h('header', { className: 'kdr-head', 'data-window-drag': panel || undefined },
          panel ? h('h1', { ref: heading, tabIndex: -1 }, t('panel')) : h('h3', { ref: heading, tabIndex: -1 }, t('title')), h('p', { className: 'kdr-intro' }, t('intro'))),
        state.problem !== undefined && h(Notice, null, state.problem),
        !state.known && h('p', { className: 'kdr-hint', role: 'status' }, t('loading')),
        state.devices.length + visits.length > 0 && h('ul', { className: 'kdr-list' },
          state.devices.map(device => h(DeviceCard, { key: device.id, device, state, locale, request, notify, onRemoved: removed, t })),
          visits.map(guest => h(VisitCard, { key: guest.invitation, guest, request, onOpen: () => { setAdding({ visit: guest.invitation }) }, onGone: () => { keepFocus(heading) }, t }))),
        state.known && state.problem === undefined && h('button', { type: 'button', className: 'kdr-add', onClick: () => { setAdding({}) } },
          h(IconPlusOutlineRegular, { size: 14 }), t('add')),
        state.known && state.problem === undefined && h('p', { className: 'kdr-hint' },
          t(shared.length > 0 ? 'shared' : 'noneShared', { providers: list(shared, locale) }),
          shared.length > 0 && kept.length > 0 && ` ${t('kept', { providers: list(kept, locale) })}`),
        state.known && state.problem === undefined && h(PhoneList, { state, locale, request, copy, t }),
        adding !== undefined && h(AddDialog, { ...adding, useRemoteDevices, locale, request, copy, onClose: () => { setAdding(undefined); keepFocus(heading) }, t }))
    }

    function PhoneList({ state, locale, request, copy, t }) {
      /** `true` for the dialog that adds one, or the phone to remove. */
      const [dialog, setDialog] = useState()
      const heading = useRef(null)
      const close = useCallback(() => {
        setDialog(undefined)
        keepFocus(heading)
      }, [])
      const day = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' })
      return h(Fragment, null,
        h('header', { className: 'kdr-head' }, h('h3', { ref: heading, tabIndex: -1 }, t('phones')), h('p', { className: 'kdr-intro' }, t('phonesIntro'))),
        state.phoneProblem !== undefined && h(Notice, null, state.phoneProblem),
        state.phones.length > 0 && h('ul', { className: 'kdr-list' }, state.phones.map(phone => h('li', { key: phone.id, className: 'kdr-card' },
          h('div', { className: 'kdr-row' },
            h('div', { className: 'kdr-text' },
              h('div', { className: 'kdr-name' }, h('span', null, phone.name),
                phone.online && h('span', { className: 'kdr-state' }, h(StateDot, { state: 'done' }), h('span', null, t('online')))),
              h('p', { className: 'kdr-hint' }, t('phoneSince', { date: day.format(phone.pairedAt * 1000) }))),
            h(Button, { size: 'sm', variant: 'outline', 'aria-label': t('phoneRemoveTitle', { name: phone.name }), onClick: () => { setDialog(phone) } }, t('removeConfirm')))))),
        h('button', { type: 'button', className: 'kdr-add', onClick: () => { setDialog(true) } }, h(IconPlusOutlineRegular, { size: 14 }), t('addPhone')),
        dialog === true && h(PhoneDialog, { phones: state.phones, locale, request, copy, onClose: close, t }),
        dialog?.id !== undefined && h(Confirm, {
          title: t('phoneRemoveTitle', { name: dialog.name }), body: [t('phoneRemoveBody')],
          confirm: t('removeConfirm'), danger: true, request, action: 'forgetPhone', args: { phone: dialog.id }, onClose: close, t,
        }))
    }

    function PhoneDialog({ phones, locale, request, copy, onClose, t }) {
      const [invite, inviting] = useRequest(request, 'invitePhone')
      const [invitation, setInvitation] = useState()
      const [expired, setExpired] = useState(false)
      const [before] = useState(() => new Map(phones.map(phone => [phone.id, phone.pairedAt])))
      const added = phones.find(phone => before.get(phone.id) !== phone.pairedAt)
      const start = useCallback(async () => {
        setExpired(false)
        setInvitation(await invite({}))
      }, [invite])
      useEffect(() => {
        void start()
        // A code that nobody looks at should not work.
        return () => { request('uninvitePhone').catch(() => {}) }
      }, [start, request])
      useEffect(() => {
        if (invitation === undefined) return undefined
        const timer = setTimeout(() => { setExpired(true) }, Math.max(0, invitation.expiresAt * 1000 - Date.now()))
        return () => { clearTimeout(timer) }
      }, [invitation])
      const until = invitation === undefined ? '' : new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(invitation.expiresAt * 1000)
      return h(Modal, {
        open: true, onClose, title: t('addPhone'), closeLabel: t('close'), backdropBlur: false,
        footer: h(Button, { variant: added === undefined ? 'outline' : 'primary', 'data-modal-autofocus': '', onClick: onClose }, t(added === undefined ? 'cancel' : 'done')),
      }, h('div', { className: 'kdr-body' },
        added !== undefined && h('p', { className: 'kdr-state', role: 'status' }, h(StateDot, { state: 'done' }), h('span', null, t('phoneAdded', { name: added.name }))),
        added === undefined && h(Fragment, null,
          h('p', null, t('phoneScan')),
          h(Problem, { error: inviting.error }),
          invitation !== undefined && !expired && h(Fragment, null,
            invitation.picture !== undefined && h('img', { className: 'kdr-qr', src: invitation.picture, alt: t('phoneCode') }),
            h('div', { className: 'kdr-line' },
              h('p', { className: 'kdr-hint kdr-state', role: 'status' }, h(StateDot, { state: 'ongoing' }), h('span', null, t('phoneWaiting', { time: until }))),
              h(CopyButton, { text: invitation.code, label: t('phoneCopy'), copy, t }))),
          (expired || inviting.error !== undefined) && h('div', { className: 'kdr-line' },
            h('p', { className: 'kdr-hint' }, expired ? t('phoneExpired') : ''),
            h(Button, { size: 'sm', variant: 'outline', disabled: inviting.busy, onClick: () => { void start() } }, t('phoneAgain'))))))
    }

    const RemotePage = props => h('div', { className: 'kdr-panel' }, h(DevicesPage, { ...props, panel: true }))

    /**
     * A device that was away when it was removed keeps what it has. This is not
     * part of the settings: DSH closes them if the open session was on the device.
     */
    function UntoldDialog({ useUntold, useRemoteDevices, copy, onClose, t }) {
      const device = useUntold(value => value)
      const mark = useRemoteDevices(state => state.mark)
      if (device === null) return null
      const { name, keys } = device
      const command = `~/.local/bin/dsh-remote unpair ${mark}`
      return h(Modal, {
        open: true, onClose, title: t('untoldTitle', { name }), closeLabel: t('close'), backdropBlur: false, className: 'kdr-dialog',
        footer: h(Fragment, null, h(CopyButton, { text: command, copy, t }), h(Button, { variant: 'outline', onClick: onClose }, t('done'))),
      }, h('div', { className: 'kdr-body' }, h('p', null, t('untoldBody')),
        h('pre', { className: 'kdr-command', tabIndex: 0 }, h('code', null, command)),
        keys !== undefined && h('p', null, t('untoldKeys'))))
    }

    /** Whether a version is older than another one. */
    function isOlder(version, other) {
      const [left, right] = [version, other].map(text => text.split(/[.-]/).slice(0, 3).map(Number))
      const at = left.findIndex((part, index) => part !== right[index])
      return at !== -1 && left[at] < right[at]
    }

    /** DSH gives the focus back when a dialog closes, unless what had it is gone. */
    function keepFocus(ref) {
      setTimeout(() => { if (document.activeElement === document.body) ref.current?.focus() })
    }

    /** A device that is being set up over SSH, or could not be. */
    function VisitCard({ guest, request, onOpen, onGone, t }) {
      const [giveUp, state] = useRequest(request, 'giveUp')
      const { error, question, step } = guest
      const failed = error !== undefined
      const dismiss = async () => {
        await giveUp({ invitation: guest.invitation })
        onGone()
      }
      return h('li', { className: 'kdr-card' },
        h('div', { className: 'kdr-row' },
          h('div', { className: 'kdr-text' },
            h('div', { className: 'kdr-name' }, h('span', null, guest.name),
              h('span', { className: 'kdr-state' }, h(StateDot, { state: failed ? 'error' : question === undefined ? 'ongoing' : 'warning' }),
                h('span', null, failed ? t('sshFailed') : question === undefined ? step ?? t('sshConnecting') : t('sshWaits')))),
            h('p', { className: 'kdr-hint' }, error ?? guest.address)),
          failed && h(Button, { size: 'sm', variant: 'outline', disabled: state.busy, onClick: dismiss }, t('sshDismiss')),
          h(Button, { size: 'sm', variant: 'outline', onClick: onOpen }, t(failed ? 'sshAgain' : 'sshShow'))))
    }

    function trustText({ trusted, keys }) {
      if (trusted) return keys === 'stored' ? 'trustOn' : 'trustSoon'
      return keys === undefined ? 'trustOff' : 'trustLeft'
    }

    function DeviceCard({ device, state, locale, request, notify, onRemoved, t }) {
      const [dialog, setDialog] = useState()
      const [menu, setMenu] = useState(false)
      const more = useRef(null)
      const title = useId()
      const note = useId()
      const { name } = device
      const { computer } = state
      const [setTrust, trusting] = useRequest(request, 'trust')
      const close = useCallback(() => {
        setDialog(undefined)
        keepFocus(more)
      }, [])
      const act = (id) => {
        setMenu(false)
        if (id === 'restart') {
          request('restartHost', { device: device.id }).catch((error) => { notify(`${t('restartFailed', { name })}: ${error.message}`, false) })
        } else if (id === 'retry') {
          request('retry', { device: device.id }).catch((error) => { notify(error.message, false) })
        } else setDialog(id)
      }
      const time = new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })
      /** When the pass of a provider ends that the device has. 0 if it has none, nothing if the user did not agree to one. */
      const end = provider => device.passes?.[provider.id]
      /** Before 0.4.0 a device drops its passes. */
      const lends = provider => device.trusted
        ? !isOlder(device.version, '0.4.0') && (end(provider) > Date.now() || (end(provider) === 0 && device.keys !== 'stored'))
        : provider.lends
      /** What the device can do alone only for a while, or not at all, even with the keys. */
      const limits = [
        ['trustLent', provider => lends(provider) && !end(provider)],
        ['trustUntil', provider => lends(provider) && end(provider)],
        ['trustLocal', provider => provider.local],
        ['trustHosted', provider => provider.hosted && !lends(provider)],
      ].flatMap(([text, applies]) => {
        const names = state.providers.filter(provider => provider.shared && applies(provider))
          .map(provider => text === 'trustUntil' ? t('trustEnd', { provider: provider.name, time: time.format(end(provider)) }) : provider.name)
        return names.length === 0 ? [] : [t(text, { name, computer, providers: list(names, locale) })]
      })
      return h('li', { className: 'kdr-card', 'aria-labelledby': title },
        h('div', { className: 'kdr-row' },
          h(Tooltip, { label: t('icon'), side: 'top', portal: true, disabled: !device.linked },
            h('button', {
              type: 'button', className: 'kdr-icon', disabled: !device.linked, 'aria-label': t('changeIcon', { name }), onClick: () => { setDialog('icon') },
            }, h(DeviceGlyph, { device, size: 18 }))),
          h('div', { className: 'kdr-text' },
            h('div', { className: 'kdr-name' }, h('span', { id: title }, name),
              h('span', { className: 'kdr-state' }, h(StateDot, { state: stateDot(device) }), h('span', null, stateText(device, t)))),
            h('p', { className: 'kdr-hint' }, t('details', { system: SYSTEMS[device.platform] ?? device.platform, folder: device.folder }))),
          h(Button, {
            ref: more, size: 'sm', className: 'kdr-more', 'aria-label': t('actionsFor', { name }), 'aria-haspopup': 'menu', 'aria-expanded': menu,
            icon: h(IconEllipsisOutlineRegular, { size: 16 }), onClick: () => { setMenu(!menu) },
          }),
          h(Menu, {
            open: menu, anchor: null, anchorRef: more, portal: true, align: 'end', onClose: () => { setMenu(false) }, onSelect: act,
            items: [
              { id: 'rename', label: t('rename'), disabled: !device.linked },
              { id: 'icon', label: t('icon'), disabled: !device.linked },
              device.linked ? { id: 'restart', label: t('restart') } : { id: 'retry', label: t('reconnect') },
              { type: 'separator', id: 'danger' },
              { id: 'remove', label: t('remove'), danger: true },
            ],
          })),
        device.version !== state.version && h(Notice, null, t(
          !isOlder(device.version, state.version) ? 'updateHere' : device.updateProblem === undefined ? 'updateThere' : 'updateFailed',
          { name, there: device.version, here: state.version, reason: device.updateProblem })),
        device.dshVersion !== undefined && device.dshVersion !== state.dshVersion
          && h(Notice, null, t('harness', { name, there: device.dshVersion, here: state.dshVersion })),
        device.advice?.map(advice => h(Notice, { key: advice }, advice)),
        h('div', { className: 'kdr-setting' },
          h('div', { className: 'kdr-text' },
            h('span', { className: 'kdr-label' }, t('trust', { computer })),
            h('p', { id: note, className: 'kdr-hint' }, [t(trustText(device), { name, computer }), ...device.trusted ? limits : []].join(' ')),
            h(Problem, { error: trusting.error })),
          h(Switch, {
            checked: device.trusted, label: t('trust', { computer }), describedBy: note, disabled: trusting.busy,
            onChange: (next) => { if (next) setDialog('trust'); else void setTrust({ device: device.id, trusted: false }) },
          })),
        dialog === 'rename' && h(RenameDialog, { device, request, onClose: close, t }),
        dialog === 'icon' && h(IconDialog, { device, request, onClose: close, t }),
        dialog === 'remove' && h(Confirm, {
          title: t('removeTitle', { name }), body: [t(device.linked ? 'removeBody' : 'removeOffline', { name })],
          confirm: t('removeConfirm'), danger: true, request, action: 'forget', args: { device: device.id },
          onDone: (value) => { onRemoved(device, value) }, onClose: close, t,
        }),
        dialog === 'trust' && h(Confirm, {
          title: t('trustTitle', { name }), body: [t('trustBody', { name }), ...limits],
          confirm: t('trustConfirm'), request, action: 'trust', args: { device: device.id, trusted: true }, onClose: close, t,
        }))
    }

    function Confirm({ title, body, confirm, danger = false, request, action, args, onDone, onClose, t }) {
      const [run, state] = useRequest(request, action)
      const go = async () => {
        const value = await run(args)
        if (value === undefined) return
        onDone?.(value)
        onClose()
      }
      return h(Modal, {
        open: true, onClose, title, closeLabel: t('close'), backdropBlur: false,
        footer: h(Fragment, null,
          h(Button, { variant: 'outline', 'data-modal-autofocus': '', onClick: onClose }, t('cancel')),
          h(Button, { variant: 'primary', className: danger ? 'kdr-danger' : undefined, disabled: state.busy, onClick: go }, confirm)),
      }, h('div', { className: 'kdr-body' }, body.filter(text => text !== '').map(text => h('p', { key: text }, text)), h(Problem, { error: state.error })))
    }

    function RenameDialog({ device, request, onClose, t }) {
      const [name, setName] = useState(device.name)
      const [rename, state, forget] = useRequest(request, 'rename')
      const field = useId()
      const submit = async (event) => {
        event.preventDefault()
        if (await rename({ device: device.id, name }) !== undefined) onClose()
      }
      return h(Modal, {
        open: true, onClose, title: t('renameTitle', { name: device.name }), closeLabel: t('close'), backdropBlur: false,
        footer: h(Fragment, null,
          h(Button, { variant: 'outline', onClick: onClose }, t('cancel')),
          h(Button, { variant: 'primary', disabled: state.busy || name.trim() === '', onClick: submit }, t('save'))),
      }, h('form', { className: 'kdr-field', onSubmit: submit },
        h('label', { htmlFor: field }, t('name')),
        h(Input, { id: field, className: 'kdr-wide', value: name, 'data-modal-autofocus': '', autoComplete: 'off', spellCheck: false, maxLength: 40,
          onFocus: (event) => { event.target.select() },
          onChange: (event) => { setName(event.target.value); forget() } }),
        h(Problem, { error: state.error })))
    }

    /** Chooses at once: the icon changes everywhere while the picker is still open. */
    function useIcon(device, request) {
      const [save, state] = useRequest(request, 'setIcon')
      const [wanted, setWanted] = useState()
      const choose = async (icon) => {
        setWanted(icon)
        await save({ device: device.id, icon })
        setWanted(undefined)
      }
      return { value: wanted ?? symbolOf(device?.icon), choose, error: state.error }
    }

    function IconDialog({ device, request, onClose, t }) {
      const icon = useIcon(device, request)
      return h(Modal, {
        open: true, onClose, title: t('iconTitle', { name: device.name }), closeLabel: t('close'), backdropBlur: false,
        footer: h(Button, { variant: 'primary', onClick: onClose }, t('done')),
      }, h('p', { className: 'kdr-hint kdr-before' }, t('iconHint', { name: device.name })),
      h(IconPicker, { value: icon.value, onChange: icon.choose, t }), h(Problem, { error: icon.error }))
    }

    /** Sets a device up, and then asks for its icon. `visit`: one that is on its way already. */
    function AddDialog({ visit, useRemoteDevices, locale, request, copy, onClose, t }) {
      const devices = useRemoteDevices(state => state.devices)
      const guests = useRemoteDevices(state => state.guests)
      const computer = useRemoteDevices(state => state.computer)
      const [byCommand, setByCommand] = useState(false)
      const [invitation, follow] = useState(visit)
      const [paired, setPaired] = useState()
      const guest = guests.find(({ invitation: id }) => id === invitation)
      const added = paired ?? guest?.device
      const device = devices.find(({ id }) => id === added)
      const icon = useIcon(device, request)
      const isAdded = device !== undefined
      const box = useRef(null)
      useEffect(() => { if (isAdded) keepFocus(box) }, [isAdded])
      // One dialog for all steps, so it does not close and open in between.
      const frame = { open: true, onClose, closeLabel: t('close'), backdropBlur: false, className: 'kdr-dialog' }
      if (isAdded) {
        return h(Modal, { ...frame, title: t('addedTitle', { name: device.name }), footer: h(Button, { variant: 'primary', onClick: onClose }, t('done')) },
          h('div', { ref: box, tabIndex: -1, className: 'kdr-body' }, h('p', null, t('addedBody')),
            h(IconPicker, { value: icon.value, onChange: icon.choose, t }), h(Problem, { error: icon.error })))
      }
      const onSwitch = () => {
        follow(undefined)
        setByCommand(!byCommand)
      }
      return h(Modal, { ...frame, title: t('addTitle') },
        h(byCommand ? ByCommand : BySsh, { guest, computer, locale, request, copy, follow, onPaired: setPaired, onSwitch, t }))
    }

    /** This Mac goes there over SSH and does all of it. */
    function BySsh({ guest, computer, request, follow, onSwitch, t }) {
      const [address, setAddress] = useState(guest?.address ?? '')
      const [setUp, starting, forget] = useRequest(request, 'setUp')
      const [giveUp] = useRequest(request, 'giveUp')
      const field = useId()
      const failure = guest?.error
      const stop = () => {
        follow(undefined)
        void giveUp({ invitation: guest.invitation })
      }
      const start = async (event) => {
        event.preventDefault()
        if (guest !== undefined) stop()
        follow((await setUp({ address }))?.invitation)
      }
      // The one that had the keyboard goes with each step.
      const box = useRef(null)
      useEffect(() => { keepFocus(box) }, [guest?.invitation, guest?.question?.id, failure])
      if (guest !== undefined && failure === undefined) {
        const cancel = h(Button, { type: 'button', variant: 'outline', onClick: stop }, t('sshStop'))
        return h('div', { ref: box, tabIndex: -1, className: 'kdr-body' },
          h('p', null, t('sshGoing', { name: guest.name })),
          h('p', { className: 'kdr-hint kdr-state', role: 'status' }, h(StateDot, { state: 'ongoing' }), h('span', null, guest.step ?? t('sshConnecting'))),
          guest.question === undefined ? h('div', { className: 'kdr-foot' }, cancel) : h(Question, { key: guest.question.id, guest, request, cancel, t }))
      }
      return h('form', { ref: box, tabIndex: -1, className: 'kdr-body', onSubmit: start },
        h('p', null, t('sshBody', { computer })),
        h('div', { className: 'kdr-field' },
          h('label', { htmlFor: field }, t('sshAddress')),
          h(Input, { id: field, className: 'kdr-wide', value: address, placeholder: 'name@192.168.1.20', 'data-modal-autofocus': '', autoComplete: 'off', autoCapitalize: 'off', spellCheck: false,
            onChange: (event) => { setAddress(event.target.value); forget() } }),
          h('p', { className: 'kdr-hint' }, t('sshHint')),
          h(Problem, { error: starting.error ?? (failure === undefined ? undefined : { message: failure }) })),
        h('div', { className: 'kdr-foot' },
          h(Button, { variant: 'outline', onClick: onSwitch }, t('byCommand')),
          h(Button, { type: 'submit', variant: 'primary', disabled: starting.busy || address.trim() === '' }, t(failure === undefined ? 'sshSetUp' : 'sshAgain'))))
    }

    /** What ssh asks: whether to trust a new device, or for a password. */
    function Question({ guest, request, cancel, t }) {
      const { id, text, confirm } = guest.question
      // There are others that only want a yes, for example about a key in the agent.
      const isNew = text.includes('authenticity of host')
      const [answer, setAnswer] = useState('')
      const [reply, state] = useRequest(request, 'reply')
      const field = useId()
      const send = (event) => {
        event.preventDefault()
        void reply({ invitation: guest.invitation, question: id, text: confirm ? 'yes' : answer })
      }
      return h('form', { className: 'kdr-field', onSubmit: send },
        confirm
          ? h('div', { className: 'kdr-field', role: 'alert' }, isNew && h('p', null, t('sshTrust')), h('pre', { className: 'kdr-command kdr-asked', tabIndex: 0 }, text))
          : h(Fragment, null, h('label', { htmlFor: field }, text),
              h(Input, { id: field, className: 'kdr-wide', type: 'password', value: answer, autoFocus: true, autoComplete: 'off', onChange: (event) => { setAnswer(event.target.value) } }),
              h('p', { className: 'kdr-hint' }, t('sshSecret'))),
        h(Problem, { error: state.error }),
        h('div', { className: 'kdr-foot' }, cancel, h(Button, { type: 'submit', variant: 'primary', disabled: state.busy }, t(isNew ? 'sshTrustConfirm' : 'sshContinue'))))
    }

    /** Waits for the device that follows its command, or gets its code. */
    function ByCommand({ guest, computer, locale, request, copy, follow, onPaired, onSwitch, t }) {
      const [invite, inviting] = useRequest(request, 'invite')
      const [pair, pairing, forget] = useRequest(request, 'pair')
      const [invitation, setInvitation] = useState()
      const [ended, setEnded] = useState()
      const [code, setCode] = useState('')
      const field = useId()
      // Without `again`, a command that nobody used yet is shown once more.
      const start = useCallback(async (again) => {
        const made = await invite({ again })
        setInvitation(made)
        follow(made?.invitation)
      }, [invite, follow])
      useEffect(() => { void start(false) }, [start])
      const followed = guest !== undefined
      useEffect(() => {
        if (invitation === undefined) return undefined
        const end = () => { setEnded(invitation) }
        // Once a device follows it, the command works until that device is done, or gave up.
        if (followed) return end
        const timer = setTimeout(end, Math.max(0, invitation.expiresAt * 1000 - Date.now()))
        return () => { clearTimeout(timer) }
      }, [invitation, followed])
      const expired = invitation !== undefined && ended === invitation
      const connect = async (event) => {
        event.preventDefault()
        const made = await pair({ code })
        if (made !== undefined) onPaired(made.device)
      }
      const until = invitation === undefined ? '' : new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(invitation.expiresAt * 1000)
      return h('div', { className: 'kdr-body' },
        h('p', null, t('addCommand', { computer })),
        h(Problem, { error: inviting.error }),
        invitation === undefined && inviting.busy && h('p', { className: 'kdr-hint', role: 'status' }, t('addPreparing')),
        invitation !== undefined && !expired && h(Fragment, null,
          h('pre', { className: 'kdr-command', tabIndex: 0 }, h('code', null, invitation.command)),
          h('div', { className: 'kdr-line' },
            h('p', { className: 'kdr-hint kdr-state', role: 'status' }, h(StateDot, { state: 'ongoing' }),
              h('span', null, followed ? t('addFollowed', { name: guest.name }) : t('addWaiting', { time: until }))),
            h(CopyButton, { text: invitation.command, copy, t }))),
        (expired || inviting.error !== undefined) && h('div', { className: 'kdr-line' },
          h('p', { className: 'kdr-hint' }, expired ? t('addExpired') : ''),
          h(Button, { size: 'sm', variant: 'outline', disabled: inviting.busy, onClick: () => { void start(true) } }, t('addAgain'))),
        h('form', { className: 'kdr-field kdr-code', onSubmit: connect },
          h('label', { htmlFor: field, className: 'kdr-hint' }, t('addCode')),
          h('div', { className: 'kdr-line' },
            h(Input, { id: field, className: 'kdr-wide', value: code, placeholder: t('code'), autoComplete: 'off', spellCheck: false,
              onChange: (event) => { setCode(event.target.value); forget() } }),
            h(Button, { type: 'submit', variant: 'outline', className: 'kdr-connect', disabled: pairing.busy || code.trim() === '' }, t('connect'))),
          h(Problem, { error: pairing.error })),
        h('div', { className: 'kdr-foot' }, h(Button, { variant: 'outline', onClick: onSwitch }, t('bySsh'))))
    }

    function CopyButton({ text, copy, t, label = t('copy') }) {
      const [result, setResult] = useState()
      useEffect(() => {
        if (result !== 'copied') return undefined
        const timer = setTimeout(() => { setResult(undefined) }, COPIED_MS)
        return () => { clearTimeout(timer) }
      }, [result])
      const run = () => { copy(text).then(() => { setResult('copied') }, () => { setResult('copyFailed') }) }
      return h(Tooltip, { label: t('copyFailed'), disabled: result !== 'copyFailed', portal: true, side: 'top' },
        h(Button, {
          size: 'sm', variant: 'primary', className: 'kdr-copy', onClick: run,
          icon: h(result === 'copied' ? IconCheckOutlineRegular : IconCopyOutlineRegular, { size: 14 }),
        }, result === 'copied' ? t('copied') : label))
    }

    // ---- Wiring ----

    /** What the Host half says, with the lookups the sidebar needs for every row. */
    function indexed(state) {
      const devices = state.devices.map((device) => {
        const inHome = device.projectsRoot === device.home || device.projectsRoot.startsWith(`${device.home}/`)
        return { ...device, folder: inHome ? `~${device.projectsRoot.slice(device.home.length)}` : device.projectsRoot }
      })
      const by = ids => new Map(devices.flatMap(device => device[ids].map(id => [id, device])))
      return { ...state, known: true, devices, bySession: by('sessionIds'), byWorkspace: by('workspaceIds') }
    }

    const UNKNOWN = { known: false, computer: '', mark: '', version: '', dshVersion: '', problem: undefined, providers: [], guests: [], devices: [], phones: [], bySession: new Map(), byWorkspace: new Map() }

    // ---- Around DSH's own page ----

    function isLoopback(address) {
      const { hostname, protocol } = new URL(address)
      return /^https?:$/.test(protocol) && (/^(.+\.)?localhost$|^127(\.\d+){3}$/.test(hostname) || hostname === '[::1]' || hostname === '0.0.0.0')
    }

    /**
     * DSH's desktop app attaches a file as its path on this Mac, which means
     * nothing to a session on a device. A copy of the file has no path, so DSH
     * uploads it, as it does in a browser.
     */
    function attachCopies(deviceAt, refuse) {
      const paths = window.__DSH_HOST_PATHS__
      if (paths === undefined) return undefined
      const ours = new WeakSet()
      const hasPath = files => [...files].some(file => paths.pathFor(file) !== '')
      const copied = (files) => {
        const transfer = new DataTransfer()
        for (const file of files) transfer.items.add(new File([file], file.name, { type: file.type, lastModified: file.lastModified }))
        return transfer
      }
      const hasFolder = transfer => [...transfer.items].some(item => item.kind === 'file' && item.webkitGetAsEntry()?.isDirectory === true)
      const send = (target, event) => {
        ours.add(event)
        target.dispatchEvent(event)
      }
      const cards = () => [...document.querySelectorAll('[data-composer-card]')]
      let lastCard
      const focus = ({ target }) => { if (target instanceof Element) lastCard = target.closest('[data-composer-card]') ?? lastCard }

      const choose = ({ target }) => {
        if (!(target instanceof HTMLInputElement) || target.type !== 'file' || target.closest('[data-composer-card]') === null) return
        if (deviceAt(target) !== undefined && hasPath(target.files)) target.files = copied(target.files).files
      }
      // Reached by what nothing inside the page has taken, right before DSH's own listener.
      const drop = (event) => {
        const { dataTransfer, clientX, clientY } = event
        if (dataTransfer === null || !dataTransfer.types.includes('Files') || dataTransfer.types.includes(FILE_DRAG)) return
        if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return
        // DSH hands the file to every open session. The one it was dropped on decides how.
        const over = event.target instanceof Element && event.target.closest('[data-conversation-session]') !== null
        const device = over ? deviceAt(event.target) : cards().map(deviceAt).find(found => found !== undefined)
        if (device === undefined || !hasPath(dataTransfer.files)) return
        event.preventDefault()
        event.stopPropagation()
        const init = { bubbles: true, cancelable: true, clientX, clientY }
        if (hasFolder(dataTransfer)) {
          refuse('noFolder', device)
          send(window, new DragEvent('dragend', init))
        } else send(document, new DragEvent('drop', { ...init, dataTransfer: copied(dataTransfer.files) }))
      }
      const paste = (event) => {
        const { clipboardData, target } = event
        if (ours.has(event) || clipboardData === null || !(target instanceof Element) || !hasPath(clipboardData.files)) return
        const card = target.closest('[data-composer-card]')
        // Any other field keeps what is pasted into it.
        if (card === null && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null) return
        // Outside of every field, DSH pastes into the session that was written in last.
        const device = deviceAt(card ?? (lastCard?.isConnected ? lastCard : cards()[0]))
        if (device === undefined) return
        event.preventDefault()
        event.stopImmediatePropagation()
        if (hasFolder(clipboardData)) { refuse('noFolder', device); return }
        const transfer = copied(clipboardData.files)
        for (const type of clipboardData.types) if (type !== 'Files') transfer.setData(type, clipboardData.getData(type))
        send(target, new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: transfer }))
      }
      const page = document.documentElement
      window.addEventListener('change', choose, true)
      window.addEventListener('focusin', focus, true)
      window.addEventListener('paste', paste, true)
      page.addEventListener('drop', drop)
      return () => {
        window.removeEventListener('change', choose, true)
        window.removeEventListener('focusin', focus, true)
        window.removeEventListener('paste', paste, true)
        page.removeEventListener('drop', drop)
      }
    }

    /**
     * DSH starts with a new session in the workspace used last. While that one
     * is on a device that is away, DSH would only show an empty window.
     */
    function startHere({ layout, sessions, uiWorkspace, workspaces }, store) {
      let timer
      const settle = () => {
        const { phase, items } = workspaces.list.getSnapshot()
        const known = sessions.list.getSnapshot()
        const { known: ready, byWorkspace } = store.getSnapshot()
        if (timer !== undefined || !ready || phase !== 'ready' || known.phase !== 'ready') return
        timer = setTimeout(() => {
          if (layout.panelInfo.getSnapshot().activePanelId !== null || document.querySelector('[data-conversation-session]') !== null) return
          const lastUse = item => Math.max(...item.sessionIds.map(id => known.byId[id]?.updatedAt ?? 0), Date.parse(item.createdAt) || 0)
          const [last, ...others] = [...items].sort((left, right) => lastUse(right) - lastUse(left))
          const here = others.find(item => !byWorkspace.has(item.workspaceId))
          if (here === undefined || byWorkspace.get(last.workspaceId)?.online !== false) return
          uiWorkspace.openWorkspace(here.workspaceId).catch(() => {})
        }, START_MS)
      }
      const stops = [workspaces.list, sessions.list, store].map(source => source.subscribe(settle))
      settle()
      return () => {
        clearTimeout(timer)
        for (const stop of stops) stop()
      }
    }

    // ---- Wiring of the page ----

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, 'en', en), 'dsh-remote: texts')
      const t = ctx.locale.bind(NS)
      const store = createSnapshotStore(UNKNOWN)
      const announcement = createSnapshotStore(null)
      let said = 0
      /** `instead`: DSH reports the same thing with less in it. */
      const announce = (text, instead = false) => { announcement.set({ text, instead, id: ++said }) }
      /** The device that has the session around an element, if any. */
      const deviceAt = element => store.getSnapshot().bySession.get(element?.closest('[data-conversation-session]')?.dataset.conversationSession)

      const request = async (action, args, signal) => {
        const result = await ctx.connection.rpc.call(CHANNEL, action, args, signal)
        if (result.ok) return result.value
        throw Object.assign(new Error(result.error.message), { code: result.error.code, details: result.error.details })
      }

      ctx.effect(() => {
        const life = new AbortController()
        let news = 0
        const accept = (state) => { news++; store.set(indexed(state)) }
        const ask = async () => {
          while (!life.signal.aborted) {
            const asked = news
            try {
              const state = await request('state', {}, life.signal)
              // An event that came in between is newer than this answer.
              if (news === asked && !life.signal.aborted) accept(state)
              return
            } catch {
              await new Promise((resolve) => { setTimeout(resolve, RETRY_MS) })
            }
          }
        }
        const stops = [
          ctx.remote.$on('dshRemote/state', accept),
          ctx.remote.$on('dshRemote/elsewhere', ({ device }) => {
            const name = store.getSnapshot().devices.find(({ id }) => id === device)?.name
            if (name !== undefined) announce(t('elsewhere', { name }), true)
          }),
          ctx.remote.$on('dshRemote/notice', ({ text }) => { announce(text) }),
          ctx.on('connection/reset', () => { void ask() }),
        ]
        void ask()
        return () => {
          life.abort()
          for (const stop of stops) stop()
        }
      }, 'dsh-remote: devices')

      // Streams this window opened before the Host half was there know nothing of
      // devices, for example when the plugin was just enabled. New ones do.
      ctx.effect(() => {
        const { generation } = ctx.connection
        const life = new AbortController()
        let heard = 0
        let reconnects = 0
        const check = async () => {
          const current = generation.getSnapshot()
          const same = () => !life.signal.aborted && generation.getSnapshot() === current
          while (current !== undefined && same() && reconnects < RECONNECTS) {
            const before = heard
            let asked = true
            try {
              await request('echo', {}, life.signal)
            } catch ({ code }) {
              // This version of DSH is not supported, or devices are not for this window.
              if (code === 'dshRemote/unknown-action' || code === 'dshRemote/forbidden') return
              asked = false
            }
            await new Promise((resolve) => { setTimeout(resolve, ECHO_MS) })
            if (heard !== before) return
            if (asked && same()) {
              reconnects++
              ctx.connection.reconnect()
            }
          }
        }
        const stops = [
          ctx.remote.$on('dshRemote/echo', () => { heard++ }),
          generation.subscribe(() => { void check() }),
        ]
        void check()
        return () => {
          life.abort()
          for (const stop of stops) stop()
        }
      }, 'dsh-remote: streams of this window')

      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.plugin = '@kozu/dsh-remote'
        style.dataset.path = 'projects'
        document.head.append(style)
        const paint = () => {
          const text = projectStyles(store.getSnapshot().devices)
          if (style.textContent !== text) style.textContent = text
        }
        const stop = store.subscribe(paint)
        paint()
        return () => { stop(); style.remove() }
      }, 'dsh-remote: icons of projects')

      // Writing to a thread that cannot hear it would only fail after pressing Enter.
      ctx.inject(['conversation'], (inner) => {
        const { blocks } = inner.conversation
        inner.effect(() => {
          const blocked = new Set()
          const update = () => {
            const { bySession } = store.getSnapshot()
            for (const id of new Set([...blocked, ...bySession.keys()])) {
              const device = bySession.get(id)
              if (device !== undefined && !device.online) {
                blocks.set(id, { reason: absence(device, t) })
                blocked.add(id)
              } else if (blocked.delete(id)) blocks.set(id, undefined)
            }
          }
          const stop = store.subscribe(update)
          update()
          return () => {
            stop()
            for (const id of blocked) blocks.set(id, undefined)
          }
        }, 'dsh-remote: threads that are away')
      })

      ctx.effect(() => attachCopies(deviceAt, (key, device) => { announce(t(key, { name: device.name })) }), 'dsh-remote: attached files')

      // An address of a device's own is one of this Mac here, or nothing.
      ctx.effect(() => {
        const click = (event) => {
          const link = event.target instanceof Element ? event.target.closest('a[href]') : null
          const device = link !== null && isLoopback(link.href) ? deviceAt(link) : undefined
          if (device === undefined || event.button === 2) return
          event.preventDefault()
          event.stopImmediatePropagation()
          announce(t('loopback', { name: device.name }))
        }
        for (const type of ['click', 'auxclick']) window.addEventListener(type, click, true)
        return () => { for (const type of ['click', 'auxclick']) window.removeEventListener(type, click, true) }
      }, 'dsh-remote: addresses of devices')

      ctx.inject(['layout', 'uiWorkspace', 'workspaces'], (inner) => {
        inner.effect(() => startHere(inner, store), 'dsh-remote: start without a device')
      })

      const hooks = { remoteDevices: store }
      const copy = text => navigator.clipboard.writeText(text)
      const notify = (text, success) => { ctx.contextMenus.notify(text, success) }
      const untold = createSnapshotStore(null)
      const onRemoved = (device, { told }) => {
        if (!told) untold.set(device)
        // DSH would keep showing its session, with an id for a name.
        const shown = document.querySelector('[data-conversation-session]')?.dataset.conversationSession
        if (device.sessionIds.includes(shown)) ctx.get('uiWorkspace')?.startSession()
      }
      const add = (name, options, component) => {
        ctx.slots.inject(name, () => ctx.slots.register({ name, locale: NS, inject: () => ({ hooks }), ...options }, component))
      }
      add('shell.overlay', { id: 'dsh-remote.announcement', inject: () => ({ hooks: { announcement }, dismiss: () => { announcement.set(null) } }) }, Announcement)
      add('shell.overlay', { id: 'dsh-remote.untold', inject: () => ({ hooks: { ...hooks, untold }, copy, onClose: () => { untold.set(null) } }) }, UntoldDialog)
      add('sidebar.session.row.trailing', { id: 'dsh-remote.device', order: 5 }, ThreadMark)
      add('sidebar.session.row.hover', { id: 'dsh-remote.device', order: 5 }, ThreadHover)
      add('conversation.hero.options', { id: 'dsh-remote.device', order: -10 }, HeroPlace)
      add('conversation.session.panel.environment.row', { id: 'dsh-remote.device', order: 5 }, EnvironmentRow)
      for (const hole of ['sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow', 'workspace.picker.directoryFlow']) {
        add(hole, { priority: -10, inject: () => ({ hooks, request }) }, NewProject)
      }
      const manage = () => ({ hooks: { ...hooks, locale: ctx.locale }, request, copy, notify, onRemoved })
      add('main', { key: PANEL, inject: manage }, RemotePage)
      add('sidebar.panellist', { id: PANEL, order: 30, label: () => t('panel') }, ({ size }) => h(Glyph, { symbol: DEFAULT_ICON, size }))
      add('settings.section', { id: 'dsh-remote', order: 25, label: () => t('nav'), inject: manage }, DevicesPage)
      add('settings.section.icon', { id: 'dsh-remote' }, () => h(Glyph, { symbol: 'dsw-icon-followsystem-outline-medium', size: 16 }))
      ctx.effect(() => ctx.contextMenus.register({
        id: 'dsh-remote.device', target: 'workspace', order: 50,
        observe: () => [store, ctx.locale],
        resolve: ({ workspaceId }) => {
          const device = store.getSnapshot().byWorkspace.get(workspaceId)
          return device === undefined ? [] : [{
            id: 'dsh-remote.place', label: placeOf(device, t), disabled: true,
            icon: { key: 'dsh-remote.device', src: symbolOf(device.icon) },
          }]
        },
      }), 'dsh-remote: place of a project')
      add('contextMenu.icon', { key: 'dsh-remote.device' }, ({ icon }) => h(Glyph, { symbol: symbolOf({ name: icon.src }), size: 16 }))
    }

    return { name: 'dsh-remote-client', inject: ['connection', 'contextMenus', 'locale', 'remote', 'sessions', 'slots'], apply }
  },
  meta: () => ({ stylesheets: { 'client.css': { text: () => `
.kdr-mark { display: inline-flex; flex: none; align-items: center; height: 20px; color: var(--dsw-alias-label-tertiary); }
.kdr-mark[data-away] { opacity: .45; }
.kdr-hover { display: flex; align-items: center; gap: 6px; font-size: 12px; line-height: 16px; color: var(--dsw-alias-hovercard-label-secondary); }
.kdr-hover svg { flex: none; }
.kdr-hero { box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px; max-width: 200px; height: 28px; padding: 0 8px; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
.kdr-hero svg { flex: none; }
.kdr-hero > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kdr-place { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kdr-place > span { color: var(--dsw-alias-label-tertiary); }
.kdr-place > span::before { padding: 0 4px; content: '·' / ''; }
/* DSH's plugin for SSH hosts would say that commands run on this computer. */
[data-session-panel-section]:has([data-kdr-device]) [data-session-panel-exec-host] { display: none; }

body:has(.kdr-said) > [role="alert"]:not(:has(.kdr-said)) { margin-top: calc(var(--kdr-said, 0px) + 12px); }
body:has(.kdr-said[data-instead]) > [role="alert"]:not(:has(.kdr-said)) { display: none; }

.kdr-page { display: flex; flex-direction: column; gap: 16px; width: 100%; max-width: 720px; min-width: 0; color: var(--dsw-alias-label-primary); }
.kdr-page p, .kdr-page h1, .kdr-page h3, .kdr-body p, .kdr-field p, .kdr-before { margin: 0; }
.kdr-head { display: flex; flex-direction: column; gap: 6px; }
.kdr-head h3 { font-size: 16px; line-height: 24px; font-weight: 500; }
/* The frame of DSH's own pages, see its Plugins page. */
.kdr-panel { --kdr-inset: clamp(24px, 4vw, 48px); --dsh-scrollbar-width: 9px; --dsh-scrollbar-thumb-border: 2px; height: 100%; overflow: auto; scrollbar-gutter: stable; background: var(--dsw-alias-bg-base); }
.kdr-panel > .kdr-page { box-sizing: border-box; max-width: calc(960px + 2 * var(--kdr-inset)); margin: 0 auto; padding: 0 var(--kdr-inset) 48px; }
.kdr-panel .kdr-head { padding-top: 28px; }
[data-platform="darwin"] .kdr-panel .kdr-head { padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px)); }
.kdr-head h1 { font-size: 20px; line-height: 28px; font-weight: 500; }
.kdr-head h1, .kdr-head h3 { outline: none; }
@media (max-width: 767px) { .kdr-panel { --kdr-inset: 20px; } }
.kdr-intro { font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary); }
.kdr-hint { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.kdr-before { margin-bottom: 12px; }
.kdr-list { display: flex; flex-direction: column; gap: 12px; margin: 0; padding: 0; list-style: none; }
.kdr-card { box-sizing: border-box; display: flex; flex-direction: column; gap: 14px; min-width: 0; padding: 14px 16px; border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-settings-card-fill); }
.kdr-add { box-sizing: border-box; display: flex; align-items: center; justify-content: center; gap: 6px; width: 100%; height: 44px; padding: 0 14px; border: 1px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-xl); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; cursor: pointer; }
.kdr-row, .kdr-setting { display: flex; align-items: center; gap: 12px; min-width: 0; }
.kdr-setting { padding-top: 14px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.kdr-text { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.kdr-name { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; font-size: 14px; line-height: 22px; font-weight: 500; overflow-wrap: anywhere; }
.kdr-state { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 18px; font-weight: 400; color: var(--dsw-alias-label-tertiary); }
.kdr-label { font-size: 13px; line-height: 20px; }
.kdr-icon { box-sizing: border-box; display: inline-flex; flex: none; align-items: center; justify-content: center; width: 36px; height: 36px; padding: 0; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.kdr-icon:disabled { cursor: default; opacity: .6; }
.kdr-more { flex: none; width: 28px; padding: 0; color: var(--dsw-alias-label-secondary); }
.kdr-notice { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-state-warn-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.kdr-notice-icon { display: inline-flex; flex: none; margin-top: 1px; color: var(--dsw-alias-state-warn-primary); }
.kdr-problem { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.kdr-danger { background: var(--dsw-alias-state-error-primary); }
.kdr-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 88%, black); }

.kdr-body { display: flex; flex-direction: column; gap: 12px; margin: 0; outline: none; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary); }
.kdr-dialog { width: min(480px, 100%); }
.kdr-qr { align-self: center; box-sizing: border-box; width: 240px; padding: 14px; border-radius: var(--dsw-radius-md); background: #fff; image-rendering: pixelated; }
.kdr-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.kdr-field { display: flex; flex-direction: column; gap: 6px; margin: 0; }
.kdr-field > label:not(.kdr-hint) { font-size: 13px; line-height: 20px; }
.kdr-options + .kdr-field { margin-top: 16px; }
.kdr-code { margin-top: 4px; padding-top: 16px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.kdr-wide { box-sizing: border-box; width: 100%; }
.kdr-line { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.kdr-copy, .kdr-connect { flex: none; }
.kdr-connect { height: 32px; }
.kdr-command { box-sizing: border-box; max-height: 96px; margin: 0; padding: 10px 12px; overflow: auto; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); font-family: var(--ds-font-family-code, ui-monospace, Menlo, monospace); font-size: 11px; line-height: 17px; white-space: pre-wrap; word-break: break-all; user-select: all; }
.kdr-asked { max-height: 180px; word-break: normal; overflow-wrap: anywhere; user-select: text; }
.kdr-options { display: flex; flex-direction: column; gap: 2px; max-height: min(320px, 40vh); margin: 0 -8px; padding: 1px; overflow-y: auto; }
.kdr-option { display: flex; flex: none; align-items: center; gap: 10px; width: 100%; padding: 8px; border: none; border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 20px; text-align: left; cursor: pointer; }
.kdr-option > svg { flex: none; color: var(--dsw-alias-label-secondary); }
.kdr-option[aria-checked="true"] { background: var(--dsw-alias-interactive-bg-active); }
.kdr-option[data-away] > svg, .kdr-option[data-away] .kdr-option-text > :first-child { opacity: .5; }
.kdr-option-text { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.kdr-picker { display: flex; flex-direction: column; gap: 10px; }
.kdr-grid { display: grid; grid-template-columns: repeat(auto-fill, 36px); justify-content: space-between; gap: 4px; max-height: 244px; margin: 0 -6px; padding: 2px 6px; overflow-y: auto; }
.kdr-cell { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; padding: 0; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.kdr-cell[aria-pressed="true"] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-state-business-primary); }
.kdr-none { padding: 24px 0; text-align: center; }
.kdr-add:focus-visible, .kdr-icon:focus-visible, .kdr-option:focus-visible, .kdr-cell:focus-visible, .kdr-command:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -1px; }
@media (hover: hover) {
  .kdr-add:hover, .kdr-icon:hover:not(:disabled), .kdr-option:hover:not(:disabled):not([aria-checked="true"]), .kdr-cell:hover:not([aria-pressed="true"]) { background: var(--dsw-alias-interactive-bg-hover); }
}
` } } }),
})

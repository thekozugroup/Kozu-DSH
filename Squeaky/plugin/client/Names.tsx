/** Names of the user's own that never belong in Git. */
import { useId, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { sentences } from './format.ts'
import { Group, Question, Row, type Shared } from './parts.tsx'

export function Names({ say, settings: { ownNames }, writable, change }: Shared) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const id = useId()
  const save = () => {
    const names = [...new Set(text.split('\n').map(name => name.trim().replace(/\/$/, '')).filter(Boolean))]
    const bad = names.find(name => name.includes('/'))
    if (bad !== undefined) return setProblem(say('namesBad', { name: bad }))
    const all = names.find(name => /^[*?.]*$/.test(name))
    if (all !== undefined) return setProblem(say('namesAll', { name: all }))
    void change('ownNames', names).then((saved) => {
      if (saved) setOpen(false)
      else setProblem(say('notSaved'))
    })
  }
  return (
    <Group title={say('privateTitle')}>
      <div className="ksq-card">
        <Row title={say('privateNames')} hint={sentences(say('privateHint'), ownNames.length > 0 && say.count('privateHint', ownNames.length))}>
          <Button variant="outline" size="sm" disabled={!writable} onClick={() => { setText(ownNames.join('\n')); setProblem(null); setOpen(true) }}>{say('editNames')}</Button>
        </Row>
      </div>
      {open && (
        <Question say={say} title={say('namesTitle')} confirm={say('save')} onConfirm={save} onClose={() => { setOpen(false) }}>
          <p id={`${id}-text`}>{say('namesText')}</p>
          <textarea className="ksq-input" rows={6} data-modal-autofocus aria-label={say('namesLabel')} aria-describedby={`${id}-text`} aria-invalid={problem !== null || undefined}
            autoComplete="off" autoCapitalize="off" spellCheck={false} value={text} onChange={(event) => { setText(event.target.value); setProblem(null) }} />
          {problem !== null && <p className="ksq-error" role="alert">{problem}</p>}
        </Question>
      )}
    </Group>
  )
}

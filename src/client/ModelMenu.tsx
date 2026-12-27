import { Component, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientStatus } from './controller.js'

type ModelProps = {
  label: string
  models: ClientStatus['models']
  model: ClientStatus['models'][number]
  onSelect: (id: string) => void
}

type OptionsProps = ModelProps & { close: () => void }

type FocusedRow = { id: string; index: number }

// Snapshot before React removes a focused button: after the DOM update, body
// alone cannot tell us whether focus was inside the menu in the first place.
class ModelOptions extends Component<OptionsProps, {}, FocusedRow | null> {
  private rows: (HTMLButtonElement | null)[] = []

  private get selectedRow() {
    return this.rows.find(row => row?.value === this.props.model.id)
  }

  componentDidMount() {
    // Focus on opening only. A new selected button may also mount during a refresh.
    this.selectedRow?.focus()
  }

  getSnapshotBeforeUpdate(prev: OptionsProps) {
    if (prev.models === this.props.models) return null
    const active = this.rows[0]?.ownerDocument.activeElement
    if (!active) return null
    const index = this.rows.findIndex(row => row === active)
    return index < 0 ? null : { id: prev.models[index].id, index }
  }

  componentDidUpdate(_prev: OptionsProps, _state: {}, focused?: FocusedRow | null) {
    if (!focused) return
    const index = this.rows.findIndex(row => row?.value === focused.id)
    const target = this.rows[index] ?? this.selectedRow
    if (!target) return
    const { activeElement, body } = target.ownerDocument
    if (activeElement === body) target.focus()
    else if (activeElement === target && index !== focused.index) target.scrollIntoView({ block: 'nearest' })
  }

  private navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.key === 'Tab') {
      // DSH normally commits on Tab. Resume native traversal at the trigger instead.
      event.stopPropagation()
      this.props.close()
      return
    }
    const count = this.props.models.length
    let next: number
    switch (event.key) {
      case 'ArrowDown': next = (index + 1) % count; break
      case 'ArrowUp': next = (index + count - 1) % count; break
      case 'Home': next = 0; break
      case 'End': next = count - 1; break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    this.rows[next]?.focus()
  }

  render() {
    const { label, models, model, onSelect, close } = this.props
    return <div role="group" className="siwc-model-options" aria-label={label}>
      {models.map(({ id, name }, index) => {
        const selected = id === model.id
        return <Button key={id} ref={node => { this.rows[index] = node }} type="button" variant="ghost" size="sm"
          role="menuitemradio" aria-checked={selected} aria-label={name} value={id} tabIndex={-1}
          onKeyDown={event => this.navigate(event, index)} onClick={() => {
            if (!selected) onSelect(id)
            close()
          }}>
          <span className="siwc-model-name" title={name}>{name}</span>
          {selected && <IconCheckOutlineRegular size={14} aria-hidden />}
        </Button>
      })}
    </div>
  }
}

export function ModelMenu({ label, models, model, disabled, onSelect }: ModelProps & { disabled: boolean }) {
  const [open, setOpen] = useState(false)
  const expanded = open && !disabled
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  function close() {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }

  const anchor = <Button ref={trigger} type="button" id="dsh-siwc-model" className="siwc-model" size="sm" variant="outline"
    aria-label={`${label}: ${model.name}`} aria-haspopup="menu" aria-expanded={expanded}
    value={model.id} disabled={disabled} onClick={() => setOpen(!open)}
    onKeyDown={event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(true)
      }
    }}>
    <span className="siwc-model-name" title={model.name}>{model.name}</span>
    <IconChevronDownOutlineRegular size={16} className="siwc-model-chevron" aria-hidden />
  </Button>

  return <Menu className="siwc-model-field" anchor={anchor} portal minWidthFromAnchor autoFocus={false}
    open={expanded} onClose={() => setOpen(false)}>
    {expanded && <ModelOptions label={label} models={models} model={model} onSelect={onSelect} close={close} />}
  </Menu>
}

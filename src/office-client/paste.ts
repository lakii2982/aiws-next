// DSH Desktop converts disk-backed File objects to @path chips. A browser File
// backed by the same bytes follows DSH's normal session-scoped upload pipeline.
export function installOfficePaste(doc: Document, isOffice: (session: string) => boolean, pathFor: (file: File) => string) {
  const cardSelector = '[data-composer-card]'
  const editable = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])'
  let lastCard: Element | null = doc.activeElement?.closest(cardSelector) ?? null
  function focus(event: FocusEvent) {
    if (event.target instanceof Element) lastCard = event.target.closest(cardSelector) ?? lastCard
  }

  function paste(event: ClipboardEvent) {
    const transfer = event.clipboardData
    if (event.defaultPrevented || !transfer?.files.length) return
    const target = event.composedPath().find((item): item is Element => item instanceof Element)
    if (!target) return
    let card = target.closest(cardSelector)
    if (target.closest(editable) && !target.closest('[data-composer-input]')) return
    if (!card) {
      // A background paste is routed by DSH to the last focused eligible
      // composer or to the main one. Let DSH enforce its normal modal gates.
      const foreground = [...doc.querySelectorAll('[aria-modal="true"],dialog[open],[role="menu"]')].at(-1)
      const eligible = [...doc.querySelectorAll(cardSelector)].filter(item =>
        !item.closest('[hidden],[inert]') && (!foreground || foreground.contains(item)) && item.querySelector('input[type="file"]:enabled'))
      card = lastCard && eligible.includes(lastCard) ? lastCard
        : eligible.find(item => item.closest('[data-slot="main.conversation"]')) ?? (eligible.length === 1 ? eligible[0]! : null)
    }
    const session = card?.closest('[data-conversation-session]')?.getAttribute('data-conversation-session')
    if (!session || !isOffice(session)) return

    const items = [...transfer.items]
    if (items.some(item => item.kind === 'file' && item.webkitGetAsEntry?.()?.isDirectory)) return
    if (![...transfer.files].some(file => pathFor(file))) return
    const upload = new DataTransfer()
    for (const type of transfer.types) {
      if (type !== 'Files') upload.setData(type, transfer.getData(type))
    }
    for (const file of transfer.files) {
      upload.items.add(new File([file], file.name, { type: file.type, lastModified: file.lastModified }))
    }
    // Keep the original target so the editor and document paste router still
    // own routing, mixed text, upload limits, disabled states and submission.
    const forwarded = new ClipboardEvent('paste', { clipboardData: upload, bubbles: true, composed: true, cancelable: true })
    if (!target.dispatchEvent(forwarded)) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }
  doc.addEventListener('focusin', focus, true)
  doc.addEventListener('paste', paste, true)
  return () => {
    doc.removeEventListener('focusin', focus, true)
    doc.removeEventListener('paste', paste, true)
  }
}

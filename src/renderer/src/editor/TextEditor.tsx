import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react'
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { json } from '@codemirror/lang-json'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language'
import { Compartment, EditorState, Prec } from '@codemirror/state'
import { EditorView, drawSelection, keymap, lineNumbers, placeholder } from '@codemirror/view'
import { appearance } from './setup'

export interface TextEditorHandle {
  /** Puts new text in place of all of it, as a change that Undo takes back. */
  replace(text: string): void
}

interface TextEditorProps {
  /** The text to start from. It is read once, when the editor is made. */
  initial: string
  /**
   * Colors, folds and indents the text as JSON, as the read-only view does.
   * Without it the text is plain. Fixed for the life of the editor.
   */
  json: boolean
  /** Shown while there is no text. */
  placeholder: string
  /** What a screen reader calls the box. */
  label: string
  onChange(text: string): void
  /** Escape. */
  onCancel(): void
  /** Ctrl+Enter, or Cmd+Enter on a Mac. */
  onDone(): void
  ref?: Ref<TextEditorHandle>
}

// Plain text is drawn as the value panel draws it when it is not being edited, so nothing moves when editing starts.
const plainLook = EditorView.theme({
  '.cm-scroller': { fontSize: '12px', lineHeight: '1.625' },
  '.cm-content': { padding: '12px 0' },
  '.cm-line': { padding: '0 12px' },
})

const placeholderLook = EditorView.theme({ '.cm-placeholder': { fontStyle: 'italic' } })

/** An editable box for one value, with the keyboard focus from the start. */
export function TextEditor({ initial, json: isJson, placeholder: hint, label, onChange, onCancel, onDone, ref }: TextEditorProps) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const hintSlot = useRef(new Compartment())
  // The editor is made once, so it calls whatever the latest render passed.
  const callbacks = useRef({ onChange, onCancel, onDone })
  useLayoutEffect(() => {
    callbacks.current = { onChange, onCancel, onDone }
  })

  useEffect(() => {
    const created = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: initial,
        extensions: [
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ 'aria-label': label }),
          history(),
          drawSelection(),
          ...(isJson
            ? [lineNumbers(), foldGutter(), json(), indentOnInput(), closeBrackets(), keymap.of(foldKeymap)]
            : [plainLook]),
          bracketMatching(),
          appearance,
          placeholderLook,
          hintSlot.current.of(placeholder(hint)),
          Prec.highest(
            keymap.of([
              { key: 'Escape', run: () => (callbacks.current.onCancel(), true) },
              { key: 'Mod-Enter', run: () => (callbacks.current.onDone(), true) },
            ]),
          ),
          // Tab is left alone, so it still moves on to the buttons.
          keymap.of([...(isJson ? closeBracketsKeymap : []), ...defaultKeymap, ...historyKeymap]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) callbacks.current.onChange(update.state.doc.toString())
          }),
        ],
      }),
    })
    view.current = created
    created.focus()
    return () => {
      created.destroy()
      view.current = null
    }
    // The text and the language are read once, when the editor is made.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    view.current?.dispatch({ effects: hintSlot.current.reconfigure(placeholder(hint)) })
  }, [hint])

  useImperativeHandle(
    ref,
    () => ({
      replace(text) {
        const current = view.current
        if (!current) return
        current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: text } })
        current.focus()
      },
    }),
    [],
  )

  return <div ref={host} className="min-h-0 flex-1 overflow-hidden" />
}

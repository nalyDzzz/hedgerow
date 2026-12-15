import { useEffect, useRef, useState } from 'react'
import { CircleAlert, LoaderCircle } from 'lucide-react'
import type { ParameterValue } from '@shared/driver'
import { answerParameters, fillIn, useRunQuestion, type ParametersQuestion } from '@/before-run'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input, Select } from '@/components/ui/input'
import { CodeView } from '@/editor/CodeView'
import { focusEditor } from '@/editor/SqlEditor'
import { plural } from '@/lib/format'

const KINDS: { kind: ParameterValue['kind']; label: string; title: string }[] = [
  { kind: 'text', label: 'Text', title: 'Written as a string, in quotes' },
  { kind: 'number', label: 'Number', title: 'Written as a number, without quotes' },
  { kind: 'sql', label: 'SQL', title: 'Written exactly as typed, for a value such as NOW()' },
]

const LOOKS_LIKE_A_NUMBER = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\s*$/i

/** The statements the values make, as the driver wrote them, or why they cannot be written. */
type Preview =
  | { state: 'working' }
  | { state: 'ready'; statements: string[]; of: Record<string, ParameterValue> }
  | { state: 'refused'; message: string; of: Record<string, ParameterValue> }

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** What happens to the statement once its values are in, in the words of the window. Explain is for one statement. */
const PURPOSES = {
  run: { button: 'Run', does: 'runs', do: 'run' },
  explain: { button: 'Explain', does: 'is explained', do: 'are explained' },
  analyze: { button: 'Explain Analyze', does: 'runs to be measured', do: 'run to be measured' },
} as const

/** Several statements are shown one after the other, each ended as it would be in a script. */
function script(statements: string[]): string {
  return statements.length === 1 ? statements[0] : statements.map((statement) => `${statement};`).join('\n')
}

/**
 * Asks for the values of the parameters in statements that are about to run,
 * offering the ones the tab last used, and shows the statements they make.
 * Enter runs them.
 */
export function ParametersDialog() {
  const question = useRunQuestion((state) => (state.question?.kind === 'parameters' ? state.question : null))
  return (
    <Dialog open={question !== null} onOpenChange={(open) => !open && answerParameters(null)}>
      {question && <ParametersForm key={JSON.stringify([question.statements, question.names])} question={question} />}
    </Dialog>
  )
}

function ParametersForm({ question }: { question: ParametersQuestion }) {
  const { names } = question
  const [values, setValues] = useState<Record<string, ParameterValue>>(() =>
    Object.fromEntries(
      names.map((name) => [
        name,
        // Own values only: a parameter may be called `constructor`.
        Object.hasOwn(question.values, name) ? question.values[name] : { text: '', kind: 'text' },
      ]),
    ),
  )
  /** Parameters whose kind was picked here. The others follow what is typed: a number, or text. */
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [preview, setPreview] = useState<Preview>({ state: 'working' })
  const [running, setRunning] = useState(false)
  const shown = useRef(false)

  useEffect(() => {
    let late = false
    // At once when the window opens, then once typing pauses.
    const timer = setTimeout(
      () => {
        fillIn(question, values).then(
          (statements) => !late && setPreview({ state: 'ready', statements, of: values }),
          (error: unknown) => !late && setPreview({ state: 'refused', message: message(error), of: values }),
        )
      },
      shown.current ? 120 : 0,
    )
    shown.current = true
    return () => {
      late = true
      clearTimeout(timer)
    }
  }, [question, values])

  const type = (name: string, text: string) =>
    setValues((current) => {
      const before = current[name]
      // SQL is never guessed, so it stays SQL until another kind is picked.
      const follow = !picked.has(name) && before.kind !== 'sql'
      const kind = follow ? (LOOKS_LIKE_A_NUMBER.test(text) ? 'number' : 'text') : before.kind
      return { ...current, [name]: { text, kind } }
    })

  const pick = (name: string, kind: ParameterValue['kind']) => {
    setPicked((current) => new Set(current).add(name))
    setValues((current) => ({ ...current, [name]: { ...current[name], kind } }))
  }

  /** Writes the values in again, so that what runs is what they make now, even before the preview has caught up. */
  const run = async () => {
    if (running) return
    setRunning(true)
    try {
      answerParameters({ values, statements: await fillIn(question, values) })
    } catch (error) {
      setPreview({ state: 'refused', message: message(error), of: values })
      setRunning(false)
    }
  }

  const current = preview.state !== 'working' && preview.of === values ? preview : null
  const many = question.statements.length > 1
  const purpose = PURPOSES[question.purpose]

  return (
    <DialogContent
      className="flex max-h-[calc(100vh-64px)] w-[600px] flex-col p-4"
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        const field = (event.currentTarget as HTMLElement).querySelector<HTMLInputElement>('input')
        field?.focus()
        field?.select()
      }}
      // Back to the editor the statements came from, which nothing would otherwise give the keyboard to.
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        focusEditor()
      }}
    >
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(event) => {
          event.preventDefault()
          void run()
        }}
      >
        <DialogTitle>Fill in {plural(names.length, 'parameter')}</DialogTitle>
        <DialogDescription className="mt-1.5">
          Each value takes the place of its parameter in the {many ? 'statements' : 'statement'} that{' '}
          {many ? purpose.do : purpose.does}, on <span className="font-medium text-foreground">{question.connection}</span>
          {question.database && (
            <>
              , in <span className="font-mono text-[11.5px]">{question.database}</span>
            </>
          )}
          . The editor keeps the parameters.
        </DialogDescription>

        <div className="mt-3 grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-1.5">
          {names.map((name, index) => (
            <div key={name} className="contents">
              <label htmlFor={`parameter-${index}`} className="max-w-48 truncate font-mono text-[12px] text-muted-foreground">
                {'${'}
                <span className="text-foreground">{name}</span>
                {'}'}
              </label>
              <Input
                id={`parameter-${index}`}
                value={values[name].text}
                disabled={running}
                onChange={(event) => type(name, event.target.value)}
              />
              <Select
                aria-label={`How ${name} is written`}
                className="w-[92px]"
                value={values[name].kind}
                disabled={running}
                onChange={(event) => pick(name, event.target.value as ParameterValue['kind'])}
              >
                {KINDS.map(({ kind, label, title }) => (
                  <option key={kind} value={kind} title={title}>
                    {label}
                  </option>
                ))}
              </Select>
            </div>
          ))}
        </div>

        <p className="mt-3 mb-1 text-[12px] font-medium text-muted-foreground">
          {many ? `These statements ${purpose.do}` : `This statement ${purpose.does}`}
        </p>
        <div
          className="max-h-[min(220px,35vh)] min-h-[34px] overflow-auto rounded-md border border-border"
          aria-label="The statements that would run"
          aria-busy={current === null}
        >
          {current?.state === 'refused' ? (
            <p className="selectable flex items-start gap-1.5 p-2.5 text-[12.5px] text-destructive" role="alert">
              <CircleAlert className="mt-px size-3.5 shrink-0" />
              {current.message}
            </p>
          ) : (
            <CodeView
              language="sql"
              value={script(current?.state === 'ready' ? current.statements : preview.state === 'ready' ? preview.statements : question.statements)}
            />
          )}
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <Button size="lg" disabled={running} onClick={() => answerParameters(null)}>
            Cancel
          </Button>
          <Button size="lg" variant="tint" type="submit" disabled={running}>
            {running && <LoaderCircle className="animate-spin" />}
            {many ? `${purpose.button} ${question.statements.length}` : purpose.button}
          </Button>
        </div>
      </form>
    </DialogContent>
  )
}

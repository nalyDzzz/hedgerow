import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { CodeView } from '@/editor/CodeView'
import { useStore } from '@/store'

/**
 * Asks before Explain Analyze runs a statement that does more than read: it
 * measures a statement by running it, and running this one could change data
 * or hold locks. Showing the plan without running it is always on offer.
 */
export function AnalyzeDialog() {
  const prompt = useStore((state) => state.analyzePrompt)
  const tab = useStore((state) => state.tabs.find((each) => each.id === prompt?.tabId))
  const connection = useStore(
    (state) => state.connections.find((each) => each.id === tab?.connectionId)?.name ?? 'this connection',
  )
  const { answerAnalyze } = useStore.getState()

  return (
    <Dialog open={prompt !== null} onOpenChange={(open) => !open && answerAnalyze(null)}>
      <DialogContent
        className="flex max-h-[calc(100vh-64px)] w-[560px] flex-col p-4"
        // Start on the answer that runs nothing.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          event.currentTarget instanceof HTMLElement &&
            event.currentTarget.querySelector<HTMLElement>('[data-primary]')?.focus()
        }}
      >
        <DialogTitle>Run this statement to measure it?</DialogTitle>
        <DialogDescription className="mt-1.5">
          {prompt?.reason} It runs on <span className="font-medium text-foreground">{connection}</span>
          {tab?.database && (
            <>
              , in <span className="font-mono text-[11.5px]">{tab.database}</span>
            </>
          )}
          .
        </DialogDescription>
        <div className="mt-3 max-h-[min(240px,40vh)] min-h-[42px] overflow-auto rounded-md border border-border">
          <CodeView language="sql" value={prompt?.sql ?? ''} />
        </div>
        <p className="mt-2 text-[12.5px] text-muted-foreground">
          Explain shows the plan the database would follow, with its estimates, and runs nothing.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button size="lg" variant="ghost" onClick={() => answerAnalyze(null)}>
            Cancel
          </Button>
          <Button data-primary size="lg" onClick={() => answerAnalyze('estimate')}>
            Explain without running
          </Button>
          <Button size="lg" variant="danger" onClick={() => answerAnalyze('measure')}>
            Run and measure
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

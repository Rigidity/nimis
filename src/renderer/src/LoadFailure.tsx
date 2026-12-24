import { Button } from "@/components/ui/button";

/** Where something would show, when it couldn't be loaded: why, and a button to try again, disabled while it does (no `retry`). */
export function LoadFailure({ text, retry }: { text: string; retry?: () => void }) {
  return <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
    <p className="min-w-0 wrap-anywhere">{text}</p>
    <Button size="sm" variant="outline" className="text-foreground" disabled={!retry} onClick={retry}>Try again</Button>
  </div>;
}

import { Bookmark, FileText, Gamepad2, Headphones, MonitorPlay, ScanEye } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { Thread } from "@shared/types";
import { cn } from "@/lib/utils";
import { ImageLightbox, useImageUrl } from "../ToolImages";
import { keepPlace } from "./keep";
import { type NameOf, shorten } from "./model";
import { type Outcome, tryGroups } from "./notes";
import { Organize, OutcomeDetails } from "./Outcomes";
import { Card, dotted, Fold, Items, Section } from "./parts";
import type { ReportContext } from "./Report";

const activities = {
  playtest: { name: "Playtest", Icon: Gamepad2, color: "bg-success/10 text-success" },
  listen: { name: "Audio", Icon: Headphones, color: "bg-merged/10 text-merged" },
  demo: { name: "Demo", Icon: MonitorPlay, color: "bg-info/10 text-info" },
  preview: { name: "Preview", Icon: ScanEye, color: "bg-info/10 text-info" },
  result: { name: "Result", Icon: FileText, color: "bg-muted text-muted-foreground" },
};

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return [minutes && `${minutes} min`, seconds % 60 && `${seconds % 60} sec`].filter(Boolean).join(" ");
}

const previewKey = (item: Outcome) => `preview:${item.id}:${item.revision}`;

interface Props {
  items: readonly Outcome[];
  later: readonly Outcome[];
  threads: readonly Thread[];
  nameOf: NameOf;
  reading: string | null;
  setReading: (id: string | null) => void;
  context: ReportContext;
}

export function ThingsToTry({ items, later, threads, nameOf, reading, setReading, context }: Props) {
  const groups = tryGroups(items);
  const { listed, rest } = shorten(groups);
  const open = rest.find(g => g.options.some(item => previewKey(item) === reading))?.id;
  const projectOf = (item: Outcome) => item.projectId ? nameOf(item.projectId) : item.projectName;
  const group = ({ id, options }: (typeof groups)[number]) => {
    const first = options[0];
    const label = first.body.experience?.group;
    const project = threads.find(t => t.id === first.threadId)?.assistant ? "" : projectOf(first);
    return <div key={id} className={cn("@container/try divide-y", label && "not-last:border-b-8 not-last:border-b-background")}>
      {label && <h3 className="bg-muted px-3.5 py-2 text-sm font-medium wrap-anywhere">{label} <span className="font-normal text-muted-foreground">{project && ` · ${project}`}</span></h3>}
      {options.map(item => {
        const key = previewKey(item);
        const thread = threads.find(t => t.id === item.threadId);
        return <Option key={key} item={item} thread={thread} project={label ? "" : project} context={context}
          open={reading === key} onToggle={() => setReading(reading === key ? null : key)} />;
      })}
    </div>;
  };
  return <>
    {!!items.length && <Section title="Things to try" count={items.length}>
      <Items id="try" listed={listed} rest={rest} open={open} restCount={rest.reduce((n, g) => n + g.options.length, 0)}>{group}</Items>
    </Section>}
    {!!later.length && <Card>
      <Fold id="saved-outcomes" icon={<Bookmark />} heading="h2" title="Saved for later" count={later.length}>
        {tryGroups(later).map(group)}
      </Fold>
    </Card>}
  </>;
}

function Option({ item, thread, project, context, open, onToggle }: {
  item: Outcome; thread?: Thread; project: string; context: ReportContext; open: boolean; onToggle: () => void;
}) {
  const panel = useId();
  const row = useRef<HTMLDivElement>(null);
  const { experience, title, saved, movedToTry } = item.body;
  const { name, Icon, color } = activities[experience?.kind ?? (movedToTry ? "preview" : "result")];
  const image = item.images?.[0];
  const action = open ? "Hide" : experience?.kind === "playtest" ? "How to play" : experience?.kind === "listen" ? "How to listen" : "Preview";
  return <div ref={row}>
    <div className={cn("flex items-center gap-1 px-2 @max-md/try:pr-1", experience?.combined && "bg-info/5")}>
      {image && thread && <Cover key={image.file} threadId={thread.id} {...image} />}
      <button type="button" aria-expanded={open} aria-controls={open ? panel : undefined}
        onClick={() => keepPlace(row.current, onToggle)}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md px-1.5 py-3 text-left hover:bg-accent @max-md/try:gap-2">
        {(!image || !thread) && <span className={cn("flex size-11 shrink-0 items-center justify-center rounded-lg @max-md/try:size-9", color)}><Icon aria-hidden className="size-5" /></span>}
        <span className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
          <span className="block text-xs text-muted-foreground">
            {dotted(experience?.combined ? <span className="font-semibold text-info">Combined session</span> : name,
              experience?.seconds && <span className="font-medium text-foreground whitespace-nowrap tabular-nums">{duration(experience.seconds)}</span>, project)}
          </span>
          <span className="block text-sm font-medium">{title}</span>
          <span className="block text-xs font-medium text-info @md/try:hidden">{action}</span>
        </span>
        <span className="text-xs font-medium text-info @max-md/try:hidden">{action}</span>
      </button>
      <Organize item={item} action={saved ? "restore" : "save"} />
    </div>
    {open && <div id={panel} className="border-t"><OutcomeDetails item={item} thread={thread} context={context} preview /></div>}
  </div>;
}

function Cover({ threadId, file, alt }: { threadId: string; file: string; alt: string }) {
  const url = useImageUrl({ kind: "file", name: file, threadId });
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" disabled={!url} className="ml-1.5 h-12 w-20 shrink-0 overflow-hidden rounded-md border bg-muted @max-md/try:w-12"
      aria-label={`Enlarge preview: ${alt}`} onClick={() => setOpen(true)}>
      {url ? <img className="size-full object-cover" src={url} alt={alt} /> : url === null && <span className="text-xs text-muted-foreground">No image</span>}
    </button>
    <ImageLightbox url={open ? url ?? null : null} alt={alt} onClose={() => setOpen(false)} />
  </>;
}

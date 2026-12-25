// What agents asked or decided without stopping (saved questions), as the cards shown in their threads too.

import { useLayoutEffect, useRef } from "react";
import { type CardItem, isBeingChanged } from "../cardAnswer";
import type { DashboardCards } from "../dashboardItems";
import { type CardActions, ItemCard, KeepCheapOnes, ListedItem, useOpenCard } from "../QuestionCard";
import { keepPlace, useKept } from "./keep";
import { arrange, GROUP_ABOVE, type InProject, type ItemGroup, keepAbove, type NameOf } from "./model";
import { Card, Fold, Groups, JustOpened, Section } from "./parts";

/** A saved question in a list where one is open at a time. */
export function SavedQuestion({ item, actions, open, onOpen }: { item: CardItem; actions: CardActions; open: boolean; onOpen: (id: string) => void }) {
  const row = useRef<HTMLDivElement>(null);
  const card = <ListedItem item={item} actions={actions} open={open} onOpen={(id) => keepPlace(row.current, () => onOpen(id))} />;
  return <div ref={row}>{open ? <JustOpened>{card}</JustOpened> : card}</div>;
}

/**
 * A part's items as listed and grouped, and which one is open. `canOpen` leaves out those without a card,
 * and `changing` is for those whose answer the user is changing, which can be several. One that's opened or
 * changed above the groups stays there, so nothing that arrives takes it from under the user, nor hides what
 * became of it when another device answers it first.
 */
export function useOpenItem<T extends InProject & { id: string }>(part: string, items: readonly T[], nameOf: NameOf, canOpen: (item: T) => boolean, changing: (item: T) => boolean): { listed: readonly T[]; groups: ItemGroup<T>[]; open: string | null; setOpen: (id: string | null) => void } {
  const kept = useKept<string | null>(`${part}:open`, null);
  const [above, setAbove] = useKept<readonly string[]>(`${part}:above`, []);
  const { listed, groups } = arrange(keepAbove(items, above, GROUP_ABOVE), nameOf, GROUP_ABOVE);
  const open = useOpenCard([...listed, ...groups.flatMap((g) => g.items)].filter(canOpen).map((i) => i.id), kept);
  const nowAbove = listed.filter((i) => i.id === open || changing(i) || (above.includes(i.id) && (open === "" || !canOpen(i)))).map((i) => i.id);
  useLayoutEffect(() => {
    if (nowAbove.join() !== above.join()) setAbove(nowAbove);
  });
  return { listed, groups, open, setOpen: kept[1] };
}

export const isOpen = ({ state }: CardItem) => state.is === "open";

/** Choices agents made so that they could carry on. The user keeps or changes them, or leaves them. */
export function DecidedForNow({ items, nameOf, actions }: { items: readonly CardItem[]; nameOf: NameOf; actions: CardActions }) {
  const { listed, groups, open, setOpen } = useOpenItem("decided", items, nameOf, isOpen, isBeingChanged);
  if (!items.length) return null;
  const show = (item: CardItem) => <SavedQuestion key={item.id} item={item} actions={actions} open={item.id === open} onOpen={setOpen} />;
  return (
    <Section title="Decided for now" count={items.length} action={<KeepCheapOnes items={listed} actions={actions} />}>
      <Card>{listed.map(show)}</Card>
      <Groups id="decided" groups={groups} open={open} more>{show}</Groups>
    </Section>
  );
}

interface QuestionFold {
  id: string;
  title: string;
  items: CardItem[];
}

/** The folds at the end of the page with something in them, where nothing waits for the user. `since`: when the user last looked, or null while that isn't known. */
export const foldedCards = ({ withAgent, held, closed }: DashboardCards, since: number | null): QuestionFold[] => [
  { id: "with-agent", title: "With the agent", items: withAgent },
  { id: "held", title: "On hold", items: held },
  { id: "answered", title: "Questions closed since you last looked", items: since === null ? [] : closed.filter((i) => isBeingChanged(i) || (i.closed?.at ?? 0) >= since) },
].filter(({ items }) => items.length > 0);

export function QuestionFolds({ folds, actions }: { folds: readonly QuestionFold[]; actions: CardActions }) {
  return folds.map(({ id, title, items }) => (
    <Fold key={id} id={id} heading="h2" title={title} count={items.length}>
      {items.map((item) => <ItemCard key={item.id} item={item} actions={actions} />)}
    </Fold>
  ));
}

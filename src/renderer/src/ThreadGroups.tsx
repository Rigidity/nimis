// The parts of the sidebar for the user's own thread groups (see ThreadGroup) that App.tsx doesn't need inline.

import { Folder, FolderMinus, FolderPlus } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { THREAD_GROUP_NAME_MAX, type Thread, type ThreadGroup } from "@shared/types";
import { Button } from "@/components/ui/button";
import { ContextMenuCheckboxItem, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { showError } from "./errors";

/** What the group name dialog is open for: a new group in a project (with a thread to put in it), or renaming one. */
export type GroupNameRequest = { kind: "create"; projectId: string; threadId?: string } | { kind: "rename"; group: ThreadGroup };

/** A sidebar row's Move to group submenu: the project's groups, a new one, or out of its group. */
export function MoveToGroupSubmenu({
  thread,
  groups,
  groupId,
  onNewGroup,
  onMove,
}: {
  thread: Thread;
  /** The thread's project's groups. */
  groups: readonly ThreadGroup[];
  /** The group the thread shows in, or null (see shownGroup). */
  groupId: string | null;
  onNewGroup: (thread: Thread) => void;
  onMove: (threadId: string, groupId: string | null) => void;
}) {
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger className="gap-2">
        <Folder /> Move to group
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="w-48">
        {groups.map((g) => (
          <ContextMenuCheckboxItem key={g.id} checked={g.id === groupId} onCheckedChange={() => g.id !== groupId && onMove(thread.id, g.id)}>
            <span className="truncate">{g.name}</span>
          </ContextMenuCheckboxItem>
        ))}
        {groups.length > 0 && <ContextMenuSeparator />}
        <ContextMenuItem onSelect={() => onNewGroup(thread)}>
          <FolderPlus /> New group…
        </ContextMenuItem>
        {groupId !== null && (
          <ContextMenuItem onSelect={() => onMove(thread.id, null)}>
            <FolderMinus /> Remove from group
          </ContextMenuItem>
        )}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

/** Asks for a group's name, to make a new group or rename one. */
export function GroupNameDialog({ request, onClose }: { request: GroupNameRequest | null; onClose: () => void }) {
  // The last request, kept while the dialog animates closed so its text doesn't change.
  const last = useRef(request);
  if (request) last.current = request;
  const shown = request ?? last.current;
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        {/* Keyed so each request starts with its own name in the field. */}
        {shown && <GroupNameForm key={shown.kind === "rename" ? shown.group.id : `${shown.projectId}:${shown.threadId ?? ""}`} request={shown} onDone={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function GroupNameForm({ request, onDone }: { request: GroupNameRequest; onDone: () => void }) {
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  const [saving, setSaving] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      if (request.kind === "rename") await window.nimis.updateThreadGroup(request.group.id, { name });
      else await window.nimis.createThreadGroup(request.projectId, name, request.threadId);
      onDone();
    } catch (err) {
      showError(err);
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="grid gap-4" onSubmit={(e) => void submit(e)}>
      <DialogHeader>
        <DialogTitle>{request.kind === "rename" ? "Rename group" : "New group"}</DialogTitle>
        <DialogDescription>
          {request.kind === "rename"
            ? "Groups gather related threads in the sidebar."
            : "Groups gather related threads in the sidebar, like a PR stack or a release. Drag threads in, or use Move to group."}
        </DialogDescription>
      </DialogHeader>
      <Input aria-label="Group name" placeholder="Release" autoFocus maxLength={THREAD_GROUP_NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!name.trim() || saving}>
          {request.kind === "rename" ? "Rename" : "Create group"}
        </Button>
      </DialogFooter>
    </form>
  );
}

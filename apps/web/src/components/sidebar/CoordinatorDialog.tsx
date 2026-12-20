import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  resolveThreadConnectionStatus,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  ListChecksIcon,
  TimerIcon,
} from "lucide-react";
import { useState } from "react";

import { ApprovalText } from "~/components/chat/ApprovalText";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useChildThreadInputs, useHiddenThreadKeys } from "~/state/entities";
import { useEnvironmentThread } from "~/state/threads";
import { coordinatorReport, coordinatorSection } from "./coordinator";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

interface CoordinatorProps {
  pinned: readonly EnvironmentThreadShell[];
  active: readonly EnvironmentThreadShell[];
  working: readonly EnvironmentThreadShell[];
  projectNames: ReadonlyMap<string, string>;
  environmentNames: ReadonlyMap<EnvironmentId, string>;
  onOpenThread: (ref: ScopedThreadRef) => void;
}

function threadRef(thread: EnvironmentThreadShell) {
  return scopeThreadRef(thread.environmentId, thread.id);
}

function Report({
  thread,
  onOpenThread,
}: Pick<CoordinatorProps, "onOpenThread"> & { thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const state = useEnvironmentThread(thread.environmentId, thread.id);
  const hidden = useHiddenThreadKeys();
  const children = useChildThreadInputs(threadRef(thread)).filter(
    (child) => !hidden.has(threadKey(threadRef(child))),
  );
  const projection = Option.getOrNull(state.data);
  const report = projection ? coordinatorReport(projection, thread.latestRun?.runId ?? null) : null;
  const offline = resolveThreadConnectionStatus(thread) === "offline";
  const failure = thread.runtime?.status === "failed" ? thread.runtime.lastError : null;
  return (
    <div className="space-y-3 px-3 pb-3 text-sm wrap-anywhere">
      {offline ? (
        <p className="text-muted-foreground">
          <T>Offline</T>
        </p>
      ) : null}
      {failure ? <p className="line-clamp-4 text-destructive">{failure}</p> : null}
      {Option.isSome(state.error) ? (
        <p className="text-destructive">{state.error.value}</p>
      ) : !report && !offline ? (
        <p className="text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : null}
      {report?.question ? <p className="font-medium">{report.question}</p> : null}
      {report?.approval ? <ApprovalText text={report.approval} /> : null}
      {children.map((child) => (
        <div key={threadKey(threadRef(child))}>
          <Button
            size="sm"
            variant="outline"
            className="max-w-full"
            onClick={() => onOpenThread(threadRef(child))}
          >
            <span className="truncate">{child.title}</span>
            <ArrowUpRightIcon />
          </Button>
        </div>
      ))}
      {report?.ask && report.ask !== thread.title ? (
        <p className="line-clamp-3 text-muted-foreground">{report.ask}</p>
      ) : null}
      {report && report.totalSteps > 0 ? (
        <div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <progress
              className="h-1.5 w-24 accent-primary"
              aria-label={gt("Progress")}
              value={report.completedSteps}
              max={report.totalSteps}
            />
            {gt("{done} of {total} steps", {
              done: report.completedSteps,
              total: report.totalSteps,
            })}
          </div>
          {report.step ? <p className="mt-1">{report.step}</p> : null}
        </div>
      ) : null}
      {report && report.totalTasks > 0 ? (
        <p className="text-xs text-muted-foreground">
          {gt("{done} of {total} tasks complete", {
            done: report.completedTasks,
            total: report.totalTasks,
          })}
          {report.failedTasks > 0 ? (
            <span className="ms-2 text-destructive">
              {gt("{count} failed or interrupted", { count: report.failedTasks })}
            </span>
          ) : null}
        </p>
      ) : null}
      {report?.proposedPlan && thread.hasActionableProposedPlan ? (
        <p className="line-clamp-6 whitespace-pre-wrap">{report.proposedPlan}</p>
      ) : null}
      {report?.update ? <p className="whitespace-pre-wrap">{report.update}</p> : null}
      <Button size="sm" variant="secondary" onClick={() => onOpenThread(threadRef(thread))}>
        <T>Open thread</T>
        <ArrowUpRightIcon />
      </Button>
    </div>
  );
}

function CoordinatorList({
  pinned,
  active,
  working,
  projectNames,
  environmentNames,
  onOpenThread,
}: CoordinatorProps) {
  const gt = useGT();
  const [selected, setSelected] = useState<string | null>(null);
  const sections = {
    decisions: {
      title: gt("Needs your input"),
      icon: CircleHelpIcon,
      color: "text-primary",
      rows: [] as EnvironmentThreadShell[],
    },
    blocked: {
      title: gt("Blocked"),
      icon: CircleAlertIcon,
      color: "text-destructive",
      rows: [] as EnvironmentThreadShell[],
    },
    working: {
      title: gt("In progress"),
      icon: TimerIcon,
      color: "text-muted-foreground",
      rows: [] as EnvironmentThreadShell[],
    },
    results: {
      title: gt("Results"),
      icon: CheckCircle2Icon,
      color: "text-muted-foreground",
      rows: [] as EnvironmentThreadShell[],
    },
  };
  for (const list of [pinned, working, active]) {
    for (const thread of list) {
      const section = coordinatorSection(thread);
      if (section) sections[section].rows.push(thread);
    }
  }
  const visible = Object.values(sections).filter((section) => section.rows.length);
  if (!visible.length)
    return (
      <p className="text-sm text-muted-foreground">
        <T>No active threads in this view.</T>
      </p>
    );
  return visible.map(({ title, icon: Icon, color, rows }) => (
    <section key={title}>
      <h3 className="mb-1 flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
        <Icon className={`size-3.5 ${color}`} />
        {title}
        <span className="tabular-nums">{rows.length}</span>
      </h3>
      <div className="divide-y rounded-lg border">
        {rows.map((thread) => {
          const key = threadKey(threadRef(thread));
          const expanded = key === selected;
          const project = projectNames.get(`${thread.environmentId}:${thread.projectId}`);
          const environment = environmentNames.get(thread.environmentId);
          const reason =
            thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval"
              ? gt("Approval required")
              : thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input"
                ? gt("Question")
                : (thread.pendingGuestMessageCount ?? 0) > 0
                  ? gt("Guest message")
                  : thread.hasActionableProposedPlan && thread.interactionMode === "plan"
                    ? gt("Review plan")
                    : resolveThreadConnectionStatus(thread) === "offline"
                      ? gt("Offline")
                      : thread.latestRun?.status === "interrupted"
                        ? gt("Interrupted")
                        : thread.latestRun?.status === "failed"
                          ? gt("Failed")
                          : null;
          return (
            <div key={key}>
              <button
                type="button"
                className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-start hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                aria-expanded={expanded}
                onClick={() => setSelected(expanded ? null : key)}
              >
                <span className="block min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{thread.title}</span>
                  <span className="block mt-0.5 truncate text-xs text-muted-foreground">
                    {[project, environment, reason].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <ChevronDownIcon
                  className={
                    expanded
                      ? "size-4 rotate-180 text-muted-foreground"
                      : "size-4 text-muted-foreground"
                  }
                />
              </button>
              {expanded ? <Report thread={thread} onOpenThread={onOpenThread} /> : null}
            </div>
          );
        })}
      </div>
    </section>
  ));
}

export function CoordinatorDialog(props: CoordinatorProps) {
  const [open, setOpen] = useState(false);
  const gt = useGT();
  return (
    <>
      <SidebarHeaderIconButton
        label={gt("Coordinator")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <ListChecksIcon />
      </SidebarHeaderIconButton>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              <T>Coordinator</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <CoordinatorList
              {...props}
              onOpenThread={(ref) => {
                setOpen(false);
                props.onOpenThread(ref);
              }}
            />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

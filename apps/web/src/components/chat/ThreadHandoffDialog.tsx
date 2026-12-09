import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { defaultHandoffTarget } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ThreadHandoffError,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects } from "~/state/entities";
import {
  useEnvironmentMachines,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import {
  resumeFromMirrorDialogTargetAtom,
  threadHandoffDialogThreadAtom,
  threadHandoffEnvironment,
  type ResumeFromMirrorTarget,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { useHandoffProject } from "./useHandoffProject";
import { stackedThreadToast, toastManager } from "../ui/toast";

const AUTO_MATCH_PROJECT_VALUE = "__auto__";
const isThreadHandoffError = Schema.is(ThreadHandoffError);

export function ThreadHandoffDialogHost() {
  const threadRef = useAtomValue(threadHandoffDialogThreadAtom);
  const mirrorTarget = useAtomValue(resumeFromMirrorDialogTargetAtom);
  return (
    <>
      {threadRef !== null ? (
        <ThreadHandoffDialog
          key={`${threadRef.environmentId}:${threadRef.threadId}`}
          threadRef={threadRef}
          onClose={() => appAtomRegistry.set(threadHandoffDialogThreadAtom, null)}
        />
      ) : null}
      {mirrorTarget !== null ? (
        <ResumeFromMirrorDialog
          key={`mirror:${mirrorTarget.sourceEnvironmentId}:${mirrorTarget.sourceThreadId}`}
          target={mirrorTarget}
          onClose={() => appAtomRegistry.set(resumeFromMirrorDialogTargetAtom, null)}
        />
      ) : null}
    </>
  );
}

function ResumeFromMirrorDialog({
  target,
  onClose,
}: {
  readonly target: ResumeFromMirrorTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const machines = useEnvironmentMachines();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const resumeFromMirror = useAtomCommand(threadHandoffEnvironment.resumeFromMirror, {
    reportFailure: false,
  });

  const candidates = environments
    .filter(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.environmentId !== target.sourceEnvironmentId,
    )
    .toSorted((left, right) => {
      const leftPrimary = left.environmentId === primaryEnvironmentId ? 0 : 1;
      const rightPrimary = right.environmentId === primaryEnvironmentId ? 0 : 1;
      if (leftPrimary !== rightPrimary) return leftPrimary - rightPrimary;
      return left.label.localeCompare(right.label);
    });

  const [pickedEnvironmentId, setPickedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [pickedProjectByEnv, setPickedProjectByEnv] = useState<
    Readonly<Record<string, ProjectId | null>>
  >({});
  const [isResuming, setIsResuming] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [needsProjectSelection, setNeedsProjectSelection] = useState(false);

  const chosen =
    candidates.find((environment) => environment.environmentId === pickedEnvironmentId) ??
    candidates[0];
  const canResumeOnChosen = useAtomValue(
    threadHandoffEnvironment.resumeFromMirror.permissionAtom(chosen?.environmentId ?? null),
  );
  const chosenProjects = chosen
    ? projects.filter(
        (project) => project.environmentId === chosen.environmentId && project.archivedAt == null,
      )
    : [];
  const chosenProjectId = chosen ? (pickedProjectByEnv[chosen.environmentId] ?? null) : null;
  const chosenProject = chosenProjects.find((project) => project.id === chosenProjectId) ?? null;

  const handleResume = async () => {
    if (chosen === undefined || isResuming || !canResumeOnChosen) return;
    setIsResuming(true);
    setErrorMessage(null);
    const result = await resumeFromMirror({
      environmentId: chosen.environmentId,
      input: {
        sourceEnvironmentId: target.sourceEnvironmentId,
        sourceThreadId: target.sourceThreadId,
        ...(chosenProjectId === null ? {} : { projectId: chosenProjectId }),
      },
    });
    setIsResuming(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      if (isThreadHandoffError(error) && error.reason === "project_required") {
        setNeedsProjectSelection(true);
      }
      setErrorMessage(
        thrownErrorMessage(error, m) ?? gt("Could not resume the thread from the cluster mirror."),
      );
      return;
    }
    const resumed = result.value;
    onClose();
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt("Resumed on {machine}", { machine: chosen.label }),
        description: resumed.bundleApplied
          ? gt("Conversation and latest mirrored git work restored.")
          : gt("Conversation restored from the cluster mirror."),
      }),
    );
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(chosen.environmentId, resumed.threadId)),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isResuming) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Resume from cluster mirror</T>
          </DialogTitle>
          <DialogDescription>
            {gt(
              'Resume "{title}" from {source} using the central mirror. Works even while {source} is asleep.',
              { title: target.title, source: target.sourceLabel },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {candidates.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              <T>No other connected machine is available to resume this thread on.</T>
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              <RadioGroup
                aria-label={gt("Machine to resume on")}
                value={chosen?.environmentId ?? ""}
                onValueChange={(value) => {
                  setPickedEnvironmentId(value as EnvironmentId);
                  setErrorMessage(null);
                  setNeedsProjectSelection(false);
                }}
              >
                {candidates.map((environment) => (
                  <label
                    key={environment.environmentId}
                    className="flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground"
                  >
                    <Radio
                      className="mt-0.5"
                      value={environment.environmentId}
                      disabled={isResuming}
                    />
                    <span className="flex min-w-0 items-center gap-1.5 font-medium">
                      <EnvironmentMachineIcon
                        kind={machines.get(environment.environmentId) ?? "server"}
                        className="size-3.5 shrink-0"
                      />
                      <span className="truncate">
                        <Var>{environment.label}</Var>
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
              {chosen !== undefined && chosenProjects.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <span className="text-muted-foreground text-xs">
                    {needsProjectSelection
                      ? gt("Choose a destination project on {machine}", {
                          machine: chosen.label,
                        })
                      : gt("Destination project (optional)")}
                  </span>
                  <Select
                    value={chosenProjectId ?? AUTO_MATCH_PROJECT_VALUE}
                    disabled={isResuming}
                    onValueChange={(value) => {
                      const nextId =
                        value === null || value === AUTO_MATCH_PROJECT_VALUE
                          ? null
                          : (value as ProjectId);
                      setPickedProjectByEnv((current) => ({
                        ...current,
                        [chosen.environmentId]: nextId,
                      }));
                      setErrorMessage(null);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt("Destination project")}>
                      <SelectValue>
                        {chosenProject?.title ?? gt("Auto-match repository")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value={AUTO_MATCH_PROJECT_VALUE}>
                        {gt("Auto-match repository")}
                      </SelectItem>
                      {chosenProjects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.title} · {project.workspaceRoot}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
              {errorMessage !== null ? (
                <p role="alert" className="text-destructive text-sm">
                  {errorMessage}
                </p>
              ) : null}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={isResuming}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={() => void handleResume()}
            disabled={chosen === undefined || !canResumeOnChosen || isResuming}
          >
            {isResuming ? (
              <>
                <Spinner size="sm" />
                <T>Resuming…</T>
              </>
            ) : chosen === undefined ? (
              gt("Resume thread")
            ) : (
              gt("Resume on {machine}", { machine: chosen.label })
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ThreadHandoffDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const machines = useEnvironmentMachines();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const options = targets.data?.options ?? [];
  const chosen = defaultHandoffTarget(options, picked);
  const needsProject = chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    threadRef,
    chosen?.environmentId,
    needsProject,
    false,
    chosen?.projectChoices,
  );

  // The move outlasts the dialog: the thread's own notice shows how it goes.
  const move = (projectId?: ProjectId) => {
    if (chosen === undefined) return;
    onClose();
    void start({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: chosen.environmentId,
        ...(projectId === undefined ? {} : { projectId }),
      },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not move the thread to {machine}", { machine: chosen.label }),
          ...(error instanceof Error ? { description: error.message } : {}),
        }),
      );
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Continue on another machine</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The thread moves with its conversation and its code, including commits you have not
              pushed and uncommitted changes. This copy becomes read-only.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {targets.data === null && targets.error === null ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" />
              <T>Asking linked machines…</T>
            </p>
          ) : targets.data === null ? (
            <p role="alert" className="text-destructive text-sm">
              {targets.error}
            </p>
          ) : options.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {gt("This machine has no linked machines.")}{" "}
              <Link to="/settings/connections" className="underline" onClick={onClose}>
                {gt("Link one in Settings")}
              </Link>
            </p>
          ) : (
            <RadioGroup
              aria-label={gt("Machine to continue on")}
              value={chosen?.environmentId ?? ""}
              onValueChange={(value) => setPicked(value as EnvironmentId)}
            >
              {options.map((option) => (
                <label
                  key={option.environmentId}
                  className="flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground"
                >
                  <Radio
                    className="mt-0.5"
                    value={option.environmentId}
                    disabled={option.reason !== null && !option.projectSelectionRequired}
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5 font-medium">
                      <EnvironmentMachineIcon
                        kind={machines.get(option.environmentId) ?? "server"}
                        className="size-3.5 shrink-0"
                      />
                      <span className="truncate">
                        <Var>{option.label}</Var>
                      </span>
                    </span>
                    {option.reason === null ? null : (
                      <span className="text-muted-foreground text-xs">{option.reason}</span>
                    )}
                  </span>
                </label>
              ))}
            </RadioGroup>
          )}
          {project.picker}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={() => {
              if (project.clone) project.clone(move);
              else move(project.projectId);
            }}
            disabled={
              chosen === undefined || (needsProject && !project.projectId && !project.clone)
            }
          >
            {project.clone
              ? gt("Add project and move")
              : chosen === undefined
                ? gt("Move thread")
                : gt("Move to {machine}", { machine: chosen.label })}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

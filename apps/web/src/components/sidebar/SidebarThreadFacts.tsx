import type { ThreadInboxFact } from "@t3tools/client-runtime/state/thread-inbox-status";
import { msg, useGT, useMessages } from "gt-react";
import {
  AlarmClockIcon,
  CheckIcon,
  HourglassIcon,
  LightbulbIcon,
  MessageCircleQuestionIcon,
  XIcon,
} from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const WAITING = { icon: HourglassIcon, className: "text-secondary-label" };
const FACT_LOOKS = {
  ask: { icon: MessageCircleQuestionIcon, className: "text-warning-foreground" },
  waiting: WAITING,
  "waiting-for-work": WAITING,
  "waiting-for-tasks": WAITING,
  overdue: { icon: AlarmClockIcon, className: "text-warning-foreground" },
  "follow-up": { icon: LightbulbIcon, className: "text-info-foreground" },
  ready: { icon: CheckIcon, className: "text-success-foreground" },
};

export function inboxFactText(fact: ThreadInboxFact, resolve: MessageResolver): string {
  switch (fact.kind) {
    case "ask":
      return resolve(
        msg("For you: {what}", {
          what: fact.text,
          $context: "a question an agent asks the user, or something only the user can do",
        }),
      );
    case "waiting":
      return resolve(msg("Waiting for: {what}", { what: fact.text }));
    case "overdue":
      return resolve(
        msg("Overdue: {what}", {
          what: fact.text,
          $context: "a thread still waits for this, later than its agent expected",
        }),
      );
    case "follow-up":
      return resolve(
        msg("Follow-up: {what}", {
          what: fact.text,
          $context: "an optional next step an agent recommends",
        }),
      );
    case "waiting-for-work":
      if (fact.pullRequests === 0) {
        return resolve(
          msg("Waiting for {count, plural, one {{count} agent} other {{count} agents}}", {
            count: fact.agents,
          }),
        );
      }
      if (fact.agents === 0) {
        return resolve(
          msg(
            "Waiting for {count, plural, one {{count} pull request} other {{count} pull requests}}",
            { count: fact.pullRequests },
          ),
        );
      }
      return resolve(
        msg(
          "Waiting for {agents, plural, one {{agents} agent} other {{agents} agents}} and {pullRequests, plural, one {{pullRequests} pull request} other {{pullRequests} pull requests}}",
          { agents: fact.agents, pullRequests: fact.pullRequests },
        ),
      );
    case "waiting-for-tasks":
      return resolve(
        msg(
          "Waiting for {count, plural, one {{count} background task} other {{count} background tasks}}",
          { count: fact.count },
        ),
      );
    case "ready":
      return resolve(msg("Ready to settle"));
  }
}

/** Every fact in full, one under the other: a cut-off question says too little to act on. */
export function SidebarThreadFacts(props: {
  facts: ReadonlyArray<ThreadInboxFact>;
  /** Takes a fact off the card; null for one the user can't dismiss. */
  dismissOf: (fact: ThreadInboxFact) => (() => void) | null;
}) {
  const messages = useMessages();
  const gt = useGT();
  return (
    <ul className="mt-0.5 flex flex-col gap-0.5" data-testid="sidebar-thread-facts">
      {props.facts.map((fact) => {
        const { icon: Icon, className } = FACT_LOOKS[fact.kind];
        const text = inboxFactText(fact, messages);
        const dismiss = props.dismissOf(fact);
        return (
          <li
            key={`${fact.kind}:${text}`}
            className={cn("flex min-w-0 gap-1.5 text-xs", className)}
          >
            {dismiss === null ? (
              <Icon aria-hidden className="mt-px size-3.5 shrink-0" />
            ) : (
              <SharedTooltipTrigger
                side="right"
                label={gt("Dismiss", { $context: "take a line off a thread's card" })}
                render={
                  <button
                    type="button"
                    aria-label={gt("Dismiss: {line}", { line: text })}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      dismiss();
                    }}
                    onDoubleClick={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    className="group/dismiss relative mt-px size-3.5 shrink-0 cursor-pointer rounded-sm outline-none after:absolute after:-inset-x-1.5 after:-inset-y-0.5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  />
                }
              >
                {/* The cross takes the icon's place on hover, and stays where nothing can hover. */}
                <Icon
                  aria-hidden
                  className="hidden size-3.5 [@media(any-hover:hover)]:block group-any-hover/sidebar-row:hidden group-focus-visible/dismiss:hidden"
                />
                <XIcon
                  aria-hidden
                  className="size-3.5 [@media(any-hover:hover)]:hidden group-any-hover/sidebar-row:block group-focus-visible/dismiss:block"
                />
              </SharedTooltipTrigger>
            )}
            <span className="min-w-0 wrap-anywhere">{text}</span>
          </li>
        );
      })}
    </ul>
  );
}

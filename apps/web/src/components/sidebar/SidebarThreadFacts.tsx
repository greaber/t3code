import type { ThreadInboxFact } from "@t3tools/client-runtime/state/thread-inbox-status";
import { msg, useMessages } from "gt-react";
import {
  AlarmClockIcon,
  CheckIcon,
  HourglassIcon,
  LightbulbIcon,
  MessageCircleQuestionIcon,
} from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "~/lib/utils";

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
export function SidebarThreadFacts(props: { facts: ReadonlyArray<ThreadInboxFact> }) {
  const messages = useMessages();
  return (
    <ul className="mt-0.5 flex flex-col gap-0.5" data-testid="sidebar-thread-facts">
      {props.facts.map((fact) => {
        const { icon: Icon, className } = FACT_LOOKS[fact.kind];
        const text = inboxFactText(fact, messages);
        return (
          <li
            key={`${fact.kind}:${text}`}
            className={cn("flex min-w-0 gap-1.5 text-xs", className)}
          >
            <Icon aria-hidden className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 wrap-anywhere">{text}</span>
          </li>
        );
      })}
    </ul>
  );
}

import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckCircle2Icon, ChevronRightIcon, ListTodoIcon } from "lucide-react";
import { useState } from "react";
import { useAssistantMessageText } from "~/state/entities";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { parseThreadWorkReport } from "./threadWorkReport.logic";

export function ThreadWorkReport({
  threadRef,
  itemId,
  onEdit,
}: {
  threadRef: ScopedThreadRef;
  itemId: string;
  onEdit: ((text: string) => void) | null;
}) {
  const text = useAssistantMessageText(threadRef, itemId);
  const report = text ? parseThreadWorkReport(text) : null;
  const gt = useGT();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  if (!report) return null;
  const { ready, remaining, optional } = report;
  const choices = optional.filter((item) => selected.has(item));
  const summary = (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {ready ? (
        <span className="inline-flex items-center gap-1 text-success-foreground">
          <CheckCircle2Icon className="size-3.5" />
          <T>Ready to settle</T>
        </span>
      ) : null}
      {remaining.length ? (
        <span className="inline-flex items-center gap-1">
          <ListTodoIcon className="size-3.5" />
          <T>Remaining work</T> ({remaining.length})
        </span>
      ) : null}
      {optional.length ? (
        <span className="text-muted-foreground">
          <T>Optional follow-ups</T> ({optional.length})
        </span>
      ) : null}
    </span>
  );
  if (!remaining.length && !optional.length)
    return <div className="mb-1.5 px-2 text-xs">{summary}</div>;
  return (
    <details className="group/report mb-1.5 rounded-xl border border-border/70 bg-background text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-xl px-2.5 py-2 font-medium focus-visible:outline-ring">
        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground group-open/report:rotate-90" />
        {summary}
      </summary>
      <div className="max-h-[min(32dvh,18rem)] space-y-3 overflow-y-auto overscroll-contain px-3 pt-1 pb-3 wrap-anywhere">
        {remaining.length ? (
          <div>
            <h3 className="mb-1 font-medium">
              <T>Remaining work</T>
            </h3>
            <ul className="list-disc space-y-1 pl-4">
              {remaining.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {optional.length ? (
          <div className="space-y-2">
            <h3 className="font-medium">
              <T>Optional follow-ups</T>
            </h3>
            {optional.map((item) =>
              onEdit ? (
                <label key={item} className="flex cursor-pointer items-start gap-2">
                  <Checkbox
                    checked={selected.has(item)}
                    onCheckedChange={(checked) => {
                      const next = new Set(selected);
                      if (checked) next.add(item);
                      else next.delete(item);
                      setSelected(next);
                    }}
                  />
                  <span>{item}</span>
                </label>
              ) : (
                <p key={item}>{item}</p>
              ),
            )}
            {onEdit ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!choices.length}
                onClick={() => {
                  onEdit(
                    [
                      gt("Please work on the following items."),
                      ...choices.map((item) => `- ${item}`),
                    ].join("\n"),
                  );
                }}
              >
                <T>Draft follow-up</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </details>
  );
}

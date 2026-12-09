import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { findForMessageMatch, openThreadFindOnQuery } from "./chat/threadFindStore";
import {
  claimThreadOpen,
  nextShownOrder,
  type EnvironmentThreadSearchMatch,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import {
  foldSearchQuery,
  PALETTE_MESSAGE_LIMIT,
  pickedQuery,
  rankMessageMatches,
} from "@t3tools/shared/paletteSearch";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { CloudIcon, MessageSquareIcon } from "lucide-react";
import { createContext, use, useState } from "react";
import { useGT, useMessages } from "gt-react";

import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../providerInstances";
import { useDelegatedUnderParent, useVisibleThreadShells } from "../state/entities";
import {
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useDebouncedValue, useThreadSearch } from "../state/queries";
import { useEnvironmentQuery } from "../state/query";
import { primaryServerProvidersAtom } from "../state/server";
import { openResumeFromMirrorDialog, threadHandoffEnvironment } from "../state/threadHandoff";
import { threadEnvironment } from "../state/threads";
import { useStableCallback } from "../hooks/useStableCallback";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { formatRelativeTimeLabel } from "../timestampFormat";
import type { SidebarThreadSummary } from "../types";
import {
  buildThreadActionItems,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
} from "./CommandPalette.logic";
import { useEnvironmentLookups, useProjectLookups } from "./CommandPaletteLookups";
import { ThreadCommandSubtitle } from "./ThreadCommandSubtitle";
import {
  ThreadRowLeadingStatus,
  ThreadRowTrailingStatus,
  ThreadSearchPullRequestNumber,
} from "./ThreadStatusIndicators";

function useProviderEntryByEnvironmentAndInstanceId() {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const providersByEnvironment = useEnvironmentProviders();
  return new Map<string, ProviderInstanceEntry>(
    environments.flatMap((environment) => {
      const serverConfig = environment.serverConfig;
      const derived = deriveProviderInstanceEntries(
        providersByEnvironment.get(environment.environmentId) ??
          (environment.environmentId === primaryEnvironmentId ? providers : []),
      );
      const entries = serverConfig
        ? applyProviderInstanceSettings(derived, serverConfig.settings, null)
        : derived;
      return entries.map(
        (entry) => [`${environment.environmentId}:${entry.instanceId}`, entry] as const,
      );
    }),
  );
}

/**
 * The query thread rows match a pull request number against. A context, so typing re-renders
 * only the number, not every thread row.
 */
export const CommandPaletteThreadQueryContext = createContext("");

function PaletteThreadPullRequestNumber({ thread }: { thread: SidebarThreadSummary }) {
  return (
    <ThreadSearchPullRequestNumber
      thread={thread}
      query={use(CommandPaletteThreadQueryContext)}
      settled={thread.settledOverride === "settled"}
    />
  );
}

function useConnectedThreadSearch(query: string) {
  const { environments } = useEnvironments();
  const { projectEnvironmentLocationById } = useEnvironmentLookups();
  const environmentIds: ReadonlyArray<EnvironmentId> = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  // The palette matches environment names when there are several; older rows must match the same.
  const environmentLabels =
    environments.length > 1
      ? Object.fromEntries(
          environmentIds.flatMap((environmentId) => {
            const label = projectEnvironmentLocationById.get(environmentId)?.label;
            return label === undefined || label === null ? [] : [[environmentId, label]];
          }),
        )
      : undefined;
  return useThreadSearch(
    environmentIds,
    query,
    environmentLabels === undefined ? {} : { environmentLabels },
  );
}

type PaletteActiveThread = { readonly environmentId: EnvironmentId; readonly id: ThreadId };

/**
 * Every visible thread as a palette item. Its own hook, so the rows are cached on the
 * threads alone and keep their identity while the query changes.
 */
function useThreadActionItems(input: {
  readonly activeThread: PaletteActiveThread | null;
  readonly runThread: (thread: SidebarThreadSummary) => Promise<void>;
}) {
  const { activeThread, runThread } = input;
  const messages = useMessages();
  const gt = useGT();
  const threads = useVisibleThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const { environments } = useEnvironments();
  const { projectEnvironmentLocationById } = useEnvironmentLookups();
  const providerEntryByEnvironmentAndInstanceId = useProviderEntryByEnvironmentAndInstanceId();
  const { projectByKey } = useProjectLookups();
  return buildThreadActionItems(
    {
      threads,
      delegatedUnderParent,
      ...(environments.length > 1
        ? {
            environmentLabelOf: (thread: (typeof threads)[number]) =>
              projectEnvironmentLocationById.get(thread.environmentId)?.label ?? null,
          }
        : {}),
      ...(activeThread ? { activeThread } : {}),
      projectByKey,
      icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
      renderLeadingContent: (thread) => <ThreadRowLeadingStatus thread={thread} />,
      renderTrailingContent: (thread) => (
        <>
          <PaletteThreadPullRequestNumber thread={thread} />
          <ThreadRowTrailingStatus thread={thread} />
        </>
      ),
      renderDescription: (thread, { projectTitle }) => {
        const modelInstanceId =
          thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
        const providerEntry =
          providerEntryByEnvironmentAndInstanceId.get(
            `${thread.environmentId}:${modelInstanceId}`,
          ) ?? null;
        return (
          <ThreadCommandSubtitle
            project={projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null}
            projectTitle={projectTitle ?? null}
            environmentLabel={
              projectEnvironmentLocationById.get(thread.environmentId)?.label ??
              gt("Remote", { $context: "machine location" })
            }
            branch={thread.branch}
            worktreePath={thread.worktreePath}
            isCurrent={
              thread.id === activeThread?.id && thread.environmentId === activeThread.environmentId
            }
            driverKind={providerEntry?.driverKind ?? null}
            providerDisplayName={
              thread.runtime?.providerName ?? providerEntry?.displayName ?? modelInstanceId
            }
            acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
            acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl}
          />
        );
      },
      runThread,
    },
    messages,
  );
}

const CLUSTER_MIRROR_SEARCH_DEBOUNCE_MS = 180;
const CLUSTER_MIRROR_SEARCH_LIMIT = 15;

function useClusterMirrorPaletteItems(query: string): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const debouncedQuery = useDebouncedValue(query.trim(), CLUSTER_MIRROR_SEARCH_DEBOUNCE_MS);
  const connectedEnvironments = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const searchEnvironmentId =
    connectedEnvironments.find((environment) => environment.environmentId === primaryEnvironmentId)
      ?.environmentId ??
    connectedEnvironments[0]?.environmentId ??
    null;
  const mirrorSearch = useEnvironmentQuery(
    searchEnvironmentId !== null && debouncedQuery.length >= 2
      ? threadHandoffEnvironment.searchClusterMirror({
          environmentId: searchEnvironmentId,
          input: { query: debouncedQuery, limit: CLUSTER_MIRROR_SEARCH_LIMIT },
        })
      : null,
  );
  if (debouncedQuery.length < 2 || !mirrorSearch.data || mirrorSearch.data.hits.length === 0) {
    return [];
  }
  const connectedIds = new Set(
    connectedEnvironments.map((environment) => environment.environmentId),
  );
  return mirrorSearch.data.hits.map((hit): CommandPaletteActionItem => {
    const nodeLabel = hit.nodeLabel ?? hit.nodeId;
    const hitEnvironmentId = hit.environmentId ?? null;
    const isConnectedInClient = hitEnvironmentId !== null && connectedIds.has(hitEnvironmentId);
    const title = hit.title.trim() || gt("Untitled thread");
    const snippet = hit.snippet.trim();
    const sourceEnvironmentId = hitEnvironmentId ?? EnvironmentId.make(hit.nodeId);
    return {
      kind: "action",
      value: `cluster-mirror:${hit.nodeId}:${hit.threadId}`,
      ...(hitEnvironmentId !== null
        ? { threadRef: { environmentId: hitEnvironmentId, threadId: hit.threadId } }
        : {}),
      title,
      description: snippet || gt("Mirrored from {machine}", { machine: nodeLabel }),
      searchTerms: [debouncedQuery, title, nodeLabel, hit.nodeId, hit.threadId],
      icon: <CloudIcon className={ITEM_ICON_CLASS} />,
      titleTrailingContent: (
        <span className="shrink-0 truncate text-muted-foreground/70 text-xs">
          {isConnectedInClient ? nodeLabel : gt("{machine} · Resume", { machine: nodeLabel })}
        </span>
      ),
      ...(hit.updatedUnixMs > 0
        ? {
            timestamp: formatRelativeTimeLabel(
              new Date(hit.updatedUnixMs).toISOString(),
              undefined,
              messages,
            ),
          }
        : {}),
      run: async () => {
        if (isConnectedInClient && hitEnvironmentId !== null) {
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(hitEnvironmentId, hit.threadId)),
          });
          return;
        }
        openResumeFromMirrorDialog({
          sourceEnvironmentId,
          sourceLabel: nodeLabel,
          sourceThreadId: hit.threadId,
          title,
        });
      },
    };
  });
}

/**
 * Every visible thread as a palette item, plus, for a non-empty
 * `threadSearchQuery`, the threads whose messages match, best first.
 */
export function useCommandPaletteThreadItems(input: {
  readonly activeThread: PaletteActiveThread | null;
  readonly threadSearchQuery: string;
}) {
  const { activeThread, threadSearchQuery } = input;
  const messages = useMessages();
  const navigate = useNavigate();
  const messageSearch = useConnectedThreadSearch(threadSearchQuery);
  const clusterMirrorItems = useClusterMirrorPaletteItems(threadSearchQuery);
  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  // Ranking is relative to when the palette opened, so rows do not reorder as time passes.
  const [now] = useState(() => Date.now());
  // Rows already shown keep their places when a slower environment answers.
  const [shownOrder, setShownOrder] = useState<ShownOrder | null>(null);
  // Reads the query when picked, so the rows need not be rebuilt on every keystroke.
  const runThread = useStableCallback(async (thread: SidebarThreadSummary) => {
    // A pick sends its open with the query, always, so the server records
    // it; the thread view then skips its own open. The open thread is no pick.
    const isOpen =
      activeThread?.environmentId === thread.environmentId && activeThread.id === thread.id;
    if (threadSearchQuery.trim().length > 0 && !threadSearchQuery.startsWith(">") && !isOpen) {
      claimThreadOpen(thread.environmentId, thread.id, Date.now());
    }
    if (
      threadSearchQuery.trim().length > 0 &&
      !threadSearchQuery.startsWith(">") &&
      thread.lastVisitedAt !== undefined &&
      !isOpen
    ) {
      void visitThread({
        environmentId: thread.environmentId,
        input: {
          threadId: thread.id,
          visitedAt: thread.updatedAt,
          opened: true,
          searchQuery: pickedQuery(threadSearchQuery),
        },
      });
    }
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  });
  const threadItems = useThreadActionItems({ activeThread, runThread });

  const itemByValue = new Map(threadItems.map((item) => [item.value, item]));
  const itemForMatch = (match: EnvironmentThreadSearchMatch) =>
    itemByValue.get(`thread:${match.environmentId}:${match.threadId}`);
  const rankedMessageItems = rankMessageMatches(
    messageSearch.matches,
    (match) => itemForMatch(match)?.threadSearch,
    foldSearchQuery(threadSearchQuery),
    now,
    { withoutTitleMatches: true },
  ).flatMap((match) => {
    const item = itemForMatch(match);
    if (!item) return [];
    // The snippet replaces the project line, so a message row is as tall as a title row.
    const { description: _description, ...rest } = item;
    return [
      {
        ...rest,
        // When the matching message was written, not when the thread last moved.
        ...(match.messageCreatedAt
          ? { timestamp: formatRelativeTimeLabel(match.messageCreatedAt, undefined, messages) }
          : {}),
        threadContentMatch: {
          source: match.source,
          snippet: match.snippet,
          query: messageSearch.query,
        },
        // Opens the thread with find on the word at the matched message, so it is in view.
        run: async () => {
          await item.run();
          openThreadFindOnQuery(
            scopedThreadKey(scopeThreadRef(match.environmentId, match.threadId)),
            findForMessageMatch(match, messageSearch.query),
          );
        },
      },
    ];
  });

  const order = nextShownOrder(
    shownOrder,
    messageSearch.query,
    rankedMessageItems.map((item) => item.value),
    PALETTE_MESSAGE_LIMIT,
  );
  if (order !== shownOrder) setShownOrder(order);
  const messageItemByValue = new Map(rankedMessageItems.map((item) => [item.value, item]));
  const threadMessageItems = order.keys
    .slice(0, order.shown)
    .flatMap((value) => messageItemByValue.get(value) ?? []);

  return {
    threadItems,
    threadMessageItems,
    clusterMirrorItems,
    now,
    isSearchPending: messageSearch.isPending,
    isSearchFailed: messageSearch.failed,
  };
}

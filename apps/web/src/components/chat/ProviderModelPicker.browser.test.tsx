import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, fakeTimers, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ComposerControlsBar } from "./ComposerControlsBar";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { runtimeModeConfig } from "./runtimeModeConfig";

it("keeps each registry image when adding a model from another ACP agent", async () => {
  const icons = [
    "https://cdn.agentclientprotocol.com/registry/icons/picker-explicit.svg",
    "https://cdn.agentclientprotocol.com/registry/v1/latest/picker-by-id.svg",
  ];
  const cache = await caches.open("t3-acp-registry-icons-v1");
  await using _cachedIcons = {
    async [Symbol.asyncDispose]() {
      await Promise.all(icons.map((url) => cache.delete(url)));
    },
  };
  for (const [index, url] of icons.entries()) {
    await cache.put(
      url,
      new Response(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${11 + index * 6}" height="10"><path d="M0 0h10v10H0z"/></svg>`,
        { headers: { "content-type": "image/svg+xml" } },
      ),
    );
  }
  const entries = deriveProviderInstanceEntries(
    ["First", "Second"].map((name) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: `${name} agent`,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: name.toLowerCase(), name: `${name} model`, isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    })),
  ).map((entry, index) => ({
    ...entry,
    ...(index === 0 ? { acpRegistryIconUrl: icons[0] } : { acpRegistryAgentId: "picker-by-id" }),
  }));
  const first = { instanceId: entries[0]!.instanceId, model: "first" };
  const options = new Map(entries.map((entry) => [entry.instanceId, entry.models]));

  function Picker() {
    const [selection, setSelection] = useState<ReadonlyArray<ModelSelection>>([first]);
    return (
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={first.instanceId}
        model={first.model}
        {...(selection.length > 1 ? { selectedModels: selection } : {})}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={options}
        onToggleModel={(instanceId, model) => setSelection([...selection, { instanceId, model }])}
        onInstanceModelChange={(instanceId, model) => setSelection([{ instanceId, model }])}
      />
    );
  }

  await using screen = await render(<Picker />);
  const imageWidths = () =>
    Array.from(
      screen.container.querySelectorAll<HTMLImageElement>("[data-chat-provider-model-picker] img"),
      (image) => image.naturalWidth,
    );
  await vi.waitFor(() => expect(imageWidths()).toEqual([11]));
  await screen.getByRole("button", { name: "First model", exact: true }).click();
  await page.getByRole("button", { name: "Second agent", exact: true }).click();
  await userEvent.keyboard("{Shift>}");
  try {
    await page.getByRole("option", { name: /Second model/ }).click();
  } finally {
    await userEvent.keyboard("{/Shift}");
  }
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(imageWidths()).toEqual([11, 17]));
});

it("keeps a docked picker open after a pick and hands focus to that model's effort", async () => {
  const instanceId = ProviderInstanceId.make("codex");
  const entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ]);
  const options = new Map([
    [
      instanceId,
      [
        { slug: "original", name: "Original model" },
        { slug: "second", name: "Second model" },
        { slug: "plain", name: "Plain model" },
      ],
    ],
  ]);
  // The last level is the selected one; "plain" has no effort to pick.
  const levels: Record<string, ReadonlyArray<string>> = {
    original: ["Low", "High"],
    second: ["Medium"],
    plain: [],
  };

  function Picker() {
    const [model, setModel] = useState("original");
    return (
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={options}
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
        effortColumn={(levels[model] ?? []).map((level, index, all) => (
          <button
            key={level}
            type="button"
            role="radio"
            aria-checked={index === all.length - 1}
            data-effort-row
            data-effort-level
          >
            {level}
          </button>
        ))}
      />
    );
  }

  await using screen = await render(<Picker />);
  await screen.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("radio", { name: "High" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(search).toHaveFocus();

  await page.getByRole("option", { name: /Second model/ }).click();
  await expect.element(page.getByRole("radio", { name: "Medium" })).toHaveFocus();

  await page.getByRole("option", { name: /Plain model/ }).click();
  await page.getByRole("option", { name: /Second model/ }).click();
  await expect.element(page.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("lists a model reported twice by one provider once, with contiguous jump shortcuts", async () => {
  const instanceId = ProviderInstanceId.make("claude");
  const entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ]);
  const options = new Map([
    [
      instanceId,
      ["a", "b", "c", "c", "d", "d"].map((slug) => ({
        slug,
        name: `Model ${slug.toUpperCase()}`,
      })),
    ],
  ]);
  const keybindings = compileResolvedKeybindingsConfig(
    ([1, 2, 3, 4, 5, 6] as const).map((index) => ({
      key: `mod+${index}`,
      command: `modelPicker.jump.${index}` as const,
      when: "modelPickerOpen",
    })),
  );

  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={instanceId}
      model="a"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={options}
      keybindings={keybindings}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByRole("option", { name: /Model A/ })).toBeVisible();
  await vi.waitFor(() =>
    expect(
      page
        .getByRole("option")
        .elements()
        .map((row) => [
          row.textContent?.match(/Model [A-Z]/)?.[0],
          row.querySelector("kbd")?.textContent?.slice(-1),
        ]),
    ).toEqual([
      ["Model A", "1"],
      ["Model B", "2"],
      ["Model C", "3"],
      ["Model D", "4"],
    ]),
  );
});

it("opens on the active provider when every favorite belongs to a disabled provider", async () => {
  const entries = deriveProviderInstanceEntries(
    ["Codex", "Claude"].map((name) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make(name.toLowerCase()),
      enabled: name === "Codex",
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: name.toLowerCase(), name: `${name} model`, isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    })),
  );
  const [codex, claude] = entries;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    favorites: [{ provider: claude!.instanceId, model: "claude" }],
  });
  using _settings = {
    [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
  };

  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={codex!.instanceId}
      model="codex"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByRole("option", { name: /Codex model/ })).toBeVisible();
});

it("keeps the touch keyboard down while choosing a provider", async () => {
  const entries = deriveProviderInstanceEntries(
    ["Codex", "Claude"].map((name) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make(name.toLowerCase()),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: name.toLowerCase(), name: `${name} model`, isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    })),
  );
  const [codex] = entries;
  const matchMedia = window.matchMedia.bind(window);
  using _touch = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
    query === "(pointer: coarse)"
      ? ({
          matches: true,
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        } as MediaQueryList)
      : matchMedia(query),
  );

  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={codex!.instanceId}
      model="codex"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  const popup = search.element().closest('[data-slot="popover-popup"]');
  await vi.waitFor(() => expect(document.activeElement).toBe(popup));

  await page.getByRole("button", { name: /^Claude/ }).click();
  await expect.element(page.getByRole("option", { name: /Claude model/ })).toBeVisible();
  await expect.element(search).not.toHaveFocus();
});

it("opens the next provider's tooltip at once while moving down the picker sidebar", async () => {
  const entries = deriveProviderInstanceEntries(
    ["Codex", "Claude"].map((name) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make(name.toLowerCase()),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: name.toLowerCase(), name: `${name} model`, isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    })),
  );
  const [codex] = entries;
  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={codex!.instanceId}
      model="codex"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  const first = page.getByRole("button", { name: "Codex", exact: true });
  const second = page.getByRole("button", { name: "Claude", exact: true });
  await expect.element(second).toBeVisible();
  using _timers = fakeTimers();
  await userEvent.hover(first);
  await act(() => vi.advanceTimersByTime(600));
  expect(first.element()).toHaveAttribute("data-popup-open");
  await userEvent.hover(second);
  await act(() => vi.advanceTimersByTime(1));
  expect(second.element()).toHaveAttribute("data-popup-open");
});

it("synchronizes docked effort preview, keyboard highlight, controlled close, aliases, multi-model drafts, and narrow layout", async () => {
  await page.viewport(1280, 800);
  const environmentId = EnvironmentId.make("env-local");
  const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-preview"));
  const antigravityId = ProviderInstanceId.make("antigravity");
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");

  const effortModel = (
    slug: string,
    name: string,
    optionId: string,
    levels: ReadonlyArray<readonly [string, string]>,
    extra?: {
      descriptors?: ReadonlyArray<{
        id: string;
        label: string;
        options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>;
      }>;
    },
  ): ServerProviderModel => ({
    slug,
    name,
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: optionId,
          label: "Reasoning",
          type: "select",
          options: levels.map(([id, label], index) => ({
            id,
            label,
            ...(index === 1 ? { isDefault: true } : {}),
          })),
          currentValue: levels[1]?.[0] ?? levels[0]![0],
        },
        ...(extra?.descriptors ?? []).map((descriptor) => ({
          id: descriptor.id,
          label: descriptor.label,
          type: "select" as const,
          options: descriptor.options,
          currentValue: descriptor.options[0]!.id,
        })),
      ],
    }),
  });

  const providerStatuses: ReadonlyArray<ServerProvider> = [
    {
      instanceId: antigravityId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        effortModel("gemini-4-neon", "Gemini 4 Neon", "thought_level", [
          ["low", "Low"],
          ["medium", "Medium"],
          ["high", "High"],
        ]),
        effortModel("gemini-4-carbon", "Gemini 4 Carbon", "thought_level", [
          ["low", "Low"],
          ["medium", "Medium"],
          ["high", "High"],
          ["xhigh", "Extra High"],
        ]),
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: codexId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        effortModel(
          "gpt-6.3-astra",
          "GPT 6.3 Astra",
          "reasoningEffort",
          [
            ["low", "Low"],
            ["medium", "Medium"],
            ["high", "High"],
            ["xhigh", "Extra High"],
            ["max", "Max"],
            ["ultra", "Ultra"],
            ["persistent", "Persistent"],
          ],
          {
            descriptors: [
              {
                id: "cyberAccessProgram",
                label: "Cyber Access",
                options: [{ id: "standard", label: "Standard", isDefault: true }],
              },
            ],
          },
        ),
        effortModel(
          "gpt-5.4",
          "GPT-5.4",
          "reasoningEffort",
          [
            ["low", "Low"],
            ["medium", "Medium"],
            ["high", "High"],
            ["xhigh", "Extra High"],
          ],
          {
            descriptors: [
              {
                id: "serviceTier",
                label: "Service Tier",
                options: [
                  { id: "default", label: "Standard", isDefault: true },
                  { id: "priority", label: "Fast" },
                ],
              },
            ],
          },
        ),
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: claudeId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        effortModel("claude-astra", "GPT 6.3 Astra", "effort", [
          ["default", "Default"],
          ["low", "Low"],
          ["medium", "Medium"],
          ["high", "High"],
          ["xhigh", "Extra High"],
          ["max", "Max"],
        ]),
      ],
      slashCommands: [],
      skills: [],
    },
  ];

  const entries = deriveProviderInstanceEntries(providerStatuses);
  const optionsByInstance = new Map(
    entries.map((entry) => [
      entry.instanceId,
      entry.models.map((model) => ({
        slug: model.slug,
        name: model.name,
        isCustom: model.isCustom,
      })),
    ]),
  );
  // Static alias ("5.4" -> "gpt-5.4") stored on the thread with non-default options.
  const aliasedThreadSelection: ModelSelection = {
    instanceId: codexId,
    model: "5.4",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ],
  };
  const draftId = DraftId.make("draft-preview");
  const runtimeModeOptions = [
    { mode: "full-access" as const, ...runtimeModeConfig["full-access"] },
  ];

  useComposerDraftStore.setState({
    stickyOptionsByModelByProvider: {},
    stickyModelSelectionByProvider: {},
    stickyActiveProvider: null,
  });

  let forceClosePicker = () => {};
  let resetToCarbon = () => {};
  let enableMulti = (_secondary?: ModelSelection) => {};

  function ControlledBar() {
    const [open, setOpen] = useState(false);
    // Start on row index 1 (Gemini 4 Carbon) so switching to shorter tabs exercises index reset.
    const [active, setActive] = useState<{
      instanceId: ProviderInstanceId;
      model: string;
      options: ReadonlyArray<ProviderOptionSelection>;
    }>({
      instanceId: antigravityId,
      model: "gemini-4-carbon",
      options: [{ id: "thought_level", value: "xhigh" }],
    });
    const [multi, setMulti] = useState<ReadonlyArray<ModelSelection> | null>(null);
    forceClosePicker = () => setOpen(false);
    resetToCarbon = () => {
      setMulti(null);
      setActive({
        instanceId: antigravityId,
        model: "gemini-4-carbon",
        options: [{ id: "thought_level", value: "xhigh" }],
      });
    };
    enableMulti = (secondary = { instanceId: codexId, model: "gpt-6.3-astra" }) =>
      setMulti([{ instanceId: antigravityId, model: "gemini-4-carbon" }, secondary]);
    const activeEntry = entries.find((entry) => entry.instanceId === active.instanceId)!;
    return (
      <div className="pt-115">
        <output aria-label="Committed">{`${active.instanceId}:${active.model}:${active.options.map((o) => `${o.id}=${String(o.value)}`).join(",")}`}</output>
        <output aria-label="Multi">
          {multi ? multi.map((m) => `${m.instanceId}:${m.model}`).join(",") : "single"}
        </output>
        <ComposerControlsBar
          environmentId={environmentId}
          workspaceCwd={null}
          routeKind="draft"
          routeThreadRef={threadRef}
          draftId={draftId}
          selectedProvider={activeEntry.driverKind}
          selectedInstanceId={active.instanceId}
          selectedModel={active.model}
          selectedProviderModels={activeEntry.models}
          composerModelOptions={{ [active.instanceId]: active.options }}
          reportedModelSelection={null}
          promptUltrathink="none"
          onPromptEdit={() => {}}
          settings={DEFAULT_UNIFIED_SETTINGS}
          providerStatuses={providerStatuses}
          permissionsShownInStrip={false}
          compatibleRuntimeMode="full-access"
          defaultRuntimeMode="full-access"
          compatibleRuntimeModeOptions={runtimeModeOptions}
          handleRuntimeModeChange={() => {}}
          composerControlsCollapsed={false}
          composerControlsHidden={false}
          restingHiddenBlockCount={0}
          iconOnlyBlockCount={0}
          showProviderUnavailable={false}
          providerSetupInstanceId={undefined}
          onOpenProviderSetup={() => {}}
          providerCatalogPending={false}
          isSendBusy={false}
          multipleModelsEnabled
          multipleModelSelections={multi}
          onMultipleModelSelectionsChange={setMulti}
          selectedModelSelection={{
            instanceId: active.instanceId,
            model: active.model,
            options: active.options,
          }}
          onProviderModelSelect={(instanceId, model, opts) => {
            setMulti(null);
            setActive({
              instanceId,
              model,
              options: opts && "modelOptions" in opts ? (opts.modelOptions ?? []) : [],
            });
          }}
          activeThreadModelSelection={aliasedThreadSelection}
          selectedModelForPickerWithCustomFallback={active.model}
          lockedProvider={null}
          lockedContinuationGroupKey={null}
          providerInstanceEntries={entries}
          keybindings={[]}
          modelOptionsByInstance={optionsByInstance}
          terminalOpen={false}
          modelPickerOpen={open}
          onModelPickerOpenChange={setOpen}
          modelPickerIconClassName={undefined}
          getModelDisabledReason={() => null}
        />
      </div>
    );
  }

  await using screen = await render(<ControlledBar />);
  const committed = screen.getByRole("status", { name: "Committed" });
  const multiStatus = screen.getByRole("status", { name: "Multi" });
  const trigger = screen.container.querySelector<HTMLButtonElement>(
    '[data-chat-provider-model-picker="true"]',
  )!;

  // 1. From row index 1 (Gemini 4 Carbon), switching to Codex previews row 0 (GPT 6.3 Astra),
  //    does NOT inherit stale highlight onto row 1 (GPT-5.4), and fits all 7 levels without clipping.
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  const ultra = page.getByRole("radio", { name: "Ultra" });
  const persistent = page.getByRole("radio", { name: "Persistent" });
  await expect.element(ultra).toBeVisible();
  await expect.element(persistent).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /GPT-5\.4/ }))
    .not.toHaveAttribute("data-highlighted");

  const effortViewport = document.querySelector<HTMLElement>(
    '[data-model-picker-effort] [data-slot="scroll-area-viewport"]',
  )!;
  expect(persistent.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    effortViewport.getBoundingClientRect().bottom + 1,
  );

  // Pointer hover over GPT-5.4 never hijacks the effort preview or keyboard highlight.
  await userEvent.hover(page.getByRole("option", { name: /GPT-5\.4/ }));
  await expect.element(persistent).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /GPT-5\.4/ }))
    .not.toHaveAttribute("data-highlighted");

  // Direct controlled close (bypassing Popover's onOpenChange) must drop any stale preview
  // and leave the committed model untouched.
  await act(() => {
    forceClosePicker();
  });
  await expect.element(page.getByPlaceholder("Search models...")).not.toBeInTheDocument();
  await expect
    .element(committed)
    .toHaveTextContent("antigravity:gemini-4-carbon:thought_level=xhigh");
  await userEvent.click(trigger);
  await expect.element(page.getByRole("radio", { name: "Extra High" })).toBeVisible();
  await expect.element(persistent).not.toBeInTheDocument();

  // Browsing to another tab and pressing Escape preserves the committed model.
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(persistent).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByPlaceholder("Search models...")).not.toBeInTheDocument();
  await expect
    .element(committed)
    .toHaveTextContent("antigravity:gemini-4-carbon:thought_level=xhigh");

  const closeAndReset = async () => {
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByPlaceholder("Search models...")).not.toBeInTheDocument();
    await act(() => {
      resetToCarbon();
    });
  };

  // 2. From row index 1 (Gemini 4 Carbon), switching to a 1-model tab (Claude) previews it and Enter commits.
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Claude", exact: true }).click();
  await expect.element(page.getByRole("radio", { name: "Max" })).toBeVisible();
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(committed).toHaveTextContent("claudeAgent:claude-astra:");

  // 3. Reset to Gemini 4 Carbon (index 1), switch to Codex, hover GPT-5.4, ArrowRight still commits GPT 6.3 Astra.
  await closeAndReset();
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(persistent).toBeVisible();
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.hover(page.getByRole("option", { name: /GPT-5\.4/ }));
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(committed).toHaveTextContent("codex:gpt-6.3-astra:");

  // 4. Reset to Gemini 4 Carbon, switch to Codex, arrow down to GPT-5.4: previews aliased thread options
  //    ("5.4" -> High + Fast), and clicking Extra High commits GPT-5.4 while preserving serviceTier=priority.
  await closeAndReset();
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}");
  await expect
    .element(page.getByRole("option", { name: /GPT-5\.4/ }))
    .toHaveAttribute("data-highlighted", "");
  await expect
    .element(page.getByRole("radio", { name: "High" }))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(page.getByRole("radio", { name: "Fast" }))
    .toHaveAttribute("aria-checked", "true");
  await page.getByRole("radio", { name: "Extra High" }).click();
  await expect
    .element(committed)
    .toHaveTextContent("codex:gpt-5.4:reasoningEffort=xhigh,serviceTier=priority");

  // 5. Reset to Gemini 4 Carbon, switch to Codex, click Persistent directly: commits GPT 6.3 Astra + Persistent.
  await closeAndReset();
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await page.getByRole("radio", { name: "Persistent" }).click();
  await expect
    .element(committed)
    .toHaveTextContent(
      "codex:gpt-6.3-astra:reasoningEffort=persistent,cyberAccessProgram=standard",
    );

  // 6. Empty search directly from a previewed tab clears preview so Enter and ArrowRight never commit a hidden model.
  await closeAndReset();
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(persistent).toBeVisible();
  const emptySearch = page.getByPlaceholder("Search models...");
  await expect.element(emptySearch).toHaveFocus();
  await userEvent.type(emptySearch, "z");
  await expect.element(persistent).not.toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: "Extra High" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(committed)
    .toHaveTextContent("antigravity:gemini-4-carbon:thought_level=xhigh");
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(committed)
    .toHaveTextContent("antigravity:gemini-4-carbon:thought_level=xhigh");
  await expect.element(page.getByRole("radio", { name: "Extra High" })).toHaveFocus();

  // 7. Clearing search after arrowing to index 1 restores Codex Astra (not GPT-5.4), and narrowing search
  //    from GPT-5.4 to Astra updates preview to Astra.
  await closeAndReset();
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toHaveFocus();
  await userEvent.type(search, "astra");
  await expect.element(persistent).toBeVisible();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(persistent).not.toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: "Max" })).toBeVisible();
  await userEvent.clear(search);
  await expect.element(persistent).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(committed).toHaveTextContent("codex:gpt-6.3-astra:");

  await closeAndReset();
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  const narrowSearch = page.getByPlaceholder("Search models...");
  await expect.element(narrowSearch).toHaveFocus();
  await userEvent.type(narrowSearch, "gpt");
  await userEvent.keyboard("{ArrowDown}");
  await expect
    .element(page.getByRole("radio", { name: "Fast" }))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.type(narrowSearch, " 6.3");
  await expect.element(persistent).toBeVisible();
  await page.getByRole("radio", { name: "Persistent" }).click();
  await expect
    .element(committed)
    .toHaveTextContent(
      "codex:gpt-6.3-astra:reasoningEffort=persistent,cyberAccessProgram=standard",
    );

  // 8. Multi-model drafts disable preview: ArrowRight on either an unselected or already-selected
  //    secondary provider tab focuses existing effort and preserves Shift-clicked selections.
  await closeAndReset();
  await act(() => {
    enableMulti({ instanceId: claudeId, model: "claude-astra" });
  });
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Claude", exact: true }).click();
  await expect.element(page.getByRole("radio", { name: "Max" })).not.toBeInTheDocument();
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(multiStatus)
    .toHaveTextContent("antigravity:gemini-4-carbon,claudeAgent:claude-astra");
  await expect.element(page.getByRole("radio", { name: "Extra High" })).toHaveFocus();

  await closeAndReset();
  await act(() => {
    enableMulti();
  });
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Claude", exact: true }).click();
  await expect.element(page.getByRole("radio", { name: "Max" })).not.toBeInTheDocument();
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(multiStatus)
    .toHaveTextContent("antigravity:gemini-4-carbon,codex:gpt-6.3-astra");
  await expect.element(page.getByRole("radio", { name: "Extra High" })).toHaveFocus();
  await userEvent.click(page.getByPlaceholder("Search models..."));
  await userEvent.type(page.getByPlaceholder("Search models..."), "astra");
  await expect.element(page.getByRole("radio", { name: "Persistent" })).not.toBeInTheDocument();
  await page.getByRole("radio", { name: "High" }).click();
  await expect
    .element(multiStatus)
    .toHaveTextContent("antigravity:gemini-4-carbon,codex:gpt-6.3-astra");

  // 9. Narrow viewport (max-sm:h-74): switching tabs keeps sidebar reachable, fits Persistent, and scrolls for extra options.
  await closeAndReset();
  await page.viewport(414, 740);
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(page.getByRole("radio", { name: "Persistent" })).toBeVisible();
  const narrowViewport = document.querySelector<HTMLElement>(
    '[data-model-picker-effort] [data-slot="scroll-area-viewport"]',
  )!;
  expect(
    page.getByRole("radio", { name: "Persistent" }).element().getBoundingClientRect().bottom,
  ).toBeLessThanOrEqual(narrowViewport.getBoundingClientRect().bottom + 1);
  expect(narrowViewport.scrollHeight).toBeGreaterThan(narrowViewport.clientHeight);
  await page.getByRole("button", { name: "Antigravity", exact: true }).click();
  await expect.element(page.getByRole("radio", { name: "Extra High" })).toBeVisible();
});

it("keeps Enter as a no-op on unhighlighted single-model tabs when preview is disabled (Settings)", async () => {
  await page.viewport(1280, 800);
  const antigravityId = ProviderInstanceId.make("antigravity");
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const providerStatuses: ReadonlyArray<ServerProvider> = [
    {
      instanceId: antigravityId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
        { slug: "gemini-4-carbon", name: "Gemini 4 Carbon", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: claudeId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: "claude-astra", name: "GPT 6.3 Astra", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
  ];
  const entries = deriveProviderInstanceEntries(providerStatuses);
  const optionsByInstance = new Map(entries.map((entry) => [entry.instanceId, entry.models]));
  const onInstanceModelChange = vi.fn();

  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={antigravityId}
      model="gemini-4-neon"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={optionsByInstance}
      onInstanceModelChange={onInstanceModelChange}
    />,
  );

  // Starting on Gemini Neon, highlighting Carbon (index 1), then switching to 1-model Claude tab:
  // Enter must stay a no-op (matching base Settings behavior).
  await userEvent.click(screen.getByRole("button", { name: /Gemini 4 Neon/ }));
  const settingsSearch = page.getByPlaceholder("Search models...");
  await expect.element(settingsSearch).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expect
    .element(page.getByRole("option", { name: /Gemini 4 Carbon/ }))
    .toHaveAttribute("data-highlighted", "");
  await page.getByRole("button", { name: "Claude", exact: true }).click();
  await expect.element(settingsSearch).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(onInstanceModelChange).not.toHaveBeenCalled();

  // Typing multiple characters into search in a non-preview picker still commits the auto-highlighted match on Enter.
  await userEvent.type(settingsSearch, "astra");
  await userEvent.keyboard("{Enter}");
  expect(onInstanceModelChange).toHaveBeenCalledWith(claudeId, "claude-astra");
});

it("syncs server-thread single-select tabs, focus restoration, and legacy section toggles", async () => {
  await page.viewport(1280, 800);
  const environmentId = EnvironmentId.make("env-local");
  const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-server-preview"));
  const antigravityId = ProviderInstanceId.make("antigravity");
  const codexId = ProviderInstanceId.make("codex");
  const draftId = DraftId.make("draft-server-preview");

  const effortModel = (
    slug: string,
    name: string,
    optionId: string,
    levels: ReadonlyArray<readonly [string, string]>,
    isLegacy = false,
  ): ServerProviderModel => ({
    slug,
    name,
    isCustom: false,
    ...(isLegacy ? { isLegacy: true } : {}),
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: optionId,
          label: "Reasoning",
          type: "select",
          options: levels.map(([id, label], index) => ({
            id,
            label,
            ...(index === 0 ? { isDefault: true } : {}),
          })),
          currentValue: levels[0]![0],
        },
      ],
    }),
  });

  const providerStatuses: ReadonlyArray<ServerProvider> = [
    {
      instanceId: antigravityId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        effortModel("gemini-4-neon", "Gemini 4 Neon", "thought_level", [
          ["low", "Low"],
          ["high", "High"],
        ]),
        effortModel("gemini-4-carbon", "Gemini 4 Carbon", "thought_level", [
          ["low", "Low"],
          ["xhigh", "Extra High"],
        ]),
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: codexId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        effortModel("gpt-6.3-astra", "GPT 6.3 Astra", "reasoningEffort", [
          ["medium", "Medium"],
          ["persistent", "Persistent"],
        ]),
        effortModel("gpt-5.4", "GPT-5.4", "reasoningEffort", [
          ["medium", "Medium"],
          ["high", "High"],
        ]),
        effortModel(
          "gpt-5.3-codex",
          "GPT-5.3 Codex",
          "reasoningEffort",
          [
            ["minimal", "Minimal"],
            ["high", "High"],
          ],
          true,
        ),
      ],
      slashCommands: [],
      skills: [],
    },
  ];
  const entries = deriveProviderInstanceEntries(providerStatuses);
  const optionsByInstance = new Map(
    entries.map((entry) => [
      entry.instanceId,
      entry.models.map((model) => ({
        slug: model.slug,
        name: model.name,
        isCustom: model.isCustom,
        ...(model.isLegacy ? { isLegacy: true } : {}),
      })),
    ]),
  );
  const runtimeModeOptions = [
    { mode: "full-access" as const, ...runtimeModeConfig["full-access"] },
  ];

  let resetToCarbon = () => {};

  function ServerThreadBar() {
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState<{
      instanceId: ProviderInstanceId;
      model: string;
      options: ReadonlyArray<ProviderOptionSelection>;
    }>({
      instanceId: antigravityId,
      model: "gemini-4-carbon",
      options: [{ id: "thought_level", value: "xhigh" }],
    });
    resetToCarbon = () =>
      setActive({
        instanceId: antigravityId,
        model: "gemini-4-carbon",
        options: [{ id: "thought_level", value: "xhigh" }],
      });
    const activeEntry = entries.find((entry) => entry.instanceId === active.instanceId)!;
    return (
      <div className="pt-115">
        <output aria-label="Committed">{`${active.instanceId}:${active.model}:${active.options.map((o) => `${o.id}=${String(o.value)}`).join(",")}`}</output>
        <ComposerControlsBar
          environmentId={environmentId}
          workspaceCwd={null}
          routeKind="draft"
          routeThreadRef={threadRef}
          draftId={draftId}
          selectedProvider={activeEntry.driverKind}
          selectedInstanceId={active.instanceId}
          selectedModel={active.model}
          selectedProviderModels={activeEntry.models}
          composerModelOptions={{ [active.instanceId]: active.options }}
          reportedModelSelection={null}
          promptUltrathink="none"
          onPromptEdit={() => {}}
          settings={DEFAULT_UNIFIED_SETTINGS}
          providerStatuses={providerStatuses}
          permissionsShownInStrip={false}
          compatibleRuntimeMode="full-access"
          defaultRuntimeMode="full-access"
          compatibleRuntimeModeOptions={runtimeModeOptions}
          handleRuntimeModeChange={() => {}}
          composerControlsCollapsed={false}
          composerControlsHidden={false}
          restingHiddenBlockCount={0}
          iconOnlyBlockCount={0}
          showProviderUnavailable={false}
          providerSetupInstanceId={undefined}
          onOpenProviderSetup={() => {}}
          providerCatalogPending={false}
          isSendBusy={false}
          multipleModelsEnabled={false}
          multipleModelSelections={null}
          onMultipleModelSelectionsChange={() => {}}
          selectedModelSelection={{
            instanceId: active.instanceId,
            model: active.model,
            options: active.options,
          }}
          onProviderModelSelect={(instanceId, model, opts) =>
            setActive({
              instanceId,
              model,
              options: opts && "modelOptions" in opts ? (opts.modelOptions ?? []) : [],
            })
          }
          activeThreadModelSelection={null}
          selectedModelForPickerWithCustomFallback={active.model}
          lockedProvider={null}
          lockedContinuationGroupKey={null}
          providerInstanceEntries={entries}
          keybindings={[]}
          modelOptionsByInstance={optionsByInstance}
          terminalOpen={false}
          modelPickerOpen={open}
          onModelPickerOpenChange={setOpen}
          modelPickerIconClassName={undefined}
          getModelDisabledReason={() => null}
        />
      </div>
    );
  }

  await using screen = await render(<ServerThreadBar />);
  const committed = screen.getByRole("status", { name: "Committed" });
  const trigger = screen.container.querySelector<HTMLButtonElement>(
    '[data-chat-provider-model-picker="true"]',
  )!;
  const closeAndReset = async () => {
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByPlaceholder("Search models...")).not.toBeInTheDocument();
    await act(() => {
      resetToCarbon();
    });
  };

  // 1. Server-thread single-select (multipleModelsEnabled={false}): switching from index 1 (Carbon)
  //    to Codex never highlights GPT-5.4, previews Astra, and commits Astra on ArrowRight.
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(page.getByRole("radio", { name: "Persistent" })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /GPT-5\.4/ }))
    .not.toHaveAttribute("data-highlighted");
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(committed).toHaveTextContent("codex:gpt-6.3-astra:");

  // 2. Focus restoration (highlight GPT-5.4 -> ArrowLeft -> Enter on Codex -> Enter):
  //    visible highlight, effort preview, and Enter all stay on GPT-5.4.
  await closeAndReset();
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}");
  await expect
    .element(page.getByRole("option", { name: /GPT-5\.4/ }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("button", { name: "Codex", exact: true })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(search).toHaveFocus();
  await expect
    .element(page.getByRole("option", { name: /GPT-5\.4/ }))
    .toHaveAttribute("data-highlighted", "");
  await expect.element(page.getByRole("radio", { name: "Persistent" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await expect.element(committed).toHaveTextContent("codex:gpt-5.4:");

  // 3. Expanding Show more highlights the revealed legacy model and commits it on second Enter;
  //    collapsing Show less immediately reconciles preview away from the hidden legacy model.
  await closeAndReset();
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
  await expect
    .element(page.getByRole("option", { name: /GPT-5\.3 Codex/ }))
    .toHaveAttribute("data-highlighted", "");
  await expect.element(page.getByRole("radio", { name: /Minimal/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(committed).toHaveTextContent("codex:gpt-5.3-codex:");

  await closeAndReset();
  await userEvent.click(trigger);
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
  await expect.element(page.getByRole("radio", { name: /Minimal/ })).toBeVisible();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(page.getByRole("radio", { name: /Minimal/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: "Persistent" })).toBeVisible();
  await page.getByRole("radio", { name: "Persistent" }).click();
  await expect
    .element(committed)
    .toHaveTextContent("codex:gpt-6.3-astra:reasoningEffort=persistent");
});

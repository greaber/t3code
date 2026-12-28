import { describe, expect, it } from "vite-plus/test";
import { projectsWithRepository } from "./repositoryProjects.ts";

describe("projectsWithRepository", () => {
  const upstream = { canonicalKey: "github.com/company/app" };
  const fork = { canonicalKey: "github.com/acme/app" };
  const source = { ...upstream, origin: fork };
  const active = { repositoryIdentity: fork };
  const archived = { ...active, archivedAt: "2026-01-01T00:00:00Z" };
  const parent = { repositoryIdentity: upstream };

  it("recognizes the same fork with or without a configured upstream", () => {
    expect(projectsWithRepository([parent, active], source)).toEqual([active]);
    const withUpstream = { repositoryIdentity: source };
    expect(projectsWithRepository([parent, withUpstream], fork)).toEqual([withUpstream]);
  });

  it("prefers an active upstream to an archived fork", () => {
    expect(projectsWithRepository([archived, parent], source)).toEqual([parent]);
  });

  it("allows archived matches if no active match exists", () => {
    const unrelated = { repositoryIdentity: { canonicalKey: "github.com/other/app" } };
    expect(projectsWithRepository([unrelated, archived], source)).toEqual([archived]);
  });

  it("retains ambiguity among active checkouts of the same fork", () => {
    const second = { repositoryIdentity: source };
    expect(projectsWithRepository([archived, active, parent, second], source)).toEqual([
      active,
      second,
    ]);
  });

  it("ignores missing repository identities", () => {
    expect(projectsWithRepository([{}, { repositoryIdentity: null }], source)).toEqual([]);
  });
});

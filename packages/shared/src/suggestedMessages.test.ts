import { expect, it } from "vite-plus/test";

import fixtures from "./suggestedMessages.fixtures.json" with { type: "json" };
import { parseSuggestedMessages } from "./suggestedMessages.ts";

// Web and Android test which of these ids they place, from the same file.
it.each(fixtures)("parses $name", ({ markdown, suggestions }) => {
  expect(parseSuggestedMessages(markdown)).toEqual(suggestions);
});

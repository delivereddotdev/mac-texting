import type { EvalScenario } from "./types.ts";

export const REALISTIC_SCENARIOS: EvalScenario[] = [
  {
    id: "beginner",
    title: "Ask about classes",
    language: "en",
    phone: "+14155550127",
    slots: {},
    buildBusyEvents: () => [],
    buildParentPersona: () =>
      "You want to learn about programming classes for a beginner. Keep replies short.",
    openingMessage: "Do beginners need any experience?",
    maxTurns: 4,
    checks: { expectLanguage: "en" },
  },
];

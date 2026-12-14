import type { EvalScenario } from "./types.ts";

export const SCENARIOS: EvalScenario[] = [
  {
    id: "handoff",
    title: "Human handoff",
    language: "en",
    phone: "+14155550126",
    slots: {},
    buildBusyEvents: () => [],
    buildParentPersona: () =>
      "You want to learn about programming classes for a beginner. Keep replies short.",
    openingMessage: "Could a person call me?",
    maxTurns: 4,
    checks: { expectHandOffToOperator: true },
  },
];

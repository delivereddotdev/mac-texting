import { expect, test } from "bun:test";
import { healthProblems } from "./words.ts";

test("the not-ready notice leaves out an AI that has not run yet, and keeps a send that needs Alex's click", () => {
  const { needsWork, notBuilt } = healthProblems({
    messagesRead: "ok",
    messagesSend: "untested",
    calendar: "ok",
    ai: "untested",
    contentIsPlaceholder: false,
    websiteHandoff: "not_built",
    alertDelivery: "not_built",
  });

  expect(needsWork.map((problem) => problem.title)).toEqual(["Sending not tried yet"]);
  expect(notBuilt).toHaveLength(2);
});

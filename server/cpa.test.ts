import { expect, it } from "vitest";
import { readableMessage } from "./cpa";

it("extracts the human message from a stored provider error body", () => {
  expect(readableMessage('{"type":"error","error":{"type":"rate_limit_error","message":"Please try again later."}}')).toBe("Please try again later.");
  expect(readableMessage('{"error":"boom"}')).toBe("boom");
  expect(readableMessage("plain text")).toBe("plain text");
  expect(readableMessage(null)).toBeNull();
  expect(readableMessage("{not json")).toBe("{not json");
});

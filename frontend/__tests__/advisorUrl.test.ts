import { describe, expect, it } from "vitest";
import { advisorPath, sessionIdFromPath } from "@/app/ai-advisor/AiAdvisorClient";

describe("/ai-advisor/{id} URL helpers", () => {
  const id = "0911c310-31cd-43c2-a705-67770bd074df";
  it("builds and parses the conversation URL", () => {
    expect(advisorPath(id)).toBe(`/ai-advisor/${id}`);
    expect(advisorPath(undefined)).toBe("/ai-advisor");
    expect(sessionIdFromPath(`/ai-advisor/${id}`)).toBe(id);
    expect(sessionIdFromPath(`/ai-advisor/${id}/`)).toBe(id);
    expect(sessionIdFromPath("/ai-advisor")).toBeUndefined();
    expect(sessionIdFromPath("/ai-advisor/a/b")).toBeUndefined();
  });
});

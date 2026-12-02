import React from "react";
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import PersonCard, {
  extractPersonId,
  extractPersonName,
} from "@/app/tra-cuu-ai/components/PersonCard";
import type {
  CandidatePerson,
  ChatRequestBody,
  PersonProfileData,
  StructuredAnswerPayload,
} from "@/types/ai-advisor";

function buildCandidateSelectionRequest(
  candidate: CandidatePerson,
  sessionId?: string,
): ChatRequestBody {
  return {
    message: `Tôi muốn hỏi về ${candidate.display_name}`,
    selected_person_id: candidate.person_id,
    ...(sessionId ? { session_id: sessionId } : {}),
  };
}

describe("DisambiguationHelper — FIX-02 Contract & PersonCard Links", () => {
  it("supports ChatRequestBody candidate selection contract with selected_person_id", () => {
    const candidate: CandidatePerson = {
      person_id: "0911c310-31cd-43c2-a705-67770bd074df",
      display_name: "Phạm Phú Điều",
      generation: 1,
      branch: "Thủy Tổ",
      is_deceased: true,
    };

    const payload: StructuredAnswerPayload = {
      type: "disambiguation",
      message: "Tìm thấy nhiều thành viên trùng tên.",
      candidates: [candidate],
    };

    expect(payload.type).toBe("disambiguation");
    expect(payload.candidates).toHaveLength(1);

    const requestBody = buildCandidateSelectionRequest(candidate, "sess-001");
    expect(requestBody).toEqual({
      message: "Tôi muốn hỏi về Phạm Phú Điều",
      selected_person_id: "0911c310-31cd-43c2-a705-67770bd074df",
      session_id: "sess-001",
    });
  });

  it("extracts id and name consistently for both PersonProfileData and CandidatePerson", () => {
    const profile: PersonProfileData = {
      id: "profile-id-1",
      full_name: "Phạm Phú Thứ",
    };
    const candidate: CandidatePerson = {
      person_id: "candidate-id-2",
      display_name: "Phạm Phú Sĩ",
    };

    expect(extractPersonId(profile)).toBe("profile-id-1");
    expect(extractPersonName(profile)).toBe("Phạm Phú Thứ");
    expect(extractPersonId(candidate)).toBe("candidate-id-2");
    expect(extractPersonName(candidate)).toBe("Phạm Phú Sĩ");
  });

  it("renders PersonCard links pointing to /dashboard/members/<id> and /dashboard/members?view=tree", () => {
    const person: PersonProfileData = {
      id: "0911c310-31cd-43c2-a705-67770bd074df",
      full_name: "Phạm Phú Điều",
      generation: 1,
      is_deceased: true,
    };

    render(React.createElement(PersonCard, { person, compact: true }));

    const profileLink = screen.getByRole("link", { name: /Xem hồ sơ/i });
    const treeLink = screen.getByRole("link", { name: /Xem cây gia phả/i });

    expect(profileLink).toHaveAttribute(
      "href",
      "/dashboard/members/0911c310-31cd-43c2-a705-67770bd074df",
    );
    expect(treeLink).toHaveAttribute("href", "/dashboard/members?view=tree");
  });
});

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AiAdvisorClient from "@/app/ai-advisor/AiAdvisorClient";
import type { ServerSessionRow } from "@/app/ai-advisor/types";

const PERSON = JSON.parse(
  readFileSync(path.resolve(__dirname, "fixtures/structured/person.json"), "utf8"),
) as { message: string };

const ROW: ServerSessionRow = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Ai là người đứng đầu tộc Phạm Phú?",
  pinned: false,
  archived: false,
  created_at: "2026-12-02T01:00:00.000Z",
  updated_at: "2026-12-02T01:00:00.000Z",
};

type Handler = (url: string, init?: RequestInit) => Promise<Response>;
let chatHandler: Handler;
let sessionsList: ServerSessionRow[];
let chatBodies: Array<Record<string, unknown>>;
let archivedList: ServerSessionRow[];
let deletes: string[];
let listUrls: string[];
let sessionGet: (id: string) => Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** /api/chat that never answers until its request is aborted. */
const hangingChat: Handler = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });

const ndjson = (lines: unknown[]) =>
  new Response(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  });

beforeEach(() => {
  sessionsList = [];
  chatBodies = [];
  archivedList = [];
  deletes = [];
  listUrls = [];
  sessionGet = async () => json({ session: { messages: [] } });
  chatHandler = hangingChat;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/chat") {
        chatBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return chatHandler(url, init);
      }
      if (url.startsWith("/api/chat/sessions/")) {
        const id = decodeURIComponent(url.slice("/api/chat/sessions/".length));
        if (init?.method === "DELETE") deletes.push(id);
        if (!init?.method || init.method === "GET") return sessionGet(id);
        return json({ ok: true });
      }
      if (url.startsWith("/api/chat/sessions")) {
        listUrls.push(url);
        return json({ sessions: url.includes("archived=true") ? archivedList : sessionsList });
      }
      return json({}, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function ask(text: string) {
  fireEvent.change(screen.getByLabelText("Câu hỏi cho Trợ lý AI"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Gửi" }));
}

describe("AiAdvisorClient", () => {
  it("archive capability is sticky: archiving the last session or an empty search keeps “Đã lưu trữ”", async () => {
    render(<AiAdvisorClient serverSessions={[ROW]} firstName="Bảo" />);
    expect(screen.getByRole("button", { name: "Đã lưu trữ" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Tùy chọn cho/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Lưu trữ" }));
    await waitFor(() => expect(screen.queryByTitle(ROW.title!)).toBeNull());
    expect(screen.getByRole("button", { name: "Đã lưu trữ" })).toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "Tìm cuộc trò chuyện" }), {
      target: { value: "không có" },
    });
    await waitFor(() => expect(screen.getByText("Không tìm thấy cuộc trò chuyện nào.")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Đã lưu trữ" })).toBeInTheDocument();
  });

  it("old backend (rows without `pinned`) never shows the archive view", () => {
    const legacy: ServerSessionRow = { ...ROW };
    delete legacy.pinned;
    delete legacy.archived;
    render(<AiAdvisorClient serverSessions={[legacy]} firstName={null} />);
    expect(screen.queryByRole("button", { name: "Đã lưu trữ" })).toBeNull();
  });

  it("a stale turn aborted by “Cuộc trò chuyện mới” leaves nothing in the new conversation", async () => {
    render(<AiAdvisorClient serverSessions={[]} firstName="Bảo" />);
    ask("Phạm Phú Thứ là ai?");
    await screen.findByRole("status");
    fireEvent.click(screen.getByRole("button", { name: "Cuộc trò chuyện mới" }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByTestId("stopped")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Chào Bảo");
  });

  it("Stop before any text arrives marks the current turn “Đã dừng” and keeps it out of history", async () => {
    render(<AiAdvisorClient serverSessions={[]} firstName="Bảo" />);
    ask("Câu hỏi một");
    await screen.findByRole("status");
    fireEvent.click(screen.getByRole("button", { name: "Dừng" }));
    expect(await screen.findByTestId("stopped")).toBeInTheDocument();

    chatHandler = async () => ndjson([{ type: "text", delta: "Trả lời hai" }, { type: "done", sessionId: "x" }]);
    ask("Câu hỏi hai");
    await waitFor(() => expect(chatBodies).toHaveLength(2));
    // The stopped stub is never sent back upstream as an (empty) assistant turn.
    expect(chatBodies[1].messages).toEqual([{ role: "user", content: "Câu hỏi một" }]);
  });

  it("a new server session shows at once although the list refresh races the after() save", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      sessionsList = [ROW]; // the server has not saved the new turn yet
      chatHandler = async () => ndjson([{ type: "text", delta: "Trả lời" }, { type: "done", sessionId: "x" }]);
      render(<AiAdvisorClient serverSessions={[ROW]} firstName="Bảo" />);
      ask("Ngày giỗ cụ Phạm Phú Thứ?");
      // First refresh returns the old list (turn not saved yet): the optimistic row stays, once.
      const row = await screen.findByTitle("Ngày giỗ cụ Phạm Phú Thứ?");
      await waitFor(() => expect(chatBodies).toHaveLength(1));
      const id = chatBodies[0].session_id as string;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.getAllByTitle("Ngày giỗ cụ Phạm Phú Thứ?")).toHaveLength(1);
      expect(row.closest("[data-session-id]")).toHaveAttribute("data-session-id", id);

      // First settle (1.5s) still without it: kept, a slow save may still land.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });
      expect(screen.getByTitle("Ngày giỗ cụ Phạm Phú Thứ?")).toBeInTheDocument();
      // Last settle (7s) still without it: the save never happened, the row goes away.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5600);
      });
      await waitFor(() => expect(screen.queryByTitle("Ngày giỗ cụ Phạm Phú Thứ?")).toBeNull());
      expect(screen.getByTitle(ROW.title!)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the optimistic row is replaced by the saved row without duplicates", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      chatHandler = async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        sessionsList = [{ ...ROW, id: body.session_id, title: "Tiêu đề máy chủ" }, ROW];
        return ndjson([{ type: "text", delta: "Trả lời" }, { type: "done", sessionId: body.session_id }]);
      };
      render(<AiAdvisorClient serverSessions={[ROW]} firstName="Bảo" />);
      ask("Câu hỏi mới");
      expect(await screen.findByTitle("Tiêu đề máy chủ")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7200);
      });
      expect(screen.getAllByTitle("Tiêu đề máy chủ")).toHaveLength(1);
      expect(screen.queryByTitle("Câu hỏi mới")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reload with every session archived: an archived-list probe brings back “Đã lưu trữ”", async () => {
    archivedList = [{ ...ROW, archived: true }];
    render(<AiAdvisorClient serverSessions={[]} firstName="Bảo" />);
    expect(await screen.findByRole("button", { name: "Đã lưu trữ" })).toBeInTheDocument();
    expect(listUrls).toEqual(["/api/chat/sessions?archived=true"]);
  });

  it("no archived probe when the archive is empty too, nor when the initial list proves the capability", async () => {
    const { unmount } = render(<AiAdvisorClient serverSessions={[]} firstName="Bảo" />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("button", { name: "Đã lưu trữ" })).toBeNull();
    unmount();
    listUrls = [];
    render(<AiAdvisorClient serverSessions={[ROW]} firstName="Bảo" />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(listUrls).toEqual([]);
  });

  it("a pending row deleted before the slow save lands is deleted again when it shows up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      sessionsList = [ROW];
      chatHandler = async () => ndjson([{ type: "text", delta: "Trả lời" }, { type: "done", sessionId: "x" }]);
      render(<AiAdvisorClient serverSessions={[ROW]} firstName="Bảo" />);
      ask("Câu hỏi lưu chậm");
      await screen.findByTitle("Câu hỏi lưu chậm");
      const id = chatBodies[0].session_id as string;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      const row = screen.getByTitle("Câu hỏi lưu chậm").closest("[data-session-id]") as HTMLElement;
      fireEvent.click(within(row).getByRole("button", { name: /Tùy chọn cho/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Xóa cuộc trò chuyện/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Xóa" }));
      await waitFor(() => expect(deletes).toEqual([id]));
      expect(screen.queryByTitle("Câu hỏi lưu chậm")).toBeNull();

      // after() finally saves it (slow persistence): the settle refresh must not bring it back.
      sessionsList = [{ ...ROW, id, title: "Câu hỏi lưu chậm" }, ROW];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });
      await waitFor(() => expect(deletes).toEqual([id, id]));
      expect(screen.queryByTitle("Câu hỏi lưu chậm")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("selecting A then B quickly: A's late response never replaces B's thread", async () => {
    const A = { ...ROW, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Phiên A" };
    const B = { ...ROW, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", title: "Phiên B" };
    let releaseA!: () => void;
    const thread = (q: string) => json({ session: { messages: [{ role: "user", content: q }, { role: "assistant", content: `Đáp ${q}` }] } });
    sessionGet = (id) =>
      id === A.id ? new Promise((r) => (releaseA = () => r(thread("câu A")))) : Promise.resolve(thread("câu B"));
    render(<AiAdvisorClient serverSessions={[A, B]} firstName="Bảo" />);
    fireEvent.click(screen.getByTitle("Phiên A"));
    fireEvent.click(screen.getByTitle("Phiên B"));
    expect(await screen.findByText("Đáp câu B")).toBeInTheDocument();
    await act(async () => {
      releaseA();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByText("Đáp câu A")).toBeNull();
    expect(screen.getByText("Đáp câu B")).toBeInTheDocument();
  });

  it("Stop during the reveal finishes it: full answer and card, no “Đã dừng”", async () => {
    chatHandler = async () =>
      ndjson([
        { type: "agent_step", step: "parsing", label: "Phân tích câu hỏi" },
        { type: "text", delta: PERSON.message },
        { type: "structured", payload: PERSON },
        { type: "done", sessionId: "x" },
      ]);
    render(<AiAdvisorClient serverSessions={[]} firstName="Bảo" />);
    ask("Phạm Phú Thần Chủ Mẫu là ai?");
    await waitFor(() => expect(document.querySelector('[data-role="assistant"]')).not.toBeNull());
    const stopButton = screen.queryByRole("button", { name: "Dừng" });
    if (stopButton) fireEvent.click(stopButton);
    const answer = document.querySelector('[data-role="assistant"]') as HTMLElement;
    expect(await within(answer).findByTestId("person-card")).toBeInTheDocument();
    expect(answer).toHaveTextContent("Giỗ ngày 24 tháng 11 âm lịch.");
    expect(screen.queryByTestId("stopped")).toBeNull();
  });
});

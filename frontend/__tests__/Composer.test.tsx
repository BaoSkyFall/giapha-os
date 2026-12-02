import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import Composer from "@/app/ai-advisor/components/Composer";

function setup(busy = false) {
  const props = { onSend: vi.fn(), onStop: vi.fn(), onModeChange: vi.fn() };
  render(<Composer mode="genealogy" busy={busy} placeholder="Hỏi" {...props} />);
  const input = screen.getByLabelText("Câu hỏi cho Trợ lý AI");
  return { ...props, input };
}

describe("Composer", () => {
  it("Enter sends the trimmed text and clears the box", () => {
    const { input, onSend } = setup();
    fireEvent.change(input, { target: { value: "  Phạm Phú Thứ là ai?  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("Phạm Phú Thứ là ai?");
    expect(input).toHaveValue("");
  });

  it("IME guard: Enter while composing (isComposing / keyCode 229) does not send", () => {
    const { input, onSend } = setup();
    fireEvent.change(input, { target: { value: "Phạm Phú" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue("Phạm Phú");
  });

  it("Shift+Enter does not send", () => {
    const { input, onSend } = setup();
    fireEvent.change(input, { target: { value: "dòng 1" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("mode chips are a radio group", () => {
    const { onModeChange } = setup();
    expect(screen.getByRole("radio", { name: "Tra cứu gia phả" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "Lịch âm" }));
    expect(onModeChange).toHaveBeenCalledWith("lunar");
  });

  it("busy: Send becomes Stop", () => {
    const { onStop } = setup(true);
    expect(screen.queryByRole("button", { name: "Gửi" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dừng" }));
    expect(onStop).toHaveBeenCalled();
  });
});

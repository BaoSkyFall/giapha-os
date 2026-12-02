/**
 * IME-safe Enter handling for the chat composer.
 *
 * While a Vietnamese/CJK IME is composing, the Enter that confirms a candidate must not
 * submit the message. Browsers report this via `isComposing` (on the native event), and
 * Safari/older Chromium also send keyCode 229 for the confirming keydown.
 */
export interface ImeKeyEventLike {
  key?: string;
  shiftKey?: boolean;
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

export function isImeComposing(e: ImeKeyEventLike): boolean {
  return (
    e.isComposing === true ||
    e.nativeEvent?.isComposing === true ||
    e.keyCode === 229 ||
    e.nativeEvent?.keyCode === 229
  );
}

/** True for a plain Enter (no Shift) that is not part of an IME composition. */
export function shouldSubmitOnEnter(e: ImeKeyEventLike): boolean {
  return e.key === "Enter" && !e.shiftKey && !isImeComposing(e);
}

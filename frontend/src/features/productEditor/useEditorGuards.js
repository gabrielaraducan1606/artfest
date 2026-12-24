// src/features/productEditor/useEditorGuards.js
//
// Protecții comune ale editorului de produs:
//   - useBeforeUnloadGuard: avertizarea browserului la reîncărcare / închiderea tabului cu modificări nesalvate;
//   - useKeyboardOpen: pe telefon, tastatura deschisă (un câmp de text are focus) -> bara de jos se ascunde,
//     ca să nu acopere câmpul. Pe desktop întoarce mereu false.
import { useEffect, useState } from "react";

export function useBeforeUnloadGuard(active) {
  useEffect(() => {
    if (!active || typeof window === "undefined") return undefined;
    const onBeforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = "";
      return "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [active]);
}

const TEXT_INPUT = /^(text|search|email|tel|url|number|password|date)$/i;

export function isTextEntry(element) {
  if (!element) return false;
  if (element.tagName === "TEXTAREA") return true;
  if (element.isContentEditable) return true;
  if (element.tagName === "INPUT") return TEXT_INPUT.test(element.type || "text");
  return false;
}

export function useKeyboardOpen({ maxWidth = 820 } = {}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return undefined;
    const narrow = () => window.matchMedia?.(`(max-width: ${maxWidth}px)`)?.matches === true;
    const update = () => setOpen(narrow() && isTextEntry(document.activeElement));
    // focusout: elementul nou primește focus după eveniment
    const onFocusOut = () => setTimeout(update, 0);
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", onFocusOut);
    window.addEventListener("resize", update);
    return () => {
      document.removeEventListener("focusin", update);
      document.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("resize", update);
    };
  }, [maxWidth]);
  return open;
}

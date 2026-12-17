export type ToastTone = "sage" | "amber" | "rose" | "blue";

export interface ToastItem {
  id: string;
  tone: ToastTone;
  text: string;
  durationMs: number;
}

type Listener = (items: ToastItem[]) => void;

let items: ToastItem[] = [];
const listeners = new Set<Listener>();

function emit() {
  for (const fn of listeners) fn(items);
}

export function subscribeToasts(fn: Listener): () => void {
  listeners.add(fn);
  fn(items);
  return () => {
    listeners.delete(fn);
  };
}

export function dismissToast(id: string) {
  if (!items.some((t) => t.id === id)) return;
  items = items.filter((t) => t.id !== id);
  emit();
}

export function pushToast(tone: ToastTone, text: string, durationMs = 3800) {
  const clean = text.trim();
  if (!clean) return;
  const id = `toast_${Date.now()}_${Math.random().toString(16).slice(2, 7)}`;
  items = [...items.slice(-3), { id, tone, text: clean, durationMs }];
  emit();
}

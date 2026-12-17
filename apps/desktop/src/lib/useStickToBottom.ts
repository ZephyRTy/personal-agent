import { useCallback, useEffect, useRef, useState } from "react";

const BOTTOM_THRESHOLD_PX = 96;

/**
 * Keeps a scrollable stream anchored to the bottom only while the user is already near the bottom.
 * Prevents background refresh events from hijacking the user's scroll position when reading history.
 */
export function useStickToBottom(depKey: string | number) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const [showJumpButton, setShowJumpButton] = useState(false);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance <= BOTTOM_THRESHOLD_PX;
    pinnedRef.current = nearBottom;
    setShowJumpButton(!nearBottom && el.scrollHeight > el.clientHeight + 160);
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    pinnedRef.current = true;
    setShowJumpButton(false);
    bottomRef.current?.scrollIntoView({ behavior, block: "end" });
  }, []);

  useEffect(() => {
    if (pinnedRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [depKey]);

  return {
    scrollRef,
    bottomRef,
    showJumpButton,
    handleScroll,
    scrollToBottom,
  };
}

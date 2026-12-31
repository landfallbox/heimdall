import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, MotionConfig } from "motion/react";
import { getDesktopApi } from "../desktop-api.ts";
import { cn } from "../lib/utils.ts";
import type { InboxSessionItem } from "../types.ts";

function dotColor(source: string): string {
  if (source === "copilot") return "bg-sky-500 shadow-[0_0_6px_rgba(14,165,233,0.55)] dark:bg-sky-400 dark:shadow-[0_0_7px_rgba(56,189,248,0.7)]";
  if (source === "antigravity") return "bg-violet-500 shadow-[0_0_6px_rgba(139,92,246,0.55)] dark:bg-violet-400 dark:shadow-[0_0_7px_rgba(167,139,250,0.7)]";
  if (source === "codex") return "bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.55)] dark:bg-emerald-400 dark:shadow-[0_0_7px_rgba(52,211,153,0.7)]";
  return "bg-slate-400";
}

export function InboxCapsuleView() {
  const [items, setItems] = useState<InboxSessionItem[]>([]);
  const [pulseSeq, setPulseSeq] = useState(0);
  const prevCountRef = useRef(0);
  const dragRef = useRef<{ startX: number; startY: number; winX: number; winY: number; moved: boolean } | null>(null);

  useEffect(() => {
    const api = getDesktopApi();
    let mounted = true;
    const apply = (nextItems: InboxSessionItem[]) => {
      if (!mounted) return;
      if (nextItems.length > prevCountRef.current) {
        setPulseSeq((k) => k + 1);
      }
      prevCountRef.current = nextItems.length;
      setItems(nextItems);
    };
    void api.getInboxState().then((state) => apply(state.items)).catch(() => null);
    const unsub = api.onInboxChanged?.((state) => apply(state.items));
    return () => {
      mounted = false;
      unsub?.();
    };
  }, []);

  const uniqueSources = useMemo(() => {
    const seen: string[] = [];
    for (const item of items) {
      if (!seen.includes(item.source)) {
        seen.push(item.source);
      }
      if (seen.length >= 3) break;
    }
    return seen;
  }, [items]);

  const handlePointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    dragRef.current = {
      startX: event.screenX,
      startY: event.screenY,
      winX: window.screenX,
      winY: window.screenY,
      moved: false,
    };
  };

  const handlePointerMove = (event: React.PointerEvent) => {
    const state = dragRef.current;
    if (!state || event.buttons !== 1) return;
    const dx = event.screenX - state.startX;
    const dy = event.screenY - state.startY;
    if (!state.moved && Math.hypot(dx, dy) > 5) {
      state.moved = true;
    }
    if (state.moved) {
      void getDesktopApi().moveInboxCapsule(state.winX + dx, state.winY + dy).catch(() => null);
    }
  };

  const handlePointerUp = () => {
    const state = dragRef.current;
    dragRef.current = null;
    if (state && !state.moved) {
      void getDesktopApi().toggleInboxPopup("capsule").catch(() => null);
    }
  };

  const count = items.length;

  return (
    <MotionConfig reducedMotion="user">
    <div className="flex h-screen w-screen items-center justify-center bg-transparent p-3 select-none">
      <motion.button
        key="capsule"
        type="button"
        layout
        initial={{ opacity: 0, scale: 0.88 }}
        animate={
          pulseSeq > 0
            ? { opacity: 1, scale: [1, 1.04, 1] }
            : { opacity: 1, scale: 1 }
        }
        whileHover={{ scale: 1.04 }}
        whileTap={{ scale: 0.95 }}
        transition={{
          layout: { type: "spring", stiffness: 400, damping: 24 },
          scale: { duration: 0.24, ease: [0.16, 1, 0.3, 1] },
          opacity: { duration: 0.18 },
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        title="点击展开收件箱，按住拖动位置"
        className={cn(
          "relative flex cursor-pointer items-center justify-center rounded-full border backdrop-blur-2xl transition-colors duration-[var(--motion-base)] ease-[var(--ease-standard)]",
          "border-black/[0.09] bg-white/88 text-foreground shadow-[0_8px_22px_rgba(15,23,42,0.16),0_2px_6px_rgba(15,23,42,0.08),inset_0_1px_0_rgba(255,255,255,0.92)]",
          "dark:border-white/[0.14] dark:bg-[#232328]/88 dark:text-white dark:shadow-[0_10px_28px_rgba(0,0,0,0.48),0_2px_8px_rgba(0,0,0,0.3),inset_0_1px_0_rgba(255,255,255,0.12)]",
          count === 0
            ? "size-[34px] opacity-65 hover:opacity-100"
            : "h-[34px] gap-2 px-3 opacity-96 hover:bg-white/96 dark:hover:bg-[#2c2c33]/96",
        )}
      >
        <AnimatePresence mode="wait" initial={false}>
          {count === 0 ? (
            <motion.span
              key="empty"
              initial={{ opacity: 0, rotate: -20, scale: 0.7 }}
              animate={{ opacity: 1, rotate: 0, scale: 1 }}
              exit={{ opacity: 0, rotate: 20, scale: 0.7 }}
              transition={{ duration: 0.16 }}
              className="text-[12px] leading-none text-muted-foreground dark:text-white/75"
            >
              ✦
            </motion.span>
          ) : (
            <motion.span
              key="items"
              initial={{ opacity: 0, scale: 0.85 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.85 }}
              transition={{ duration: 0.16 }}
              className="flex items-center gap-2"
            >
              <span className="flex items-center -space-x-1.5">
                {uniqueSources.map((src) => (
                  <motion.span
                    key={src}
                    layout
                    initial={{ scale: 0 }}
                    animate={{ scale: 1 }}
                    transition={{ type: "spring", stiffness: 520, damping: 24 }}
                    className={cn(
                      "size-2.5 rounded-full ring-[1.5px] ring-white/90 dark:ring-[#232328]",
                      dotColor(src),
                    )}
                  />
                ))}
              </span>
              <span className="font-mono text-[12px] font-semibold leading-none tabular-nums">
                {count > 99 ? "99+" : count}
              </span>
            </motion.span>
          )}
        </AnimatePresence>
      </motion.button>
    </div>
    </MotionConfig>
  );
}

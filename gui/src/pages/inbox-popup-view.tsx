import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { getDesktopApi } from "../desktop-api.ts";
import { cn } from "../lib/utils.ts";
import type { InboxSessionItem } from "../types.ts";

type AlignX = "left" | "center" | "right";
type AlignY = "top" | "bottom";

// Calibrated Dynamic Island spring parameters:
// Just a hair calmer and slower than the preview defaults (speed 1.0 -> 0.94, bounce 0.58 -> 0.54).
const SPEED_SCALE = 0.94;
const BOUNCE = 0.54;
const SPRING_W = { k: 420, d: 34 - BOUNCE * 15, m: 1.0 };
const SPRING_H = { k: 340, d: 30 - BOUNCE * 15, m: 1.05 };
const SPRING_O = { k: 500, d: 34, m: 1.0 };
const H_OPEN_DELAY_SEC = 0.085;

const CARD_WIDTH = 304;
const PILL_MIN = 30;
const ROW_HEIGHT = 40;
const PANEL_PAD_Y = 14;
const MAX_CARD_HEIGHT = 344;
const EMPTY_CARD_HEIGHT = 72;
const SHADOW_BLEED = 40; // 20px top + 20px bottom inside p-5

interface SpringState {
  x: number;
  v: number;
  target: number;
}

function stepSpring(s: SpringState, p: { k: number; d: number; m: number }, dt: number): number {
  const sub = 2;
  const h = dt / sub;
  for (let i = 0; i < sub; i += 1) {
    const f = -p.k * (s.x - s.target) - p.d * s.v;
    s.v += (f / p.m) * h;
    s.x += s.v * h;
  }
  return s.x;
}

function sourceMeta(source: string): { label: string; badge: string; dot: string } {
  if (source === "copilot") {
    return {
      label: "Copilot",
      badge: "bg-sky-500/12 text-sky-700 ring-1 ring-inset ring-sky-500/20 dark:bg-sky-400/15 dark:text-sky-300 dark:ring-sky-400/25",
      dot: "bg-sky-500 dark:bg-sky-400",
    };
  }
  if (source === "antigravity") {
    return {
      label: "AGY",
      badge: "bg-violet-500/12 text-violet-700 ring-1 ring-inset ring-violet-500/20 dark:bg-violet-400/15 dark:text-violet-300 dark:ring-violet-400/25",
      dot: "bg-violet-500 dark:bg-violet-400",
    };
  }
  if (source === "codex") {
    return {
      label: "Codex",
      badge: "bg-emerald-500/12 text-emerald-700 ring-1 ring-inset ring-emerald-500/20 dark:bg-emerald-400/15 dark:text-emerald-300 dark:ring-emerald-400/25",
      dot: "bg-emerald-500 dark:bg-emerald-400",
    };
  }
  return {
    label: source || "Agent",
    badge: "bg-slate-500/12 text-slate-700 ring-1 ring-inset ring-slate-500/20 dark:bg-slate-400/15 dark:text-slate-300 dark:ring-slate-400/25",
    dot: "bg-slate-400",
  };
}

function computeTargetCardHeight(count: number): number {
  if (count === 0) return EMPTY_CARD_HEIGHT;
  return Math.min(MAX_CARD_HEIGHT, count * ROW_HEIGHT + PANEL_PAD_Y);
}

export function InboxPopupView() {
  const [items, setItems] = useState<InboxSessionItem[]>([]);
  const [alignX, setAlignX] = useState<AlignX>("center");
  const [alignY, setAlignY] = useState<AlignY>("top");

  const cardRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Array<HTMLLIElement | null>>([]);
  const itemCountRef = useRef(0);
  const alignYRef = useRef<AlignY>("top");
  const animRef = useRef<{
    w: SpringState;
    h: SpringState;
    o: SpringState;
    openAt: number;
    open: boolean;
  }>({
    w: { x: 0, v: 0, target: 1 },
    h: { x: 0, v: 0, target: 1 },
    o: { x: 0, v: 0, target: 1 },
    openAt: performance.now(),
    open: true,
  });

  itemCountRef.current = items.length;
  alignYRef.current = alignY;

  useEffect(() => {
    const api = getDesktopApi();
    let mounted = true;
    void api.getInboxState().then((state) => {
      if (mounted) setItems(state.items);
    }).catch(() => null);
    const unsubChanged = api.onInboxChanged?.((state) => {
      if (mounted) setItems(state.items);
    });
    const unsubVisibility = api.onInboxPopupVisibility?.((payload) => {
      if (!mounted) return;
      if (payload.alignX) setAlignX(payload.alignX);
      if (payload.alignY) setAlignY(payload.alignY);
      const a = animRef.current;
      if (payload.visible) {
        a.open = true;
        a.openAt = performance.now();
        // Tiny head-start so the very first frame is visibly emerging at the cursor with zero perceived lag.
        a.w.x = 0.08; a.w.v = 0; a.w.target = 1;
        a.h.x = 0.02; a.h.v = 0; a.h.target = 1;
        a.o.x = 0.35; a.o.v = 0; a.o.target = 1;
      } else {
        a.open = false;
        a.w.target = 0;
        a.h.target = 0;
        a.o.target = 0;
      }
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        void api.hideInboxPopup().catch(() => null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      mounted = false;
      unsubChanged?.();
      unsubVisibility?.();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(() => {
    const cardH = computeTargetCardHeight(items.length);
    void getDesktopApi().resizeInboxPopup(cardH + SHADOW_BLEED).catch(() => null);
  }, [items.length]);

  useEffect(() => {
    let rafId = 0;
    let lastTs = performance.now();
    const reduceMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

    const tick = (now: number) => {
      const rawDt = Math.min((now - lastTs) / 1000, 0.032);
      lastTs = now;
      const dt = rawDt * SPEED_SCALE;
      const a = animRef.current;
      const elapsed = ((now - a.openAt) / 1000) * SPEED_SCALE;

      let wp: number;
      let hp: number;
      let op: number;
      if (reduceMotionQuery.matches) {
        const target = a.open ? 1 : 0;
        a.w.x = target; a.w.v = 0;
        a.h.x = target; a.h.v = 0;
        a.o.x = target; a.o.v = 0;
        wp = target;
        hp = target;
        op = target;
      } else {
        // Two-stage Dynamic Island morph: width leads immediately, height follows slightly behind.
        const savedHTarget = a.h.target;
        if (a.open) {
          a.h.target = elapsed > H_OPEN_DELAY_SEC ? 1 : 0.02;
        } else {
          a.h.target = 0;
        }
        wp = stepSpring(a.w, SPRING_W, dt);
        hp = stepSpring(a.h, SPRING_H, dt);
        a.h.target = savedHTarget;
        op = stepSpring(a.o, SPRING_O, dt);
      }

      const cardEl = cardRef.current;
      if (cardEl) {
        const fullH = computeTargetCardHeight(itemCountRef.current);
        const curW = Math.max(PILL_MIN, PILL_MIN + (CARD_WIDTH - PILL_MIN) * Math.max(0, wp));
        const curH = Math.max(PILL_MIN, PILL_MIN + (fullH - PILL_MIN) * Math.max(0, hp));
        const radius = 16 + (1 - Math.min(1, Math.max(0, hp))) * 12;
        const opacity = Math.min(1, Math.max(0, op * 1.45));
        const dirY = alignYRef.current === "top" ? -4 : 4;

        cardEl.style.width = `${curW.toFixed(1)}px`;
        cardEl.style.height = `${curH.toFixed(1)}px`;
        cardEl.style.borderRadius = `${radius.toFixed(1)}px`;
        cardEl.style.opacity = opacity.toFixed(3);
        cardEl.style.transform = `translate3d(0, ${((1 - Math.max(0, hp)) * dirY).toFixed(2)}px, 0)`;

        const rows = rowRefs.current;
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          if (!row) continue;
          const rp = Math.min(1, Math.max(0, (hp - 0.32 - i * 0.075) / 0.45));
          row.style.opacity = rp.toFixed(3);
          row.style.transform = `translate3d(0, ${((1 - rp) * 10).toFixed(2)}px, 0) scale(${(0.96 + rp * 0.04).toFixed(3)})`;
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const handleJump = (id: string) => {
    void getDesktopApi().jumpToInboxSession(id).catch(() => null);
  };

  const handleRemove = (event: React.MouseEvent, id: string) => {
    event.stopPropagation();
    void getDesktopApi().removeInboxItem(id).then((next) => setItems(next.items)).catch(() => null);
  };

  const alignClass = cn(
    "flex h-screen w-screen bg-transparent p-5 select-none",
    alignX === "left" ? "justify-start" : alignX === "right" ? "justify-end" : "justify-center",
    alignY === "top" ? "items-start" : "items-end",
  );

  rowRefs.current.length = items.length;

  return (
    <div className={alignClass}>
      <div
        ref={cardRef}
        style={{
          width: `${PILL_MIN}px`,
          height: `${PILL_MIN}px`,
          opacity: 0,
          borderRadius: "28px",
          willChange: "width, height, border-radius, transform, opacity",
        }}
        className="overflow-hidden border border-black/[0.085] bg-white/96 shadow-[0_10px_22px_rgba(15,23,42,0.16),0_2px_6px_rgba(15,23,42,0.08),inset_0_1px_0_rgba(255,255,255,0.95)] backdrop-blur-2xl dark:border-white/[0.12] dark:bg-[#222227]/96 dark:shadow-[0_12px_24px_rgba(0,0,0,0.48),0_2px_8px_rgba(0,0,0,0.28),inset_0_1px_0_rgba(255,255,255,0.09)]"
      >
        {items.length === 0 ? (
          <div className="flex h-full w-full items-center justify-center text-[12.5px] text-muted-foreground">
            <span className="whitespace-nowrap">暂无会话</span>
          </div>
        ) : (
          <ul className="flex w-[304px] flex-col gap-0.5 p-1.5">
            {items.map((item, index) => {
              const meta = sourceMeta(item.source);
              const title = item.branch ? `${item.project} · ${item.branch}` : (item.project || "已完成会话");
              return (
                <li
                  key={item.id}
                  ref={(el) => {
                    rowRefs.current[index] = el;
                  }}
                  onClick={() => handleJump(item.id)}
                  title={item.summary || item.cwd || ""}
                  style={{ opacity: 0, willChange: "transform, opacity" }}
                  className="group flex h-[38px] shrink-0 cursor-pointer items-center gap-2.5 overflow-hidden rounded-lg px-2.5 transition-[background-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-primary/[0.08] active:scale-[0.985] active:duration-[var(--motion-instant)] dark:hover:bg-primary/[0.14]"
                >
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-[10.5px] font-semibold leading-tight",
                      meta.badge,
                    )}
                  >
                    <span className={cn("size-1.5 rounded-full", meta.dot)} />
                    <span>{meta.label}</span>
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium tracking-[-0.01em] text-foreground">
                    {title}
                  </span>
                  <button
                    type="button"
                    aria-label="移除"
                    onClick={(event) => handleRemove(event, item.id)}
                    className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 scale-95 transition-[opacity,background-color,color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] group-hover:scale-100 group-hover:opacity-100 hover:bg-destructive/12 hover:text-destructive active:scale-90"
                  >
                    <X size={11.5} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

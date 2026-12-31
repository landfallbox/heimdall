import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { getDesktopApi } from "../desktop-api.ts";
import { cn } from "../lib/utils.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

interface PathPillProps {
  path: string;
  placeholder?: string;
  className?: string;
}

const measureCanvas = typeof document !== "undefined" ? document.createElement("canvas") : null;

function measureTextWidth(text: string, font: string): number {
  const ctx = measureCanvas?.getContext("2d");
  if (!ctx) return text.length * 6.8;
  ctx.font = font;
  return ctx.measureText(text).width;
}

function fitPathWithLeadingEllipsis(path: string, maxWidth: number, font: string): string {
  if (!path || maxWidth <= 0) return path;
  if (measureTextWidth(path, font) <= maxWidth) {
    return path;
  }
  const ellipsis = "…";
  const budget = maxWidth - measureTextWidth(ellipsis, font);
  if (budget <= 0) return ellipsis;

  let lo = 1;
  let hi = path.length;
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const suffix = path.slice(path.length - mid);
    if (measureTextWidth(suffix, font) <= budget) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const tail = path.slice(path.length - best);
  return `${ellipsis}${tail}`;
}

/**
 * Scheme C (WinUI 3 SettingsCard right-aligned read-only path pill):
 * Expands to fill available horizontal space, truncates only from the left
 * with a clean leading ellipsis so the meaningful tail stays visible,
 * shows the full path on hover, and copies the full path on click.
 */
export function PathPill({ path, placeholder = "Loading…", className }: PathPillProps) {
  const [copied, setCopied] = useState(false);
  const [displayText, setDisplayText] = useState(path || placeholder);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const btn = buttonRef.current;
    if (!path || !container || !btn) {
      setDisplayText(path || placeholder);
      return;
    }

    const recompute = () => {
      const style = window.getComputedStyle(btn);
      const font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const avail = container.clientWidth - padX - 4;
      if (avail <= 0) {
        setDisplayText(path);
        return;
      }
      setDisplayText(fitPathWithLeadingEllipsis(path, avail, font));
    };

    recompute();
    const observer = new ResizeObserver(recompute);
    observer.observe(container);
    return () => observer.disconnect();
  }, [path, placeholder]);

  async function handleCopy() {
    if (!path) return;
    try {
      await getDesktopApi().writeClipboard(path);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <div ref={containerRef} className={cn("flex min-w-0 flex-1 justify-end", className)}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            ref={buttonRef}
            type="button"
            disabled={!path}
            onClick={() => void handleCopy()}
            aria-label={path ? `Copy path ${path}` : "Copy path"}
            className={cn(
              "inline-flex h-[26px] max-w-full cursor-pointer items-center gap-1 overflow-hidden rounded-sm border border-transparent bg-surface-recessed/85 px-2.5 font-mono text-[11px] leading-none whitespace-nowrap text-muted-foreground transition-[color,background-color,border-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:border-border hover:text-foreground active:scale-[0.97] active:duration-[var(--motion-instant)] disabled:cursor-default disabled:opacity-50 disabled:active:scale-100",
              copied && "border-success/35 bg-success-soft/60 text-success",
            )}
          >
            {copied && <Check size={11} className="shrink-0 animate-in zoom-in-75 fade-in-0 duration-[var(--motion-fast)]" />}
            <span className="whitespace-nowrap">{copied ? "Copied" : displayText}</span>
          </button>
        </TooltipTrigger>
        {path && (
          <TooltipContent side="top" className="max-w-[min(640px,88vw)] font-mono text-[11px] whitespace-nowrap overflow-hidden text-ellipsis">
            {copied ? "Copied to clipboard" : path}
          </TooltipContent>
        )}
      </Tooltip>
    </div>
  );
}

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "../lib/utils.ts";

interface EndpointRowProps {
  label: string;
  endpoint: string;
  displayValue?: string;
  onCopy: (endpoint: string, label: string) => void;
  compact?: boolean;
}

export function EndpointRow({ label, endpoint, displayValue, onCopy, compact = false }: EndpointRowProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  function handleCopy() {
    onCopy(endpoint, label);
    setCopied(true);
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1400);
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={`Copy ${label} endpoint: ${endpoint}`}
      aria-label={`Copy ${label} endpoint`}
      className={cn(
        "group flex min-w-0 cursor-pointer items-center rounded-lg border border-border/80 bg-surface-recessed/70 text-left transition-[background-color,border-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-surface-elevated active:scale-[0.985] active:duration-[var(--motion-instant)] focus-visible:outline-2 focus-visible:outline-ring",
        compact ? "gap-1.5 px-2.5 py-1.5" : "gap-2 px-3 py-2",
      )}
    >
      <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-[10.5px] font-semibold tracking-tight text-accent-ink">
        {label}
      </span>
      <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground/85" title={endpoint}>
        {displayValue || endpoint}
      </code>
      <span className="flex size-5 shrink-0 items-center justify-center rounded-xs text-muted-foreground transition-colors duration-[var(--motion-fast)] group-hover:text-foreground">
        {copied ? <Check size={12.5} className="text-success animate-in zoom-in-75 fade-in-0 duration-[var(--motion-fast)]" /> : <Copy size={12.5} />}
      </span>
    </button>
  );
}

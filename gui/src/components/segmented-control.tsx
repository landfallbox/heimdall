import { useId } from "react";
import { motion } from "motion/react";

import { cn } from "../lib/utils.ts";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

interface SegmentedControlProps<T extends string> {
  options: Array<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  size?: "sm" | "default";
  className?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  disabled = false,
  size = "default",
  className,
}: SegmentedControlProps<T>) {
  const layoutId = useId();
  return (
    <div
      className={cn(
        "flex w-full items-center gap-0.5 overflow-x-auto rounded-full border border-border/80 bg-surface-recessed p-1",
        className,
      )}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            disabled={disabled}
            onClick={() => onChange(option.value)}
            aria-pressed={active}
            className={cn(
              "relative flex-1 min-w-max cursor-pointer whitespace-nowrap rounded-full font-medium transition-[color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.97] active:duration-[var(--motion-instant)] disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100",
              size === "sm" ? "h-7 px-2.5 text-[11.5px]" : "h-7.5 px-3 text-xs",
              active ? "font-semibold text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {active && (
              <motion.span
                layoutId={layoutId}
                transition={{ type: "spring", stiffness: 520, damping: 42 }}
                className="absolute inset-0 rounded-full border border-border/80 bg-card"
              />
            )}
            <span className="relative z-10">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

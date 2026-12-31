import * as React from "react";

import { cn } from "../../lib/utils.ts";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-8 w-full min-w-0 rounded-lg border border-input bg-card px-3 py-1 text-[13px] text-foreground transition-[border-color,box-shadow,background-color] duration-[var(--motion-fast)] ease-[var(--ease-standard)] outline-none",
        "placeholder:text-muted-foreground/65",
        "hover:border-foreground/18 hover:bg-surface-elevated",
        "focus-visible:border-input focus-visible:border-b-primary focus-visible:bg-card focus-visible:shadow-[inset_0_-1.5px_0_0_var(--primary)]",
        "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-45",
        "read-only:cursor-default read-only:bg-surface-recessed read-only:text-muted-foreground",
        "aria-invalid:border-destructive aria-invalid:border-b-destructive aria-invalid:shadow-[inset_0_-1.5px_0_0_var(--destructive)]",
        className,
      )}
      {...props}
    />
  );
}

export { Input };

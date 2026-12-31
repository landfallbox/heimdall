import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import { cn } from "../../lib/utils.ts";

const Popover = PopoverPrimitive.Root;

const PopoverTrigger = PopoverPrimitive.Trigger;

const PopoverAnchor = PopoverPrimitive.Anchor;

function PopoverContent({ className, align = "center", sideOffset = 4, ...props }: React.ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        align={align}
        sideOffset={sideOffset}
        className={cn(
          "z-50 r-contain [--r-contain:var(--radius-2xl)] [--nest-gap:12px] corner-continuous border border-border bg-popover p-3 text-popover-foreground shadow-float outline-none",
          "data-[state=open]:animate-in data-[state=closed]:animate-out",
          "data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0",
          "data-[state=open]:zoom-in-95 data-[state=closed]:zoom-out-95",
          "data-[side=bottom]:data-[state=open]:slide-in-from-top-[6px] data-[side=bottom]:data-[state=closed]:slide-out-to-top-[4px]",
          "data-[side=top]:data-[state=open]:slide-in-from-bottom-[6px] data-[side=top]:data-[state=closed]:slide-out-to-bottom-[4px]",
          "data-[side=left]:data-[state=open]:slide-in-from-right-[6px] data-[side=left]:data-[state=closed]:slide-out-to-right-[4px]",
          "data-[side=right]:data-[state=open]:slide-in-from-left-[6px] data-[side=right]:data-[state=closed]:slide-out-to-left-[4px]",
          "data-[state=open]:duration-[var(--motion-base)] data-[state=open]:ease-[var(--ease-standard)]",
          "data-[state=closed]:duration-[var(--motion-exit)] data-[state=closed]:ease-[var(--ease-exit)]",
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}

const PopoverHeader = ({ className, ...props }: React.ComponentProps<"div">) => (
  <div className={className ? `flex flex-col gap-0.5 text-sm ${className}` : "flex flex-col gap-0.5 text-sm"} {...props} />
);

const PopoverTitle = ({ className, ...props }: React.ComponentProps<"h2">) => (
  <h2 className={className ? `font-semibold leading-none ${className}` : "font-semibold leading-none"} {...props} />
);

const PopoverDescription = ({ className, ...props }: React.ComponentProps<"p">) => (
  <p className={className ? `text-xs text-muted-foreground ${className}` : "text-xs text-muted-foreground"} {...props} />
);

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor, PopoverHeader, PopoverTitle, PopoverDescription };

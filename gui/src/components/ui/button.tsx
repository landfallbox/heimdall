import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../lib/utils.ts";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg text-[13px] font-medium transition-[color,background-color,border-color,box-shadow,filter,transform] duration-[var(--motion-base)] ease-[var(--ease-standard)] outline-none cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.97] active:duration-[var(--motion-instant)] active:ease-out disabled:pointer-events-none disabled:opacity-45 disabled:active:scale-100 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0",
  {
    variants: {
      variant: {
        default:
          "border border-transparent bg-primary text-primary-foreground hover:brightness-[1.06] dark:hover:brightness-[0.94] active:brightness-95",
        destructive:
          "border border-transparent bg-destructive text-destructive-foreground hover:brightness-95 active:brightness-90",
        outline:
          "border border-border bg-surface-elevated/85 text-foreground hover:bg-muted/75 active:bg-muted",
        secondary:
          "border border-border/70 bg-secondary/90 text-secondary-foreground hover:bg-muted/80 active:bg-muted",
        ghost: "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground active:bg-foreground/[0.08]",
        link: "text-accent-ink underline-offset-4 hover:underline active:scale-[0.985] active:opacity-75",
      },
      size: {
        default: "h-8 px-3.5 py-1.5 has-[>svg]:px-3",
        sm: "h-7.5 rounded-md px-3 text-xs has-[>svg]:px-2.5",
        xs: "h-6.5 rounded-md px-2.5 text-[11.5px] has-[>svg]:px-2",
        lg: "h-9 rounded-lg px-5 has-[>svg]:px-4",
        icon: "size-8 active:scale-[0.93]",
        "icon-sm": "size-7.5 rounded-md active:scale-[0.93]",
        "icon-xs": "size-6.5 rounded-md active:scale-[0.93]",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

const Button = React.forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }
>(({ className, variant, size, asChild = false, ...props }, ref) => {
  const Comp = asChild ? Slot : "button";

  return <Comp ref={ref} data-slot="button" className={cn(buttonVariants({ variant, size, className }))} {...props} />;
});
Button.displayName = "Button";

export { Button, buttonVariants };

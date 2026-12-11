import * as React from "react";
import * as SwitchPrimitive from "@radix-ui/react-switch";

import { cn } from "../../lib/utils.ts";

/** WinUI 3 ToggleSwitch：未开启为空心描边跑道，开启为 Windows 强调色实体跑道 */
function Switch({ className, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "peer group inline-flex h-[18px] w-9 shrink-0 cursor-pointer items-center rounded-full border outline-none transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45 [transform:translateZ(0)]",
        "data-[state=unchecked]:border-foreground/45 data-[state=unchecked]:bg-transparent hover:data-[state=unchecked]:bg-foreground/[0.05]",
        "data-[state=checked]:border-primary data-[state=checked]:bg-primary hover:data-[state=checked]:brightness-[1.06] dark:hover:data-[state=checked]:brightness-[0.94]",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block rounded-full transition-all duration-150",
          "size-2.5 translate-x-[3px] bg-foreground/65 group-hover:size-[11px]",
          "data-[state=checked]:size-3 data-[state=checked]:translate-x-[19px] data-[state=checked]:bg-primary-foreground",
        )}
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };

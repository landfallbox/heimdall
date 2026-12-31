import * as React from "react";
import * as SwitchPrimitive from "@radix-ui/react-switch";

import { cn } from "../../lib/utils.ts";

/** WinUI 3 ToggleSwitch：未开启为空心描边跑道，开启为 Windows 强调色实体跑道 */
function Switch({ className, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "peer group inline-flex h-[18px] w-9 shrink-0 cursor-pointer items-center rounded-full border outline-none transition-[background-color,border-color,filter] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45 [transform:translateZ(0)]",
        "data-[state=unchecked]:border-foreground/45 data-[state=unchecked]:bg-transparent hover:data-[state=unchecked]:bg-foreground/[0.05]",
        "data-[state=checked]:border-primary data-[state=checked]:bg-primary hover:data-[state=checked]:brightness-[1.06] dark:hover:data-[state=checked]:brightness-[0.94]",
        className,
      )}
      {...props}
    >
      {/* 类 Apple UISwitch：按住时贴靠外侧边界轻微横向伸展（~12%），松开后无回弹平滑滑动 */}
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block size-3 rounded-full transition-transform duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)]",
          "origin-left translate-x-[3px] scale-[0.833] bg-foreground/65 group-hover:scale-[0.9] group-active:scale-x-[1.08] group-active:scale-y-[0.833]",
          "data-[state=checked]:origin-right data-[state=checked]:translate-x-[19px] data-[state=checked]:scale-100 data-[state=checked]:bg-primary-foreground data-[state=checked]:group-active:scale-x-[1.14] data-[state=checked]:group-active:scale-y-100",
        )}
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };

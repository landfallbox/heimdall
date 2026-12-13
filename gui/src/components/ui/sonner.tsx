import { Toaster as Sonner, type ToasterProps } from "sonner";

import { cn } from "../../lib/utils.ts";

function Toaster({ theme = "system", ...props }: ToasterProps) {
  return (
    <Sonner
      theme={theme}
      className="toaster group"
      position="bottom-right"
      closeButton
      {...props}
    />
  );
}

export { Toaster, cn };

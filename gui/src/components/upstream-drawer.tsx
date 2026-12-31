import type { CSSProperties } from "react";
import { Sparkles, Plus } from "lucide-react";

import { VENDOR_PRESETS, type VendorPreset } from "../data/vendor-presets.ts";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.tsx";

export function VendorPresetDialog({
  open,
  onOpenChange,
  onSelectPreset,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectPreset: (preset: VendorPreset | null) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles size={16} className="text-accent-ink" />
            <span>Add Provider</span>
          </DialogTitle>
          <DialogDescription>
            Choose a provider preset or start with a blank OpenAI-compatible endpoint.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {VENDOR_PRESETS.map((preset, index) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => onSelectPreset(preset)}
              style={{ "--i": index } as CSSProperties}
              className="stagger-item group flex cursor-pointer flex-col gap-1 r-child border border-border bg-surface-recessed/50 p-3.5 text-left transition-[border-color,background-color,box-shadow,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:border-primary/40 hover:bg-surface-elevated hover:shadow-card active:scale-[0.98] active:duration-[var(--motion-instant)]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-foreground group-hover:text-accent-ink">{preset.label}</span>
                <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                  {preset.badge}
                </span>
              </div>
              <span className="text-[11px] text-muted-foreground">{preset.tagline}</span>
              <code className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground/80">{preset.baseUrl}</code>
            </button>
          ))}
        </div>

        <div className="flex items-center justify-between border-t border-border/70 pt-3">
          <span className="text-xs text-muted-foreground">Need a custom OpenAI-compatible gateway or proxy?</span>
          <Button type="button" variant="outline" size="sm" onClick={() => onSelectPreset(null)} className="rounded-full px-3.5">
            <Plus size={13} />
            <span>Custom / Blank</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

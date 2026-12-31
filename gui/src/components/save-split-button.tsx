import * as React from "react";
import { Check, ChevronDown, Loader2, Save } from "lucide-react";

import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";

export type SaveButtonAction = "save" | "saveAndEnable";

interface SaveSplitButtonProps {
  action: SaveButtonAction;
  onActionChange: (action: SaveButtonAction) => void;
  onSave: () => void | Promise<void>;
  onSaveAndEnable: () => void | Promise<void>;
  busy?: boolean;
  disabled?: boolean;
  emphasized?: boolean;
  saveTitle?: string;
  saveAndEnableTitle?: string;
}

const saveActions: Array<{ value: SaveButtonAction; label: string; description: string }> = [
  { value: "save", label: "Save", description: "Save details only" },
  { value: "saveAndEnable", label: "Save & Enable", description: "Save details and enable" },
];

export function SaveSplitButton({
  action,
  onActionChange,
  onSave,
  onSaveAndEnable,
  busy = false,
  disabled = false,
  emphasized = false,
  saveTitle = "Save to config.json (Ctrl+S)",
  saveAndEnableTitle = "Save details and enable",
}: SaveSplitButtonProps) {
  const [open, setOpen] = React.useState(false);
  const variant = emphasized ? "default" : "secondary";
  const isSaveAndEnable = action === "saveAndEnable";

  function runDefaultAction() {
    if (action === "save") {
      void onSave();
    } else {
      void onSaveAndEnable();
    }
  }

  return (
    <div className="relative inline-flex items-center">
      <Button
        type="button"
        size="xs"
        variant={variant}
        onClick={runDefaultAction}
        disabled={disabled || busy}
        title={isSaveAndEnable ? saveAndEnableTitle : saveTitle}
        className="h-7 rounded-r-none rounded-l-full pr-2.5 pl-3"
      >
        {busy ? <Loader2 className="animate-spin" size={12.5} /> : <Save size={12.5} />}
        <span>{isSaveAndEnable ? "Save & Enable" : "Save"}</span>
      </Button>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            size="xs"
            variant={variant}
            disabled={disabled || busy}
            aria-label="Choose default save action"
            title="Choose default save action"
            className="h-7 rounded-l-none rounded-r-full border-l border-l-black/15 px-1.5 dark:border-l-white/20"
          >
            <ChevronDown
              size={12.5}
              className={cn(
                "transition-transform duration-[var(--motion-base)] ease-[var(--ease-standard)]",
                open && "rotate-180",
              )}
            />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-64 p-1.5 text-xs [--nest-gap:6px]">
          <p className="px-2 py-1.5 text-[11px] font-medium text-muted-foreground">Default save button action</p>
          <div className="flex flex-col gap-0.5">
            {saveActions.map((option) => {
              const active = option.value === action;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => {
                    onActionChange(option.value);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex cursor-pointer items-center justify-between gap-2 r-child px-2 py-1.5 text-left transition-[background-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-muted/70 active:scale-[0.985] active:duration-[var(--motion-instant)]",
                    active && "bg-accent/25",
                  )}
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-foreground">{option.label}</span>
                    <span className="block text-[11px] text-muted-foreground">{option.description}</span>
                  </span>
                  {active && <Check size={12.5} className="shrink-0 text-accent-ink animate-in zoom-in-75 fade-in-0 duration-[var(--motion-fast)]" />}
                </button>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

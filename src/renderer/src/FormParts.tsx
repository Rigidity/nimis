import { Brain, Shield } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { EFFORT_LEVELS, type EffortLevel, modelOptions, PERMISSION_MODES, type PermissionMode } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { OptionSelect } from "./OptionSelect";

// Form pieces and buttons shared by the new-thread page, Settings, the sidebar and Schedules.

export function PermissionSelect(props: { value: PermissionMode; onChange: (mode: PermissionMode) => void; pill?: boolean }) {
  return <OptionSelect label="Permission mode" icon={<Shield className="size-3.5" />} options={PERMISSION_MODES} {...props} />;
}

export function EffortSelect(props: { value: EffortLevel; onChange: (effort: EffortLevel) => void; pill?: boolean }) {
  return <OptionSelect label="Reasoning effort" icon={<Brain className="size-3.5" />} options={EFFORT_LEVELS} {...props} />;
}

export function ModelSelect(props: { value: string; onChange: (model: string) => void }) {
  return <OptionSelect label="Model" options={modelOptions(props.value)} {...props} />;
}

export function FormPage({ title, subtitle, children }: { title: string; subtitle: ReactNode; children: ReactNode }) {
  return (
    <div className="overflow-y-auto pointer-coarse:overscroll-none">
      <div className="mx-auto flex w-full max-w-170 flex-col gap-5 px-6 pt-13 pb-10 max-md:px-4 max-md:pt-4">
        <header>
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="mt-1 text-muted-foreground">{subtitle}</p>
        </header>
        {children}
      </div>
    </div>
  );
}

/** One labelled setting inside a card. */
export function SettingRow({ id, title, description, children, stacked }: { id?: string; title: string; description: ReactNode; children: ReactNode; stacked?: boolean }) {
  return (
    <div className={cn("flex gap-6 px-4.5 py-4 not-first:border-t max-md:flex-col max-md:gap-2.5", stacked ? "flex-col gap-2.5" : "items-start")}>
      <div className="min-w-0 flex-1">
        <Label htmlFor={id} className="font-medium">
          {title}
        </Label>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className={stacked ? "w-full" : "w-70 shrink-0 max-md:w-full"}>{children}</div>
    </div>
  );
}

/** An icon-only button with a tooltip. */
export function IconButton({
  label,
  onClick,
  children,
  className,
  disabled,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={label} className={cn("text-muted-foreground", className)} onClick={onClick} disabled={disabled}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

"use client";

import { useState } from "react";
import { Check, ChevronDown, Layers } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import {
  ENVIRONMENT_SCOPES,
  SCOPE_ENV_COOKIE,
  writeScopeCookie,
  type EnvironmentScope
} from "@/lib/scope-cookies";

export function TopbarEnvPicker({
  defaultEnv = "Demo"
}: {
  defaultEnv?: EnvironmentScope;
}) {
  const [selected, setSelected] = useState<EnvironmentScope>(defaultEnv);

  const onSelect = (env: EnvironmentScope) => {
    setSelected(env);
    writeScopeCookie(SCOPE_ENV_COOKIE, env);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="flex items-center gap-1.5 rounded-md px-2 py-1 text-left text-sm transition-colors hover:bg-accent">
        <Layers className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-medium text-foreground">{selected}</span>
        <ChevronDown className="h-3 w-3 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-44">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Environment</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {ENVIRONMENT_SCOPES.map((env) => (
          <DropdownMenuItem
            key={env}
            onSelect={() => onSelect(env)}
            className="flex items-center justify-between gap-2"
          >
            <span>{env}</span>
            {env === selected && <Check className="h-3.5 w-3.5" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

"use client";

import { createContext, useContext } from "react";

export type ShellProject = {
  id: string;
  workspaceId?: string;
  ownerId?: string;
  slug: string;
  name: string;
  createdAt?: string;
};

export type ShellProjectsContextValue = {
  projects: ShellProject[];
  setProjects: React.Dispatch<React.SetStateAction<ShellProject[]>>;
};

const ShellProjectsContext = createContext<ShellProjectsContextValue | null>(null);

export function ShellProjectsProvider({
  value,
  children
}: {
  value: ShellProjectsContextValue;
  children: React.ReactNode;
}) {
  return <ShellProjectsContext.Provider value={value}>{children}</ShellProjectsContext.Provider>;
}

export function useShellProjects(): ShellProjectsContextValue {
  const value = useContext(ShellProjectsContext);
  if (!value) {
    throw new Error("useShellProjects must be used within AppShell.");
  }
  return value;
}

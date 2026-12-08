"use client";

import { QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { createHubQueryClient } from "@/lib/query/client";

export function HubQueryProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => createHubQueryClient());
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

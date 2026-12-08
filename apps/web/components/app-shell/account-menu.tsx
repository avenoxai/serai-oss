"use client";

import { useCallback, useEffect, useState } from "react";
import { Dices, LogOut } from "lucide-react";
import type { User } from "@supabase/supabase-js";
import { getBrowserSupabaseClient } from "@/lib/supabase-browser";
import { deriveAvatarSeed } from "@/lib/avatar-seed";
import { Avatar } from "@/components/ui/avatar";
import { PixelAvatar } from "@/components/ui/pixel-avatar";
import { Button } from "@/components/ui/button";
import { showErrorToast } from "@/components/ui-bits/lazy-toast";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";

export type AccountMenuIdentity = { email: string; seed: string };

// The avatar is generated from a stable seed: a user-chosen shuffle seed if one
// has been saved to their profile metadata, otherwise their immutable user id.
// This keeps the same critter across devices and sessions until they re-roll it.
function identityFrom(user: User | null): AccountMenuIdentity | null {
  if (!user?.email) return null;
  const seed = deriveAvatarSeed(user.id, user.user_metadata?.avatar_seed);
  return { email: user.email, seed };
}

// Signed-in identity + sign-out for the hub topbar. The server layout seeds the first render from
// the request-cached verified user, so hydration does not pay a duplicate browser auth.getUser()
// call. The auth subscription still keeps the menu coherent after sign-in/sign-out events.
export function AccountMenu({ initialIdentity = null }: { initialIdentity?: AccountMenuIdentity | null }) {
  const [identity, setIdentity] = useState<AccountMenuIdentity | null>(initialIdentity);
  const [shuffling, setShuffling] = useState(false);

  useEffect(() => {
    const supabase = getBrowserSupabaseClient();
    if (!supabase) return;

    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      setIdentity(identityFrom(session?.user ?? null));
    });
    return () => {
      sub.subscription.unsubscribe();
    };
  }, []);

  const shuffleAvatar = useCallback(async () => {
    const supabase = getBrowserSupabaseClient();
    if (!supabase) return;
    const previousIdentity = identity;
    const nextSeed = crypto.randomUUID();
    setShuffling(true);
    // Optimistic: swap the critter immediately, then persist to profile metadata.
    setIdentity((prev) => (prev ? { ...prev, seed: nextSeed } : prev));
    try {
      const { error } = await supabase.auth.updateUser({ data: { avatar_seed: nextSeed } });
      if (error) throw error;
    } catch {
      // Roll back to whatever the server last confirmed. If the recovery request also fails,
      // restore the exact pre-shuffle identity so the control never sticks in an optimistic state.
      try {
        const { data, error } = await supabase.auth.getUser();
        setIdentity(error ? previousIdentity : identityFrom(data.user));
      } catch {
        setIdentity(previousIdentity);
      }
      void showErrorToast("Avatar shuffle failed", {
        description: "Your previous avatar has been restored."
      });
    } finally {
      setShuffling(false);
    }
  }, [identity]);

  if (!identity) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="h-10 w-10 rounded-full p-0 md:h-8 md:w-8"
          aria-label="Account menu"
        >
          {/* The Button base sets [&_svg]:size-4, which would shrink the pixel-avatar svg and
              pin it to the top-left of the circle. Force it to fill the avatar instead. */}
          <Avatar className="h-7 w-7 [&_svg]:!size-full">
            <PixelAvatar seed={identity.seed} title="Your avatar" />
          </Avatar>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <div className="flex items-center gap-2.5 px-2 py-1.5">
          <Avatar className="h-9 w-9 shrink-0">
            <PixelAvatar seed={identity.seed} title="Your avatar" />
          </Avatar>
          <div className="min-w-0">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Signed in as</p>
            <p className="truncate text-sm font-medium text-foreground" title={identity.email}>
              {identity.email}
            </p>
          </div>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={shuffling}
          onSelect={(event) => {
            // Keep the menu open so the operator can re-roll a few times in a row.
            event.preventDefault();
            void shuffleAvatar();
          }}
          className="text-foreground"
        >
          <Dices className="h-4 w-4" />
          {shuffling ? "Shuffling…" : "Shuffle avatar"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <form action="/auth/signout" method="post">
          {/* asChild keeps the submit <button> as the rendered element (so the form still
              POSTs) while Radix gives it menuitem role + roving keyboard focus. */}
          <DropdownMenuItem asChild className="text-foreground">
            <button type="submit" className="w-full">
              <LogOut className="h-4 w-4" />
              Sign out
            </button>
          </DropdownMenuItem>
        </form>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

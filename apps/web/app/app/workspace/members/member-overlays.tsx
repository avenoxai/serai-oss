"use client";

// Click-only members surfaces, split out of members-client.tsx (C-WEB-first-load-js) so the Radix
// dialog, dropdown menu, popper and focus-guard code loads on first interaction instead of with the
// members route. members-client owns every piece of state and passes it in. It renders placeholder
// triggers with the same markup until the
// click that opens one of these, so the trigger buttons below must stay in step with them
// (pinned by test/members-overlays-lazy.test.ts).
import { ChevronDown, ShieldCheck, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";

type Position = { key: string; label: string; baseRole: string; status: string };

export function InviteMemberDialog<Role extends string>({
  open,
  onOpenChange,
  roles,
  role,
  onRoleChange,
  email,
  onEmailChange,
  positions,
  positionsStatus,
  onRetryPositions,
  positionKey,
  onPositionSelect,
  onInvite,
  inviting
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roles: readonly Role[];
  role: Role;
  onRoleChange: (role: Role) => void;
  email: string;
  onEmailChange: (email: string) => void;
  positions: Position[];
  positionsStatus: "loading" | "ready" | "error";
  onRetryPositions: () => void;
  positionKey: string | undefined;
  onPositionSelect: (position: Position) => void;
  onInvite: () => void;
  inviting: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button size="sm">
          <UserPlus className="h-4 w-4" />
          Invite
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Invite Member</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <Input
            value={email}
            onChange={(event) => onEmailChange(event.target.value)}
            placeholder="name@example.com"
            type="email"
          />
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">Role</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {roles.map((item) => (
                <Button
                  key={item}
                  type="button"
                  variant={role === item ? "default" : "outline"}
                  size="sm"
                  onClick={() => onRoleChange(item)}
                >
                  {item}
                </Button>
              ))}
            </div>
          </div>
          {positionsStatus === "loading" && <p role="status" className="text-xs text-muted-foreground">Loading positions…</p>}
          {positionsStatus === "error" && (
            <div role="alert" className="space-y-2">
              <p className="text-xs text-muted-foreground">Could not load positions. Retry, or invite without choosing a position.</p>
              <Button type="button" variant="outline" size="sm" onClick={onRetryPositions}>Retry positions</Button>
            </div>
          )}
          {positionsStatus === "ready" && positions.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">Position (optional) — sets the starting role and seat defaults</p>
              <div className="flex flex-wrap gap-2">
                {positions.map((position) => (
                  <Button
                    key={position.key}
                    type="button"
                    variant={positionKey === position.key ? "default" : "outline"}
                    size="sm"
                    onClick={() => onPositionSelect(position)}
                  >
                    {position.label}
                  </Button>
                ))}
              </div>
            </div>
          )}
          <Button type="button" onClick={onInvite} disabled={!email.trim() || inviting}>
            <UserPlus className="h-4 w-4" />
            Invite
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function MemberRoleMenu<Role extends string>({
  roles,
  currentRole,
  disabled,
  defaultOpen,
  onOpenChange,
  onRoleSelect
}: {
  roles: readonly Role[];
  currentRole: string;
  disabled: boolean;
  /** True for the row whose placeholder trigger was clicked: the menu opens as it mounts. */
  defaultOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onRoleSelect: (role: Role) => void;
}) {
  return (
    <DropdownMenu defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="h-8" disabled={disabled}>
          <ShieldCheck className="h-3.5 w-3.5" />
          Role
          <ChevronDown className="h-3.5 w-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-40">
        {roles.map((item) => (
          <DropdownMenuItem
            key={item}
            disabled={item === currentRole}
            onSelect={() => onRoleSelect(item)}
          >
            {item}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type MemberActionState = {
  role: string;
  status: string;
};

export function canChangeMemberRole(member: MemberActionState): boolean {
  return member.role !== "owner" && member.status !== "disabled";
}

export function canDisableMember(member: MemberActionState): boolean {
  return member.role !== "owner" && member.status !== "disabled";
}

export type PositionActionState = {
  source: string;
  status: string;
};

// Built-in system positions can be customised (which forks a workspace override) but
// the system definition itself is never edited or archived in place.
export function canEditPosition(position: PositionActionState): boolean {
  return position.status !== "archived";
}

export function canArchivePosition(position: PositionActionState): boolean {
  return position.source === "workspace" && position.status !== "archived";
}

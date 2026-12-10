import {
  RiDeleteBin6Line,
  RiLink,
  RiMailSendLine,
  RiMoreFill,
  RiUserAddLine,
  RiUserSettingsLine,
} from "@remixicon/react";
import { Badge } from "@repo/ui/components/reui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@repo/ui/components/ui/coss/avatar";
import { Button } from "@repo/ui/components/ui/coss/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@repo/ui/components/ui/coss/menu";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@repo/ui/components/ui/shad/item";
import { getInitials } from "@repo/ui/lib/utils";
import type { SentInvitation } from "@repo/contracts/dashboard";
import { useMutation, useSuspenseQueries } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { formatDistanceToNow } from "date-fns";
import { useState } from "react";
import { toast } from "sonner";
import { ConfirmAction } from "@/components/confirm-action";
import {
  SettingsCard,
  SettingsCardContent,
  SettingsCardDescription,
  SettingsCardHeader,
  SettingsCardTitle,
} from "@/components/settings/card";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@repo/ui/components/ui/coss/dialog";
import { authClient } from "@/lib/auth-client";
import { dashboard } from "@/lib/dashboard";
import { queries } from "@/lib/queries";
import { InvitationOutcome, InviteMember, invitationLink } from "./invite-member";

const ROLE_LABELS: Record<string, string> = { admin: "Admin", member: "Member", owner: "Owner" };

const roleLabel = (role: string) =>
  role
    .split(",")
    .map((part) => ROLE_LABELS[part] ?? part)
    .join(", ");

const rowClassName =
  "rounded-none border-t-0 border-r-0 border-l-0 bg-background px-4 py-3 last:border-b-0";

export function ProjectMembers() {
  const { orgSlug } = useParams({ from: "/_authd/$orgSlug" });
  const [{ data: me }, { data: organization }] = useSuspenseQueries({
    queries: [queries.session.me, queries.organizations.bySlug(orgSlug)],
  });
  const myMembership = organization.members.find((member) => member.userId === me.user.id);
  if (!myMembership) {
    return null;
  }
  const can = (
    permissions: Parameters<typeof authClient.organization.checkRolePermission>[0]["permissions"],
  ) => authClient.organization.checkRolePermission({ permissions, role: myMembership.role });
  const canInvite = can({ invitation: ["create"] });
  const isOwner = myMembership.role.split(",").includes("owner");

  // better-auth lists every invitation the Project has had; only open ones are shown.
  const invitations = organization.invitations
    .filter((invitation) => invitation.status === "pending")
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const members = [...organization.members].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );

  return (
    <SettingsCard>
      <SettingsCardHeader className="flex items-start justify-between gap-4">
        <div>
          <SettingsCardTitle>Members</SettingsCardTitle>
          <SettingsCardDescription>
            Everyone who can sign in to this Project. Admins and owners can invite people and change
            their roles.
          </SettingsCardDescription>
        </div>
        {canInvite && (
          <InviteMember render={<Button className="shrink-0" />}>
            <RiUserAddLine />
            Invite
          </InviteMember>
        )}
      </SettingsCardHeader>
      <SettingsCardContent className="flex flex-col gap-6">
        <div className="flex flex-col overflow-hidden rounded-lg border bg-background">
          {members.map((member) => (
            <MemberRow
              canManage={
                member.userId !== me.user.id &&
                (isOwner || !member.role.split(",").includes("owner")) &&
                can({ member: ["update"] })
              }
              canRemove={
                member.userId !== me.user.id &&
                (isOwner || !member.role.split(",").includes("owner")) &&
                can({ member: ["delete"] })
              }
              isMe={member.userId === me.user.id}
              key={member.id}
              member={member}
              organizationId={organization.id}
            />
          ))}
        </div>
        {canInvite && invitations.length > 0 && (
          <div className="flex flex-col gap-2">
            <h3 className="font-medium text-sm">Pending invitations</h3>
            <div className="flex flex-col overflow-hidden rounded-lg border bg-background">
              {invitations.map((invitation) => (
                <InvitationRow
                  invitation={invitation}
                  inviter={
                    organization.members.find((member) => member.userId === invitation.inviterId)
                      ?.user.name
                  }
                  key={invitation.id}
                />
              ))}
            </div>
          </div>
        )}
      </SettingsCardContent>
    </SettingsCard>
  );
}

type Organization = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.organizations.bySlug>["queryFn"]>>
>;

function MemberRow({
  member,
  organizationId,
  isMe,
  canManage,
  canRemove,
}: {
  member: Organization["members"][number];
  organizationId: string;
  isMe: boolean;
  canManage: boolean;
  canRemove: boolean;
}) {
  const { orgSlug } = useParams({ from: "/_authd/$orgSlug" });
  const [removeOpen, setRemoveOpen] = useState(false);

  const { mutate: changeRole } = useMutation({
    mutationFn: async (role: "admin" | "member") => {
      const { error } = await authClient.organization.updateMemberRole({
        memberId: member.id,
        organizationId,
        role,
      });
      if (error) {
        return Promise.reject(error);
      }
    },
    onSuccess: async (_, role, __, { client }) => {
      toast.success(`${member.user.name} is now ${role === "admin" ? "an admin" : "a member"}`);
      await client.invalidateQueries({ queryKey: queries.organizations.bySlug(orgSlug).queryKey });
    },
    onError: (error: Error) => {
      toast.error("Failed to change role", { description: error.message });
    },
  });

  const { mutateAsync: remove, isPending: isRemoving } = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.organization.removeMember({
        memberIdOrEmail: member.id,
        organizationId,
      });
      if (error) {
        return Promise.reject(error);
      }
    },
    onSuccess: async (_, __, ___, { client }) => {
      toast.success(`${member.user.name} was removed from the Project`);
      await client.invalidateQueries({ queryKey: queries.organizations.bySlug(orgSlug).queryKey });
    },
    onError: (error: Error) => {
      toast.error("Failed to remove member", { description: error.message });
    },
  });

  const role = member.role.split(",").includes("admin") ? "admin" : "member";

  return (
    <Item className={rowClassName} variant="outline">
      <ItemMedia>
        <Avatar className="size-8 rounded-full">
          <AvatarImage alt={member.user.name} src={member.user.image ?? undefined} />
          <AvatarFallback>{getInitials(member.user.name)}</AvatarFallback>
        </Avatar>
      </ItemMedia>
      <ItemContent>
        <ItemTitle className="font-medium text-sm">
          {member.user.name}
          {isMe && (
            <Badge size="sm" variant="secondary">
              You
            </Badge>
          )}
        </ItemTitle>
        <ItemDescription>{member.user.email}</ItemDescription>
      </ItemContent>
      <ItemActions className="gap-3">
        <Badge variant={member.role.includes("owner") ? "primary-light" : "outline"}>
          {roleLabel(member.role)}
        </Badge>
        {(canManage || canRemove) && (
          <Menu>
            <MenuTrigger
              render={
                <Button aria-label={`Manage ${member.user.name}`} size="icon" variant="ghost" />
              }
            >
              <RiMoreFill />
            </MenuTrigger>
            <MenuPopup align="end" sideOffset={4}>
              {canManage && !member.role.includes("owner") && (
                <MenuSub>
                  <MenuSubTrigger>
                    <RiUserSettingsLine /> Change role
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      onValueChange={(value) => changeRole(value as "admin" | "member")}
                      value={role}
                    >
                      <MenuRadioItem value="admin">Admin</MenuRadioItem>
                      <MenuRadioItem value="member">Member</MenuRadioItem>
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
              )}
              {canManage && canRemove && !member.role.includes("owner") && <MenuSeparator />}
              {canRemove && (
                <MenuItem
                  className="text-destructive transition-colors data-highlighted:bg-destructive/10 data-highlighted:text-destructive"
                  onClick={() => setRemoveOpen(true)}
                >
                  <RiDeleteBin6Line />
                  Remove from Project
                </MenuItem>
              )}
            </MenuPopup>
          </Menu>
        )}
        <ConfirmAction
          confirm={{ text: "Remove" }}
          description={`${member.user.name} (${member.user.email}) will lose access to this Project at once. Their API keys and the Project's data stay.`}
          execute={() => remove()}
          isLoading={isRemoving}
          open={removeOpen}
          setOpen={setRemoveOpen}
          title={`Remove ${member.user.name}?`}
        />
      </ItemActions>
    </Item>
  );
}

function InvitationRow({
  invitation,
  inviter,
}: {
  invitation: Organization["invitations"][number];
  inviter: string | undefined;
}) {
  const { orgSlug } = useParams({ from: "/_authd/$orgSlug" });
  const [cancelOpen, setCancelOpen] = useState(false);
  const [resent, setResent] = useState<typeof SentInvitation.Type | undefined>(undefined);
  const expiresAt = new Date(invitation.expiresAt);
  // When the list was drawn: an invitation that lapses while it is open shows on the next.
  const [drawnAt] = useState(() => Date.now());
  const expired = expiresAt.getTime() <= drawnAt;

  const { mutate: resend, isPending: isResending } = useMutation({
    mutationFn: () =>
      dashboard((client) =>
        client.invitations.resend({ params: { invitationId: invitation.id, orgSlug } }),
      ),
    onSuccess: async (result, _, __, { client }) => {
      setResent(result);
      await client.invalidateQueries({ queryKey: queries.organizations.bySlug(orgSlug).queryKey });
    },
    onError: (error: Error) => {
      toast.error("Failed to resend invitation", { description: error.message });
    },
  });

  const { mutateAsync: cancel, isPending: isCanceling } = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.organization.cancelInvitation({
        invitationId: invitation.id,
      });
      if (error) {
        return Promise.reject(error);
      }
    },
    onSuccess: async (_, __, ___, { client }) => {
      toast.success(`Invitation to ${invitation.email} canceled`);
      await client.invalidateQueries({ queryKey: queries.organizations.bySlug(orgSlug).queryKey });
    },
    onError: (error: Error) => {
      toast.error("Failed to cancel invitation", { description: error.message });
    },
  });

  return (
    <Item className={rowClassName} variant="outline">
      <ItemMedia>
        <Avatar className="size-8 rounded-full">
          <AvatarFallback>{getInitials(invitation.email)}</AvatarFallback>
        </Avatar>
      </ItemMedia>
      <ItemContent>
        <ItemTitle className="font-medium text-sm">{invitation.email}</ItemTitle>
        <ItemDescription>
          {inviter ? `Invited by ${inviter}` : "Invited"}
          {" · "}
          {expired
            ? `expired ${formatDistanceToNow(expiresAt, { addSuffix: true })}`
            : `expires ${formatDistanceToNow(expiresAt, { addSuffix: true })}`}
        </ItemDescription>
      </ItemContent>
      <ItemActions className="gap-3">
        {expired && <Badge variant="warning-light">Expired</Badge>}
        <Badge variant="outline">{roleLabel(invitation.role)}</Badge>
        <Menu>
          <MenuTrigger
            render={
              <Button
                aria-label={`Manage the invitation to ${invitation.email}`}
                isLoading={isResending}
                size="icon"
                variant="ghost"
              />
            }
          >
            <RiMoreFill />
          </MenuTrigger>
          <MenuPopup align="end" sideOffset={4}>
            {!expired && (
              <MenuItem
                onClick={async () => {
                  await navigator.clipboard.writeText(invitationLink(invitation.id));
                  toast.success("Invitation link copied");
                }}
              >
                <RiLink /> Copy invitation link
              </MenuItem>
            )}
            <MenuItem onClick={() => resend()}>
              <RiMailSendLine /> {expired ? "Renew and resend" : "Resend email"}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              className="text-destructive transition-colors data-highlighted:bg-destructive/10 data-highlighted:text-destructive"
              onClick={() => setCancelOpen(true)}
            >
              <RiDeleteBin6Line />
              Cancel invitation
            </MenuItem>
          </MenuPopup>
        </Menu>
        <ConfirmAction
          confirm={{ text: "Cancel invitation" }}
          description={`The link sent to ${invitation.email} will stop working.`}
          execute={() => cancel()}
          isLoading={isCanceling}
          open={cancelOpen}
          setOpen={setCancelOpen}
          title="Cancel this invitation?"
        />
        <Dialog onOpenChange={(open) => !open && setResent(undefined)} open={resent !== undefined}>
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>Invitation renewed</DialogTitle>
            </DialogHeader>
            <DialogPanel>{resent && <InvitationOutcome sent={resent} />}</DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button />}>Done</DialogClose>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      </ItemActions>
    </Item>
  );
}

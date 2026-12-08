import { RiMailOpenLine, RiMailCloseLine } from "@remixicon/react";
import { Button } from "@repo/ui/components/ui/coss/button";
import { CombinedLogo } from "@repo/ui/components/ui/custom/logo";
import { useMutation, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import { queries } from "@/lib/queries";

/** better-auth's refusal of an invitation addressed to someone else than who is signed in. */
const NOT_THE_RECIPIENT = "YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION";

export const Route = createFileRoute("/_authd/invitations/$invitationId")({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(queries.session.me);
  },
  component: RouteComponent,
});

class InvitationRefused extends Error {
  constructor(readonly code: string | undefined) {
    super(code ?? "Invitation not found");
  }
}

function RouteComponent() {
  const { invitationId } = Route.useParams();
  const navigate = Route.useNavigate();
  const { data: me } = useSuspenseQuery(queries.session.me);

  const invitation = useQuery({
    queryKey: ["invitation", invitationId],
    queryFn: async () => {
      const { data, error } = await authClient.organization.getInvitation({
        query: { id: invitationId },
      });
      if (error || !data) {
        return Promise.reject(new InvitationRefused(error?.code));
      }
      return data;
    },
    retry: false,
  });

  const { mutate: accept, isPending: isAccepting } = useMutation({
    mutationFn: async () => {
      const { data, error } = await authClient.organization.acceptInvitation({ invitationId });
      if (error) {
        return Promise.reject(error);
      }
      return data;
    },
    onSuccess: async (_, __, ___, { client }) => {
      await client.invalidateQueries({ queryKey: queries.organizations.queryKey });
      toast.success(`You joined ${invitation.data?.organizationName}`);
      if (invitation.data) {
        navigate({ to: "/$orgSlug", params: { orgSlug: invitation.data.organizationSlug } });
      }
    },
    onError: (error: Error) => {
      toast.error("Failed to accept the invitation", { description: error.message });
    },
  });

  const { mutate: decline, isPending: isDeclining } = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.organization.rejectInvitation({ invitationId });
      if (error) {
        return Promise.reject(error);
      }
    },
    onSuccess: () => {
      toast.success("Invitation declined");
      navigate({ to: "/" });
    },
    onError: (error: Error) => {
      toast.error("Failed to decline the invitation", { description: error.message });
    },
  });

  const { mutate: switchAccount, isPending: isSwitching } = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.signOut();
      if (error) {
        return Promise.reject(error);
      }
    },
    onSuccess: () => {
      navigate({
        to: "/auth/sign-in",
        search: { redirect: `/invitations/${invitationId}` },
        reloadDocument: true,
      });
    },
  });

  return (
    <div className="flex min-h-svh w-full flex-col items-center px-4">
      <div className="mt-8 w-full max-w-md">
        <CombinedLogo />
      </div>
      <div className="mt-[14svh] flex w-full max-w-md flex-col items-center text-center">
        {invitation.isPending ? (
          <p className="text-muted-foreground">Opening your invitation…</p>
        ) : invitation.data ? (
          <>
            <RiMailOpenLine className="mb-4 size-10 text-caribbean" />
            <h1 className="mb-2 font-bold text-3xl">Join {invitation.data.organizationName}</h1>
            <p className="mb-8 text-muted-foreground">
              {invitation.data.inviterEmail} invited you to join{" "}
              <span className="font-medium text-foreground">
                {invitation.data.organizationName}
              </span>{" "}
              on Relayit as {invitation.data.role === "admin" ? "an admin" : "a member"}.
            </p>
            <div className="flex w-full flex-col gap-3">
              <Button
                className="w-full"
                disabled={isDeclining}
                isLoading={isAccepting}
                onClick={() => accept()}
                size="lg"
              >
                Accept invitation
              </Button>
              <Button
                className="w-full"
                disabled={isAccepting}
                isLoading={isDeclining}
                onClick={() => decline()}
                size="lg"
                variant="ghost"
              >
                Decline
              </Button>
            </div>
            <p className="mt-6 text-muted-foreground text-sm">Signed in as {me.user.email}</p>
          </>
        ) : invitation.error instanceof InvitationRefused &&
          invitation.error.code === NOT_THE_RECIPIENT ? (
          <>
            <RiMailCloseLine className="mb-4 size-10 text-muted-foreground" />
            <h1 className="mb-2 font-bold text-3xl">This invitation is for someone else</h1>
            <p className="mb-8 text-muted-foreground">
              You're signed in as{" "}
              <span className="font-medium text-foreground">{me.user.email}</span>, but the
              invitation was sent to a different address. Sign in with that address to accept it.
            </p>
            <Button
              className="w-full"
              isLoading={isSwitching}
              onClick={() => switchAccount()}
              size="lg"
            >
              Sign out and switch account
            </Button>
          </>
        ) : (
          <>
            <RiMailCloseLine className="mb-4 size-10 text-muted-foreground" />
            <h1 className="mb-2 font-bold text-3xl">This invitation can't be used</h1>
            <p className="mb-8 text-muted-foreground">
              It has expired, been canceled, or already been accepted. Ask whoever invited you to
              send a new one.
            </p>
            <Button className="w-full" render={<Link to="/" />} size="lg" variant="outline">
              Go to your Projects
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

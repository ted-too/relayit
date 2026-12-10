import { Alert, AlertDescription, AlertTitle } from "@repo/ui/components/reui/alert";
import { Badge } from "@repo/ui/components/reui/badge";
import { Button } from "@repo/ui/components/ui/coss/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
  type DialogTriggerProps,
} from "@repo/ui/components/ui/coss/dialog";
import { ScrollArea } from "@repo/ui/components/ui/coss/scroll-area";
import { useAppForm } from "@repo/ui/components/ui/custom/form";
import { FieldGroup } from "@repo/ui/components/ui/shad/field";
import { InviteMemberInput, type SentInvitation } from "@repo/contracts/dashboard";
import { useMutation } from "@tanstack/react-query";
import { useParams, useRouteContext } from "@tanstack/react-router";
import { Schema } from "effect";
import { useState } from "react";
import { toast } from "sonner";
import { dashboard } from "@/lib/dashboard";
import { queries } from "@/lib/queries";

const ROLES = [
  { label: "Member: can view the Project", value: "member" },
  { label: "Admin: can change it and invite others", value: "admin" },
];

const decodeInviteMemberInput = Schema.decodeSync(InviteMemberInput);

/** Where an invitation is answered: the email links here, and so does a link shared by hand. */
export const invitationLink = (invitationId: string) =>
  `${window.location.origin}/invitations/${invitationId}`;

/** What became of an invitation's email, and its link to share whatever it says. */
export function InvitationOutcome({ sent }: { sent: typeof SentInvitation.Type }) {
  const link = invitationLink(sent.invitation.id);
  return (
    <div className="flex flex-col gap-4">
      {sent.email === "sent" ? (
        <Alert variant="success">
          <AlertTitle>Invitation emailed to {sent.invitation.email}</AlertTitle>
          <AlertDescription>You can also share the link below with them yourself.</AlertDescription>
        </Alert>
      ) : sent.email === "not_configured" ? (
        <Alert variant="info">
          <AlertTitle>This deployment doesn't send invitation emails</AlertTitle>
          <AlertDescription>
            Send {sent.invitation.email} the link below. It works only when they sign in with that
            address.
          </AlertDescription>
        </Alert>
      ) : (
        <Alert variant="warning">
          <AlertTitle>The invitation was made, but its email couldn't be sent</AlertTitle>
          <AlertDescription>
            Send {sent.invitation.email} the link below. It works only when they sign in with that
            address.
          </AlertDescription>
        </Alert>
      )}
      <ScrollArea className="w-full">
        <Badge className="h-7" copyFirst copyText={link} size="xl" variant="secondary">
          {link}
        </Badge>
      </ScrollArea>
    </div>
  );
}

export function InviteMember({
  render,
  children,
}: {
  render?: DialogTriggerProps["render"];
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [sent, setSent] = useState<typeof SentInvitation.Type | undefined>(undefined);
  const { orgSlug } = useParams({ from: "/_authd/$orgSlug" });
  const { isInvitationEmailEnabled } = useRouteContext({ from: "/_authd/$orgSlug" });

  const { mutateAsync: invite } = useMutation({
    mutationFn: (payload: typeof InviteMemberInput.Type) =>
      dashboard((client) => client.invitations.create({ params: { orgSlug }, payload })),
    onSuccess: async (result, _, __, { client }) => {
      setSent(result);
      form.reset();
      await client.invalidateQueries({
        queryKey: queries.organizations.bySlug(orgSlug).queryKey,
      });
    },
    onError: (error: Error) => {
      toast.error("Failed to invite", { description: error.message });
    },
  });

  const form = useAppForm({
    defaultValues: { email: "", role: "member" } as typeof InviteMemberInput.Encoded,
    validators: { onSubmit: Schema.toStandardSchemaV1(InviteMemberInput) },
    onSubmit: async ({ value }) => await invite(decodeInviteMemberInput(value)),
  });

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setSent(undefined);
          form.reset();
        }
        setOpen(nextOpen);
      }}
      open={open}
    >
      <DialogTrigger render={render}>{children}</DialogTrigger>
      <DialogPopup
        render={
          <form
            onSubmit={(e) => {
              e.preventDefault();
              form.handleSubmit();
            }}
          />
        }
      >
        <DialogHeader>
          <DialogTitle>{sent ? "Invitation made" : "Invite a member"}</DialogTitle>
          <DialogDescription>
            {sent
              ? "It lasts seven days, and you can resend it from the members list."
              : isInvitationEmailEnabled
                ? "We'll email them a link to join. They sign in, or sign up, with this address to accept."
                : "You'll get a link to send them. They sign in, or sign up, with this address to accept."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {sent ? (
            <InvitationOutcome sent={sent} />
          ) : (
            <FieldGroup>
              <form.AppField name="email">
                {(field) => (
                  <field.TextField label="Email" placeholder="name@example.com" type="email" />
                )}
              </form.AppField>
              <form.AppField name="role">
                {(field) => <field.SelectField items={ROLES} label="Role" />}
              </form.AppField>
            </FieldGroup>
          )}
        </DialogPanel>
        <DialogFooter>
          {sent ? (
            <>
              <Button onClick={() => setSent(undefined)} type="button" variant="outline">
                Invite someone else
              </Button>
              <DialogClose render={<Button />}>Done</DialogClose>
            </>
          ) : (
            <>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <form.AppForm>
                <form.SubmitButton>Send invitation</form.SubmitButton>
              </form.AppForm>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

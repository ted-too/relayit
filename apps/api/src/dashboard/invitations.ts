import { acceptTransactionalEmail } from "@repo/channels/email/accept";
import { DashboardApi, DashboardMember, InvitationRole, NotFound } from "@repo/contracts/dashboard";
import { failureAnnotations } from "@repo/logging";
import { DB } from "@repo/persistence/db/effect";
import type { EmailFrom } from "@repo/persistence/db/validators/channels/email";
import { Context, Effect, Option, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { ApiAuth } from "../lib/auth";
import { callAuth, operationFailed } from "./failures";

/**
 * Who sends Relayit's own mail: the Project named by `PLATFORM_EMAIL_PROJECT`, from
 * `PLATFORM_EMAIL_FROM` on one of its verified Domains. None, and invitations go unsent.
 */
export class PlatformEmail extends Context.Service<
  PlatformEmail,
  Option.Option<{ readonly from: EmailFrom; readonly projectSlug: string }>
>()("api/PlatformEmail") {}

/** Where the dashboard answers an invitation; the email links here. */
export class InvitationLinkBase extends Context.Service<InvitationLinkBase, string>()(
  "api/InvitationLinkBase",
) {}

const isInvitationRole = Schema.is(InvitationRole);

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

interface BetterAuthInvitation {
  readonly email: string;
  readonly expiresAt: Date;
  readonly id: string;
  readonly role: string;
}

export const invitationHandlers = HttpApiBuilder.group(DashboardApi, "invitations", (handlers) =>
  Effect.gen(function* () {
    const { auth } = yield* ApiAuth;
    const platformEmail = yield* PlatformEmail;
    const linkBase = yield* InvitationLinkBase;

    /**
     * Emails an invitation through accept, as the platform Project, so it is suppressed,
     * retried and tracked like any send. The invitation already stands, so a refusal is
     * logged and reported, never failed: the inviter can still share the link.
     */
    const emailInvitation = (invitation: BetterAuthInvitation) =>
      Effect.gen(function* () {
        if (Option.isNone(platformEmail)) {
          return "not_configured" as const;
        }
        const { from, projectSlug } = platformEmail.value;
        const { organizationId, userId } = yield* DashboardMember;
        const db = yield* DB;
        const [sender, project, inviter] = yield* Effect.all([
          db.query.organization.findFirst({ columns: { id: true }, where: { slug: projectSlug } }),
          db.query.organization.findFirst({
            columns: { name: true },
            where: { id: organizationId },
          }),
          db.query.user.findFirst({ columns: { email: true, name: true }, where: { id: userId } }),
        ]);
        if (!(sender && project && inviter)) {
          yield* Effect.logWarning(
            "Invitation not emailed: the platform email Project is missing",
          ).pipe(Effect.annotateLogs({ projectSlug }));
          return "failed" as const;
        }
        const link = `${linkBase}/invitations/${invitation.id}`;
        const role = invitation.role === "admin" ? "an admin" : "a member";
        const expires = invitation.expiresAt.toUTCString();
        const subject = `${inviter.name} invited you to ${project.name} on Relayit`;
        const accepted = yield* acceptTransactionalEmail({
          attribution: { kind: "project" },
          email: {
            attachments: [],
            bcc: [],
            cc: [],
            content: {
              html: [
                `<p>${escapeHtml(inviter.name)} (${escapeHtml(inviter.email)}) invited you to join <strong>${escapeHtml(project.name)}</strong> on Relayit as ${role}.</p>`,
                `<p><a href="${escapeHtml(link)}">Accept the invitation</a></p>`,
                `<p>The invitation expires on ${escapeHtml(expires)}. If you weren't expecting it, you can ignore this email.</p>`,
              ].join("\n"),
              kind: "inline",
              subject,
              text: [
                `${inviter.name} (${inviter.email}) invited you to join ${project.name} on Relayit as ${role}.`,
                "",
                `Accept the invitation: ${link}`,
                "",
                `The invitation expires on ${expires}. If you weren't expecting it, you can ignore this email.`,
              ].join("\n"),
            },
            from,
            headers: {},
            replyTo: [inviter.email],
            to: [{ email: invitation.email }],
          },
          // One email per issue of the invitation: a retried request sends nothing more,
          // a resend (which moves the expiry) sends again.
          idempotencyKey: `invitation:${invitation.id}:${invitation.expiresAt.getTime()}`,
          organizationId: sender.id,
          tags: { relayit: "invitation" },
        });
        // A suppressed invitee is stripped rather than refused; nothing reaches them.
        return accepted.stripped.length > 0 ? ("failed" as const) : ("sent" as const);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Invitation not emailed").pipe(
            Effect.annotateLogs({ invitationId: invitation.id, ...failureAnnotations(error) }),
            Effect.as("failed" as const),
          ),
        ),
      );

    const sent = (invitation: BetterAuthInvitation) =>
      Effect.map(emailInvitation(invitation), (email) => ({
        email,
        invitation: {
          email: invitation.email,
          expiresAt: new Date(invitation.expiresAt),
          id: invitation.id,
          role: invitation.role,
        },
      }));

    // better-auth checks the caller's session and role on these as well, from the same cookie.
    const requestHeaders = HttpServerRequest.HttpServerRequest.pipe(
      Effect.map((request) => new Headers(request.headers)),
    );

    return handlers
      .handle("create", ({ payload }) =>
        Effect.gen(function* () {
          const { organizationId } = yield* DashboardMember;
          const headers = yield* requestHeaders;
          const invitation = yield* callAuth("Failed to invite.", () =>
            auth.api.createInvitation({
              body: { email: payload.email, organizationId, role: payload.role },
              headers,
            }),
          );
          return yield* sent(invitation);
        }),
      )
      .handle("resend", ({ params }) =>
        Effect.gen(function* () {
          const { organizationId } = yield* DashboardMember;
          const db = yield* DB;
          // The invitation must be this Project's and still open.
          const existing = yield* db.query.invitation
            .findFirst({
              columns: { email: true, id: true, role: true },
              where: { id: params.invitationId, organizationId, status: "pending" },
            })
            .pipe(Effect.catch(operationFailed("Failed to resend invitation.")));
          if (!existing) {
            return yield* new NotFound({ message: "Invitation not found." });
          }
          const headers = yield* requestHeaders;
          // better-auth renews a pending invitation in place, and makes a new one in place
          // of one that has expired.
          const invitation = yield* callAuth("Failed to resend invitation.", () =>
            auth.api.createInvitation({
              body: {
                email: existing.email,
                organizationId,
                resend: true,
                // Only an admin or member is ever invited from here.
                role: isInvitationRole(existing.role) ? existing.role : "member",
              },
              headers,
            }),
          );
          if (invitation.id !== existing.id) {
            yield* callAuth("Failed to resend invitation.", () =>
              auth.api.cancelInvitation({ body: { invitationId: existing.id }, headers }),
            );
          }
          return yield* sent(invitation);
        }),
      );
  }),
);

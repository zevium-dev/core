import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { CONNECTION_TOMBSTONE_MS } from "./connections";

/**
 * Single recovery sweep cron. Probes each queue with a bounded index `.first()`
 * and schedules only the subsystems that actually have due work, preserving
 * per-subsystem transaction isolation without burning idle mutations every minute.
 */
export const recoverDue = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const scheduled: string[] = [];

    const hasKeyRevoke = (
      await Promise.all(
        (["pending", "retry", "processing"] as const).map((state) =>
          ctx.db
            .query("apiKeys")
            .withIndex("by_revoke", (q) =>
              q
                .eq("providerRevoke.state", state)
                .lte("providerRevoke.nextAttemptAt", now),
            )
            .first(),
        ),
      )
    ).some(Boolean);
    if (hasKeyRevoke) {
      await ctx.scheduler.runAfter(0, internal.keyRecovery.recoverDue, {});
      scheduled.push("keyRecovery:recoverDue");
    }

    for (const state of ["pending", "moving"] as const) {
      const merge = await ctx.db
        .query("fundingLots")
        .withIndex("by_merge_due", (q) => q.eq("merge.state", state))
        .first();
      if (merge) {
        await ctx.scheduler.runAfter(0, internal.wallets.recoverMerges, {
          state,
          cursor: null,
        });
        scheduled.push(`wallets:recoverMerges:${state}`);
      }
    }

    const hasStripeReceipt = (
      await Promise.all([
        ctx.db
          .query("webhookReceipts")
          .withIndex("by_due", (q) =>
            q.eq("state", "pending").lte("nextAttemptAt", now),
          )
          .first(),
        ctx.db
          .query("webhookReceipts")
          .withIndex("by_due", (q) =>
            q.eq("state", "retry").lte("nextAttemptAt", now),
          )
          .first(),
        ctx.db
          .query("webhookReceipts")
          .withIndex("by_lease", (q) =>
            q.eq("state", "processing").lte("leaseUntil", now),
          )
          .first(),
      ])
    ).some(Boolean);
    if (hasStripeReceipt) {
      await ctx.scheduler.runAfter(0, internal.stripeEvents.recover, {});
      scheduled.push("stripeEvents:recover");
    }

    const hasAdjustment = (
      await Promise.all(
        (["pending", "retry", "processing", "needs_review"] as const).map(
          (state) =>
            ctx.db
              .query("payments")
              .withIndex("by_reconcile", (q) =>
                q
                  .eq("reconciliation.state", state)
                  .gt("reconciliation.nextAttemptAt", 0)
                  .lte("reconciliation.nextAttemptAt", now),
              )
              .first(),
        ),
      )
    ).some(Boolean);
    if (hasAdjustment) {
      await ctx.scheduler.runAfter(0, internal.billing.recoverAdjustments, {});
      scheduled.push("billing:recoverAdjustments");
    }

    const hasTransfer = (
      await Promise.all(
        (["prepared", "dispatching", "retry", "reconciling"] as const).map(
          (state) =>
            ctx.db
              .query("publisherTransfers")
              .withIndex("by_due", (q) =>
                q.eq("dispatchState", state).lte("nextAttemptAt", now),
              )
              .first(),
        ),
      )
    ).some(Boolean);
    if (hasTransfer) {
      await ctx.scheduler.runAfter(0, internal.payouts.recoverTransfers, {});
      scheduled.push("payouts:recoverTransfers");
    }

    const hasConnect = (
      await Promise.all(
        (["pending", "retry", "processing"] as const).map((state) =>
          ctx.db
            .query("organizations")
            .withIndex("by_connect_due", (q) =>
              q
                .eq("connectOperation.state", state)
                .lte("connectOperation.nextAttemptAt", now),
            )
            .first(),
        ),
      )
    ).some(Boolean);
    if (hasConnect) {
      await ctx.scheduler.runAfter(0, internal.connect.recover, {});
      scheduled.push("connect:recover");
    }

    const hasClosingWallet = Boolean(
      await ctx.db
        .query("wallets")
        .withIndex("by_gate", (q) => q.eq("gateState", "closing"))
        .first(),
    );
    if (hasClosingWallet) {
      await ctx.scheduler.runAfter(0, internal.edgeMaintenance.recover, {
        cursor: null,
      });
      scheduled.push("edgeMaintenance:recover");
    }

    const hasWebhook = (
      await Promise.all([
        ctx.db
          .query("webhookDeliveries")
          .withIndex("by_due", (q) =>
            q.eq("state", "pending").lte("nextAttemptAt", now),
          )
          .first(),
        ctx.db
          .query("webhookDeliveries")
          .withIndex("by_due", (q) =>
            q.eq("state", "retry").lte("nextAttemptAt", now),
          )
          .first(),
        ctx.db
          .query("webhookDeliveries")
          .withIndex("by_lease", (q) =>
            q.eq("state", "processing").lte("leaseUntil", now),
          )
          .first(),
      ])
    ).some(Boolean);
    if (hasWebhook) {
      await ctx.scheduler.runAfter(0, internal.webhooks.recover, {});
      scheduled.push("webhooks:recover");
    }

    return scheduled;
  },
});

/** Single hourly sweep for releases, dust discovery, lease/connection cleanup, and token renewals. */
export const hourlyMaintenance = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const scheduled: string[] = [];

    const hasDueEarning = Boolean(
      await ctx.db
        .query("publisherEarnings")
        .withIndex("by_release", (q) =>
          q.eq("state", "pending").lte("releaseAfter", now),
        )
        .first(),
    );
    if (hasDueEarning) {
      await ctx.scheduler.runAfter(0, internal.payouts.releaseDue, {});
      scheduled.push("payouts:releaseDue");
    }

    const hasDust = Boolean(
      await ctx.db
        .query("fundingLots")
        .withIndex("by_dust", (q) =>
          q
            .eq("state", "available")
            .gt("remainingCredits", 0)
            .lt("remainingCredits", 1000),
        )
        .first(),
    );
    if (hasDust) {
      await ctx.scheduler.runAfter(0, internal.edgeMaintenance.discoverDust, {
        cursor: null,
      });
      scheduled.push("edgeMaintenance:discoverDust");
    }

    const hasExpiredLease = Boolean(
      await ctx.db
        .query("specImportLeases")
        .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
        .first(),
    );
    if (hasExpiredLease) {
      await ctx.scheduler.runAfter(0, internal.specImportLimits.cleanup, {});
      scheduled.push("specImportLimits:cleanup");
    }

    const hasConnectionCleanup = (
      await Promise.all([
        ...(["pending", "exchanging"] as const).map((status) =>
          ctx.db
            .query("oauthConnections")
            .withIndex("by_status_expiry", (q) =>
              q
                .eq("status", status)
                .lt("pendingExpiresAt", now - 60 * 60 * 1000),
            )
            .first(),
        ),
        ...(["failed", "revoked"] as const).map((status) =>
          ctx.db
            .query("oauthConnections")
            .withIndex("by_status_updated", (q) =>
              q
                .eq("status", status)
                .lt("updatedAt", now - CONNECTION_TOMBSTONE_MS),
            )
            .first(),
        ),
      ])
    ).some(Boolean);
    if (hasConnectionCleanup) {
      await ctx.scheduler.runAfter(0, internal.connections.cleanup, {});
      scheduled.push("connections:cleanup");
    }

    const hasConnectionRenewal = Boolean(
      await ctx.db
        .query("oauthConnections")
        .withIndex("by_status_renew", (q) =>
          q.eq("status", "active").gte("renewAt", 0).lte("renewAt", now),
        )
        .first(),
    );
    if (hasConnectionRenewal) {
      await ctx.scheduler.runAfter(
        0,
        internal.connections.scheduleRenewals,
        {},
      );
      scheduled.push("connections:scheduleRenewals");
    }

    return scheduled;
  },
});

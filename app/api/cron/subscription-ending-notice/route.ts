import { NextResponse } from "next/server";
import { and, eq, gt, gte, inArray, isNull, isNotNull, lte, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { plans, subscriptions, users } from "@/db/schema";
import {
    sendSubscriptionEndedNoticeEmail,
    sendSubscriptionEndingNoticeEmail,
} from "@/lib/email";
import { expireSubscription } from "@/lib/billing/subscription";
import { syncUserProjectLimits } from "@/lib/billing/entitlements";

const CRON_SECRET = process.env.CRON_SECRET;
const NOTICE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

export async function GET(request: Request) {
    const token =
        (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const isVercelCron = (request.headers.get("user-agent") ?? "").startsWith("vercel-cron/");

    if (!CRON_SECRET || (token !== CRON_SECRET && !isVercelCron)) {
        return new NextResponse("Unauthorized", { status: 401 });
    }

    const now = new Date();
    const noticeWindowEnd = new Date(now.getTime() + NOTICE_WINDOW_MS);

    try {
        const endedSubscriptions = await db
            .select({ userId: subscriptions.userId })
            .from(subscriptions)
            .innerJoin(plans, eq(subscriptions.planId, plans.id))
            .where(and(
                eq(subscriptions.cancelAtPeriodEnd, true),
                inArray(subscriptions.status, ["active", "past_due"]),
                gt(plans.price, 0),
                lte(subscriptions.currentPeriodEnd, now),
            ));

        for (const { userId } of endedSubscriptions) {
            const expired = await expireSubscription(userId);
            if (expired) {
                await syncUserProjectLimits(userId);
            }
        }

        const subscriptionsJustEnded = await db
            .select({
                id: subscriptions.id,
                email: users.email,
                name: users.name,
                currentPeriodEnd: subscriptions.currentPeriodEnd,
            })
            .from(subscriptions)
            .innerJoin(users, eq(subscriptions.userId, users.id))
            .where(and(
                eq(subscriptions.status, "expired"),
                or(
                    isNotNull(subscriptions.paystackCustomerCode),
                    isNotNull(subscriptions.flutterwaveCustomerId),
                ),
                isNull(subscriptions.subscriptionEndedNoticeSentAt),
                lte(subscriptions.currentPeriodEnd, now),
            ));

        const endedResults = { total: subscriptionsJustEnded.length, sent: 0, failed: 0 };
        for (const subscription of subscriptionsJustEnded) {
            const periodEnd = subscription.currentPeriodEnd;
            if (!periodEnd) continue;

            try {
                const idempotencyKey = `subscription-ended-${subscription.id}-${periodEnd.toISOString().replace(/[^a-zA-Z0-9_-]/g, "-")}`;
                await sendSubscriptionEndedNoticeEmail({
                    to: subscription.email,
                    userName: subscription.name || "there",
                    periodEnd,
                    idempotencyKey,
                });

                const updated = await db
                    .update(subscriptions)
                    .set({ subscriptionEndedNoticeSentAt: new Date(), updatedAt: new Date() })
                    .where(and(
                        eq(subscriptions.id, subscription.id),
                        eq(subscriptions.status, "expired"),
                        eq(subscriptions.currentPeriodEnd, periodEnd),
                        isNull(subscriptions.subscriptionEndedNoticeSentAt),
                    ))
                    .returning({ id: subscriptions.id });

                if (updated.length > 0) {
                    endedResults.sent++;
                }
            } catch (error) {
                endedResults.failed++;
                console.error(`Failed to send subscription ended notice for ${subscription.id}:`, error);
            }
        }

        const subscriptionsEndingSoon = await db
            .select({
                id: subscriptions.id,
                userId: subscriptions.userId,
                email: users.email,
                name: users.name,
                currentPeriodEnd: subscriptions.currentPeriodEnd,
            })
            .from(subscriptions)
            .innerJoin(users, eq(subscriptions.userId, users.id))
            .innerJoin(plans, eq(subscriptions.planId, plans.id))
            .where(and(
                eq(subscriptions.cancelAtPeriodEnd, true),
                isNull(subscriptions.endNoticeSentAt),
                inArray(subscriptions.status, ["active", "past_due"]),
                gt(plans.price, 0),
                gte(subscriptions.currentPeriodEnd, now),
                lte(subscriptions.currentPeriodEnd, noticeWindowEnd),
            ));

        const results = { total: subscriptionsEndingSoon.length, sent: 0, failed: endedResults.failed };

        for (const subscription of subscriptionsEndingSoon) {
            const periodEnd = subscription.currentPeriodEnd;
            if (!periodEnd) continue;

            try {
                const idempotencyKey = `subscription-end-${subscription.id}-${periodEnd.toISOString().replace(/[^a-zA-Z0-9_-]/g, "-")}`;
                await sendSubscriptionEndingNoticeEmail({
                    to: subscription.email,
                    userName: subscription.name || "there",
                    periodEnd,
                    idempotencyKey,
                });

                const updated = await db
                    .update(subscriptions)
                    .set({ endNoticeSentAt: new Date(), updatedAt: new Date() })
                    .where(and(
                        eq(subscriptions.id, subscription.id),
                        eq(subscriptions.cancelAtPeriodEnd, true),
                        eq(subscriptions.currentPeriodEnd, periodEnd),
                        isNull(subscriptions.endNoticeSentAt),
                    ))
                    .returning({ id: subscriptions.id });

                if (updated.length > 0) {
                    results.sent++;
                }
            } catch (error) {
                results.failed++;
                console.error(`Failed to send subscription ending notice for ${subscription.id}:`, error);
            }
        }

        return NextResponse.json(
            {
                success: results.failed === 0,
                ...results,
                ended: endedResults,
                timestamp: now.toISOString(),
            },
            { status: results.failed === 0 ? 200 : 500 },
        );
    } catch (error) {
        console.error("Subscription ending notice cron failed:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
